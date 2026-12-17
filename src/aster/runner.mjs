import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleepDefault } from 'node:timers/promises';
import { DurableJournal, readJournal } from '../live/journal.mjs';
import { acquireLock } from '../live/lock.mjs';
import { limitRules, iocPrice, sizeMarket } from './sizing.mjs';
import { AsterError } from './client.mjs';
const terminal = row => ['FILLED','CANCELED','EXPIRED','REJECTED'].includes(row?.status);
const orderId = row => typeof row?.orderId === 'string' || Number.isSafeInteger(row?.orderId) ? String(row.orderId) : null;
export class AsterRunner {
  constructor({client,feeds,directory,user,priceWindows,now=Date.now,sleep=sleepDefault,random=Math.random}={}){
    this.client=client;this.feeds=feeds;this.directory=directory;this.user=user;this.priceWindows=priceWindows;this.now=now;this.sleep=sleep;this.random=random;
    this.state={status:'off',busy:false,lastReason:null,account:null,accountError:null,activeExit:null};this.prepared=new Map();this.draining=false;
  }
  healthy(){return this.state.account&&this.now()-this.state.account.at>=0&&this.now()-this.state.account.at<=10000;}
  async refresh(fresh=false){try{const data=await this.client.account({fresh});this.state.account={...data,at:data.observedAt??this.now()};this.state.accountError=null;return data;}
    catch(e){this.state.accountError=e.message;throw e;}}
  flat(a){return Array.isArray(a.positions)&&a.positions.length===0&&Array.isArray(a.openOrders)&&a.openOrders.length===0;}
  record(row){return this.journal.append({...row,at:this.now()});}
  async start(){
    if(this.state.status!=='off')throw Error('Aster runner must be stopped before starting');
    if(!this.user)throw Error('Configure the Aster Agent Wallet first');
    this.state.status='starting';this.draining=false;
    try{
      await mkdir(this.directory,{recursive:true});this.lock=await acquireLock(join(this.directory,'live.lock'));
      const history=await readJournal(join(this.directory,'live-orders.jsonl'));
      if(history.truncatedTail||history.events.findLast(r=>['entry_intent','trade_terminal'].includes(r.event))?.event==='entry_intent')throw Error('Unresolved Aster order: review the account before restarting');
      const a=await this.refresh(true);if(!a.canTrade||!this.flat(a)||!(a.availableMargin>0))throw Error('Aster start requires trading permission, available USDT and a verified flat account');
      this.journal=await new DurableJournal(join(this.directory,'live-orders.jsonl')).open();
      this.state.status='live';this.state.lastReason=null;
      this.timer=setInterval(()=>void this.refresh().catch(()=>{}),5000);this.timer.unref();
    }catch(e){this.state.status='off';await this.lock?.release();this.lock=null;throw e;}
  }
  async stop(){
    this.draining=true;clearInterval(this.timer);await this.work?.catch(()=>{});
    await this.journal?.close();this.journal=null;await this.lock?.release();this.lock=null;
    if(this.state.status!=='halted')this.state.status='off';
  }
  async settled(symbol,id,result){
    let row=result;
    for(let i=0;i<20&&!terminal(row);i++){await this.sleep(100);try{row=await this.client.order(symbol,id)}catch(e){if(e.code!==-2013)throw e;}}
    if(!terminal(row)){
      await this.client.cancel(symbol,id);row=await this.client.order(symbol,id);
      if(!terminal(row))throw Error('Aster order status remains unresolved');
    }
    return row;
  }
  async send(params){
    try{return await this.client.create(params)}catch(e){
      if(!e.unknown)throw e;
      // Reads may be retried; the market order itself is never replayed.
      for(let i=0;i<6;i++){await this.sleep(300);try{return await this.client.order(params.symbol,params.newClientOrderId)}catch{}}
      throw Error('Aster order outcome unknown: check the account; no automatic resubmission');
    }
  }
  async candidate(entry){
    if(this.state.status!=='live'||this.state.busy||this.draining)return;
    if(this.client.rate&&(this.now()<this.client.rate.retryAt||this.client.rate.usedWeight>=1800)){this.state.lastReason='rate_budget_reserved_for_exits';return;}
    if(!this.healthy()){this.state.lastReason='account_data_stale';return;}
    if(!this.flat(this.state.account)){this.state.lastReason='account_not_flat';return;}
    this.state.busy=true;
    this.work=this.trade(entry).finally(()=>{this.state.busy=false;this.state.activeExit=null});
    await this.work;
  }
  async trade(entry){
    let intent=false,accepted=false;
    const symbol=entry.symbol,side=entry.side;
    try{
      if(!this.prepared.has(symbol))this.prepared.set(symbol,await this.client.prepare(symbol,50));
      const prepared=this.prepared.get(symbol),rules=limitRules(this.feeds.markets.get(symbol));
      const q=this.feeds.quote(symbol);
      if(this.draining||!this.healthy()||!q.aster||!q.binance||!q.mark||this.now()-entry.at>500){this.state.lastReason='prepared_waiting_for_fresh_signal';return;}
      const limit=iocPrice(this.feeds.markets.get(symbol),side,q),price=Number(limit),size=sizeMarket({balance:this.state.account.availableMargin,price,markPrice:q.mark.price,side,rules,prepared});
      if(!size){this.state.lastReason='size_below_venue_limits';return;}
      const referencePrice=side==='buy'?q.binance.bid:q.binance.ask,touch=side==='buy'?q.aster.ask:q.aster.bid;
      const decisionGapBps=(side==='buy'?referencePrice/touch-1:touch/referencePrice-1)*10000;
      const retainedGapBps=(side==='buy'?referencePrice/price-1:price/referencePrice-1)*10000,roundTripFeeBps=prepared.takerFee*20000;
      if(retainedGapBps<=roundTripFeeBps){this.state.lastReason='entry_edge_below_round_trip_fees';await this.record({event:'entry_skipped',symbol,reason:this.state.lastReason,gapBps:decisionGapBps,retainedGapBps,roundTripFeeBps});return;}
      const hedge=this.state.account.hedge,positionSide=hedge?(side==='buy'?'LONG':'SHORT'):'BOTH';
      const id='aster-'+randomUUID().replaceAll('-','').slice(0,28);
      this.priceWindows?.event({event:'signal',signalId:entry.id,symbol,at:entry.at});
      await this.record({event:'entry_intent',symbol,side,quantity:Number(size.quantity),price,signalId:entry.id,signalAt:entry.at,moveBps:entry.moveBps,
        thresholdBps:entry.thresholdBps,timeInForce:'IOC',orderType:'LIMIT',entryPriceWeight:0.4,marginBudget:this.state.account.availableMargin*0.9,estimatedMargin:size.margin,
        leverage:prepared.leverage,takerFee:prepared.takerFee,markPrice:q.mark.price,markAgeMs:this.now()-q.mark.at,touch,referencePrice,retainedGapBps,roundTripFeeBps,gapBps:decisionGapBps,signalGapBps:entry.gapBps,asterBookAgeMs:this.now()-q.aster.at,binanceBookAgeMs:this.now()-q.binance.at,newClientOrderId:id,user:this.user});
      if(this.draining||!this.healthy()||this.now()-entry.at>500||!this.feeds.quote(symbol).aster||!this.feeds.quote(symbol).binance){await this.record({event:'trade_terminal',reason:'entry_data_stale_before_dispatch'});return;}
      intent=true;
      const dispatch=this.now();
      const initial=await this.send({symbol,side:side.toUpperCase(),type:'LIMIT',timeInForce:'IOC',price:limit,quantity:size.quantity,positionSide,newClientOrderId:id});accepted=true;
      const ackAt=this.now();await this.record({event:'entry_ack',symbol,orderId:orderId(initial),clientOrderId:id,latencyMs:ackAt-dispatch,dispatchAt:dispatch,signalToDispatchMs:dispatch-entry.at,referencePriceAtAck:(side==='buy'?this.feeds.quote(symbol)?.binance?.bid:this.feeds.quote(symbol)?.binance?.ask)??null});
      const fill=await this.settled(symbol,id,initial),qty=Number(fill.executedQty);
      const observedPrice=Number(fill.avgPrice)>0?Number(fill.avgPrice):Number(fill.cumQuote)/qty;
      const fillPrice=Number.isFinite(observedPrice)&&observedPrice>0?observedPrice:null;
      if(!Number.isFinite(qty)||qty<0)throw Error('Aster filled quantity unavailable');
      await this.record({event:'entry_terminal',orderId:orderId(fill),state:fill.status,filled:qty,fillPrice:qty>0?fillPrice:null});
      if(qty===0){if(!this.flat(await this.refresh(true)))throw Error('Aster unfilled entry did not verify flat');await this.record({event:'trade_terminal',reason:'entry_unfilled'});return;}
      const holdMs=Math.floor(1000+this.random()*1001),deadline=this.now()+holdMs;
      this.state.activeExit={plannedHoldMs:holdMs,deadlineAt:deadline};
      await this.record({event:'exit_plan',symbol,orderId:orderId(fill),plannedHoldMs:holdMs,policy:'Timed market close',deadlineAt:deadline});
      while(this.now()<deadline)await this.sleep(Math.min(100,deadline-this.now()));
      const closeId='aster-'+randomUUID().replaceAll('-','').slice(0,28);
      await this.record({event:'close_intent',symbol,quantity:qty,reason:'timed_market_close',clientOrderId:closeId});
      const closeDispatch=this.now();
      const close=await this.send({symbol,side:side==='buy'?'SELL':'BUY',type:'MARKET',quantity:String(fill.executedQty),positionSide,
        ...(!hedge?{reduceOnly:true}:{}),newClientOrderId:closeId});
      await this.record({event:'close_ack',symbol,clientOrderId:closeId,orderId:orderId(close),latencyMs:this.now()-closeDispatch,dispatchAt:closeDispatch,deadlineDelayMs:closeDispatch-deadline});
      const closed=await this.settled(symbol,closeId,close);
      await this.record({event:'close_terminal',symbol,orderId:orderId(closed),state:closed.status,filled:Number(closed.executedQty),fillPrice:Number(closed.avgPrice)});
      if(Number(closed.executedQty)!==qty||!this.flat(await this.refresh(true)))throw Error('Aster close did not verify flat');
      await this.record({event:'trade_terminal',orderId:orderId(fill),reason:'timed_market_close',exitPrice:Number(closed.avgPrice)});
      this.state.lastReason='timed_market_close';
    }catch(e){
      this.state.lastReason=e.message;
      if(intent&&!accepted&&e instanceof AsterError&&!e.unknown&&typeof e.code==='number'){
        await this.record({event:'trade_terminal',reason:'venue_rejected_'+e.code});
      }else if(intent){this.state.status='halted';await this.record({event:'runner_halted',reason:e.message});clearInterval(this.timer);}
      else if(this.journal)await this.record({event:'entry_skipped',symbol,reason:e.message});
    }
  }
}
