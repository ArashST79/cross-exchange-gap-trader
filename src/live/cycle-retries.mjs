import {jumpGapEntry} from './jump-gap-entry.mjs';
export async function runCycleEntries(strategy,signal,order){
 const started=strategy.now().wallMs,deadline=started+15000;let previous=null,previousAnchor=-Infinity;
 const pending=[],completed=[];
 const guard=()=>pending.every(p=>!p.error&&!(p.result?.fills?.length));
 const finish=async last=>{
  await Promise.all(pending.map(p=>p.promise));
  const failed=pending.find(p=>p.error);if(failed)throw failed.error;
  const results=[...completed,...pending.map(p=>p.result)].filter(Boolean);
  const fills=[...new Map(results.flatMap(r=>r.fills).map(f=>[f.id,f])).values()];
  const firstFilled=results.filter(r=>r.fills.length).sort((a,b)=>(a.observed?.wallMs??Infinity)-(b.observed?.wallMs??Infinity))[0];
  if(firstFilled?.entryClientOrderId)await record('entry_attempt_selected',{clientOrderId:firstFilled.entryClientOrderId,attemptNumber:firstFilled.attemptNumber});
  return {...(firstFilled??last),fills,noExposure:fills.length===0&&results.every(r=>r.noExposure===true),cancelAckOnly:false,audit:undefined};
 };
 const record=(event,fields)=>strategy.journal({event,signalId:signal.id,symbol:signal.symbol,...fields,at:strategy.now()});
 for(let attemptNumber=1;attemptNumber<=3;attemptNumber++){
  let attemptSignal=signal;
  if(attemptNumber>1){
   if(!guard())return finish(previous);
   if(!previous.noExposure&&!previous.cancelAckOnly){const account=await strategy.broker.account(signal.symbol);if(account?.flat!==true||account.openOrderCount!==0)return finish(previous);}
   let ready=false,reason='retry_deadline_expired';
   while(strategy.now().wallMs<deadline){
    if(!guard())return finish(previous);
    const at=strategy.now().wallMs,state=strategy.cycleClock.pairs.get(signal.symbol),target=strategy.cycleClock.target(signal.symbol,at);
    if(state&&state.exchangeMs>previousAnchor&&target){
     if(signal.triggerMode==='lbank_cycle'){
      const cycle=strategy.cycleSignals?.states.get(signal.symbol);
      if(cycle?.exchangeMs===state.exchangeMs&&cycle.evaluation){
       const fresh=cycle.evaluation.signal;
       const decision=cycle.decision??(fresh?{at:fresh.at,price:fresh.signalPrice,exchangeMs:fresh.exchangeMs,ageMs:fresh.decisionBinanceAgeMs??0}:null);
       if(!decision){reason=cycle.evaluation.reason??'retry_cycle_quotes_unusable';break;}
       const moveBps=(decision.price/signal.baseline-1)*10000;
       const directed=(signal.side==='buy'?1:-1)*moveBps;
       if(!Number.isFinite(directed)||directed+1e-9<80){reason='retry_original_baseline_below_80bps';break;}
       if(at>target.targetDispatchAt+40){reason='retry_cycle_target_missed';break;}
       attemptSignal={...signal,id:signal.id,at:decision.at,moveBps,baseline:signal.baseline,signalPrice:decision.price,exchangeMs:decision.exchangeMs,measurementStartAt:signal.measurementStartAt??signal.at.wallMs-signal.windowMs,measurementEndAt:decision.at.wallMs,windowMs:decision.at.wallMs-(signal.measurementStartAt??signal.at.wallMs-signal.windowMs),cycleAnchorExchangeMs:state.exchangeMs,cycleAnchorReceiptMs:state.receiptMs,predictedUpdateAt:target.predictedUpdateAt,targetDecisionAt:target.targetDispatchAt,periodMs:target.periodMs,leadMs:target.leadMs,originalSignalAt:signal.at,retryBaselineMode:'original_cycle',retryDeadline:deadline};
       const plan=jumpGapEntry(attemptSignal,strategy.market.snapshot(signal.symbol,signal.side,at),order.jumpGapRules);
       if(!plan.ok){reason=plan.reason;break;}
       ready=true;break;
      }
     }else if(at<=target.targetDispatchAt-5){
      const plan=jumpGapEntry(signal,strategy.market.snapshot(signal.symbol,signal.side,at),order.jumpGapRules);
      if(!plan.ok){reason=plan.reason;break;}
      attemptSignal={...signal,at:strategy.now(),originalSignalAt:signal.at,retryDeadline:deadline};ready=true;break;
     }
    }
    await strategy.sleep(5);
   }
   if(!ready){await record('entry_retry_stopped',{attemptNumber,reason});return finish(previous);}
   await record('entry_retry_ready',{attemptNumber,maxAttempts:3,previousOrderId:previous.orderId,retrySignal:attemptSignal});
  }
  let result;
  try{result=await strategy.order(attemptSignal,'open',{...order,guardBps:Math.abs(attemptSignal.moveBps)/2,attemptNumber,maxAttempts:3,originalSignalAt:signal.at,retryGuard:guard});}
  catch(error){if(attemptNumber>1&&error?.entryNotSent){await record('entry_retry_stopped',{attemptNumber,reason:error.message});return finish(previous);}await Promise.all(pending.map(p=>p.promise));throw error;}
  if(result.cancelAckOnly&&result.audit){const entry={result:null,error:null};entry.promise=result.audit.then(r=>{entry.result=r;},e=>{entry.error=e;});pending.push(entry);}else completed.push(result);
  if(result.fills.length>0||!guard())return finish(result); // Includes partial fills: never add exposure through a retry.
  previous=result;previousAnchor=result.cycleTiming?.anchorExchangeMs??strategy.cycleClock.pairs.get(signal.symbol)?.exchangeMs??-Infinity;
  if(attemptNumber===3||strategy.now().wallMs>=deadline){await record('entry_retry_stopped',{attemptNumber,reason:attemptNumber===3?'retry_limit_reached':'retry_deadline_expired'});return finish(result);}
 }
 return finish(previous);
}
