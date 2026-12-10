import {randomUUID} from 'node:crypto';
export class LbankCycleSignals {
 constructor({market,cycleClock,now,onSignal,schedule=(fn,ms)=>setTimeout(fn,ms),cancel=timer=>clearTimeout(timer)}){Object.assign(this,{market,cycleClock,now,onSignal,schedule,cancel});this.states=new Map();this.stats={evaluations:0,signals:0,belowThreshold:0,stale:0,late:0};}
 invalidate(symbol){const state=this.states.get(symbol);if(state?.timer)this.cancel(state.timer);this.states.delete(symbol);}
 dispose(){for(const symbol of this.states.keys())this.invalidate(symbol);}
 start(symbol,exchangeMs,receiptMs){
  const previous=this.states.get(symbol);if(previous&&exchangeMs<=previous.exchangeMs)return;
  this.invalidate(symbol);const target=this.cycleClock.target(symbol,receiptMs);if(!target)return;
  const trade=this.market.snapshot(symbol,'buy',receiptMs)?.binance;
  const baseline=trade&&trade.lastTrade>0&&trade.ageMs>=0&&trade.ageMs<=500?{...trade}:null;
  const state={exchangeMs,receiptMs,target,baseline,timer:null};this.states.set(symbol,state);
  const evaluate=()=>{
   if(this.states.get(symbol)!==state)return;
   const at=this.now(),remaining=target.targetDispatchAt-at.wallMs;
   if(remaining>0){state.timer=this.schedule(evaluate,remaining);return;}
   state.timer=null;this.stats.evaluations++;
   if(at.wallMs-target.targetDispatchAt>10||this.cycleClock.pairs.get(symbol)?.exchangeMs!==exchangeMs){this.stats.late++;state.evaluation={reason:'cycle_decision_late'};return;}
   const current=this.market.snapshot(symbol,'buy',at.wallMs)?.binance;
   if(current&&current.lastTrade>0&&current.ageMs>=0&&current.ageMs<=500)state.decision={at,price:current.lastTrade,exchangeMs:current.exchangeMs,ageMs:current.ageMs};
   if(!baseline||!current||!(current.lastTrade>0)||current.ageMs<0||current.ageMs>500){this.stats.stale++;state.evaluation={reason:'cycle_quotes_stale'};return;}
   const moveBps=(current.lastTrade/baseline.lastTrade-1)*10000;
   if(Math.abs(moveBps)+1e-9<80){this.stats.belowThreshold++;state.evaluation={reason:'retry_cycle_jump_below_80bps',moveBps};return;}
   this.stats.signals++;
   const signal={id:randomUUID(),symbol,side:moveBps>0?'buy':'sell',at,moveBps,baseline:baseline.lastTrade,signalPrice:current.lastTrade,thresholdBps:80,source:'binance_jump',triggerMode:'lbank_cycle',windowMs:at.wallMs-receiptMs,measurementStartAt:receiptMs,measurementEndAt:at.wallMs,baselineExchangeMs:baseline.exchangeMs,exchangeMs:current.exchangeMs,cycleAnchorExchangeMs:exchangeMs,cycleAnchorReceiptMs:receiptMs,predictedUpdateAt:target.predictedUpdateAt,targetDecisionAt:target.targetDispatchAt,periodMs:target.periodMs,leadMs:target.leadMs,baselineBinanceAgeMs:baseline.ageMs,decisionBinanceAgeMs:current.ageMs};
   state.evaluation={signal};this.onSignal(signal);
  };
  state.timer=this.schedule(evaluate,Math.max(0,target.targetDispatchAt-this.now().wallMs));
 }
}
