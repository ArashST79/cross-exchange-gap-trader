import {jumpGapEntry} from './jump-gap-entry.mjs';
const median=a=>{const s=[...a].sort((a,b)=>a-b);return s[Math.floor(s.length/2)]};
export class LbankCycleClock {
 constructor(){this.pairs=new Map();this.latencies=[];this.pending=new Map();}
 observe(symbol,exchangeMs,receiptMs){let s=this.pairs.get(symbol);if(s&&exchangeMs<=s.exchangeMs)return;if(!s)s={periods:[]};const delta=exchangeMs-s.exchangeMs;if(delta>=400&&delta<=650)s.periods.push(delta);s.periods=s.periods.slice(-20);Object.assign(s,{exchangeMs,receiptMs});this.pairs.set(symbol,s);const pending=this.pending.get(symbol);if(pending&&exchangeMs>pending.anchorExchangeMs){this.pending.delete(symbol);return {event:'entry_cycle_observation',symbol,signalId:pending.signalId,at:{wallMs:receiptMs},predictedUpdateAt:pending.predictedUpdateAt,actualUpdateReceiptMs:receiptMs,actualUpdateExchangeMs:exchangeMs,dispatchBeforeActualUpdateMs:receiptMs-pending.dispatchMs,predictionErrorMs:receiptMs-pending.predictedUpdateAt,basis:'public update local receipt; not execution time or server order arrival'};}}
 invalidate(symbol){this.pairs.delete(symbol);this.pending.delete(symbol);}
 track(symbol,signalId,timing,dispatchMs){this.pending.set(symbol,{...timing,signalId,dispatchMs});}
 transportSample(ms){if(Number.isFinite(ms)&&ms>0&&ms<1000){this.latencies.push(ms);this.latencies=this.latencies.slice(-20);}}
 target(symbol,now){const s=this.pairs.get(symbol);if(!s)return null;const periodMs=s.periods.length>=3?median(s.periods):500;const leadMs=200;const predictedUpdateAt=s.receiptMs+periodMs;return {anchorExchangeMs:s.exchangeMs,anchorReceiptMs:s.receiptMs,periodMs,periodSamples:s.periods.length,leadMs,predictedUpdateAt,targetDispatchAt:predictedUpdateAt-leadMs,predictionBasis:'local receipt clock; public book cadence; fixed 200 ms dispatch lead; next update is an estimate'};}
}
export async function awaitEntryCycle({cycleClock,signal,market,now,sleep,rules,requireSignalCycle=false}){
 const started=now().wallMs,target=cycleClock.target(signal.symbol,started);
 const refuse=reason=>{const e=new Error(reason);e.entryNotSent=true;e.cycleTiming=target;throw e;};
 if(!target)refuse('cycle_clock_unavailable');
 if(requireSignalCycle&&target.anchorExchangeMs!==signal.cycleAnchorExchangeMs)refuse('cycle_advanced_before_send');
 const preparationToleranceMs=signal.triggerMode==='lbank_cycle'?50:10;
 if(started>target.targetDispatchAt+preparationToleranceMs)refuse('cycle_target_missed');
 let checks=0;
 for(;;){const at=now().wallMs;const state=cycleClock.pairs.get(signal.symbol);
  if(!state||state.exchangeMs!==target.anchorExchangeMs)refuse('cycle_advanced_before_send');
  if(at-signal.at.wallMs>500||at>signal.retryDeadline)refuse('cycle_signal_stale');
  if(at>target.targetDispatchAt+preparationToleranceMs+5)refuse('cycle_timer_late');
  const plan=jumpGapEntry(signal,market.snapshot(signal.symbol,signal.side,at),rules);checks++;
  if(!plan.ok)refuse(plan.reason);
  if(at>=target.targetDispatchAt)return {...target,waitMs:at-started,checks,actualDispatchCheckAt:at,targetErrorMs:at-target.targetDispatchAt};
  await sleep(Math.min(5,target.targetDispatchAt-at));
 }
}
