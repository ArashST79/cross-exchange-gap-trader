import {test} from 'node:test';
import assert from 'node:assert/strict';
import {kharakiSize, kharakiClock, kharakiHold} from './lbank-kharaki.mjs';
const base={available:10,leverage:20,price:3,multiplier:1,step:0.1,minQty:0.1,minNotional:1,
  symbolCap:1000,tierCap:1000,maxQty:1000};
test('independent margin and venue ceilings with LBank quantity increments',()=>{
  assert.equal(kharakiSize(base).quantity,60);
  assert.equal(kharakiSize({...base,tierCap:100}).quantity,30);
  assert.equal(kharakiSize({...base,symbolCap:50}).quantity,15);
  assert.equal(kharakiSize({...base,maxQty:10.3}).quantity,9.2);
  assert.equal(kharakiSize({...base,leverage:null}),null);
  assert.equal(kharakiSize({...base,tierCap:null}),null);
  assert.equal(kharakiSize({...base,maxQty:0.1}),null);
});
test('timed market deadline anchors and draw range',()=>{
  const t={dispatchMs:100,acknowledgedMs:150,observedMs:250};
  assert.equal(kharakiClock({...t,terminalMs:140}).at,140);
  for(const terminalMs of [null,90,251]) assert.equal(kharakiClock({...t,terminalMs}).at,150);
  assert.equal(kharakiClock({observedMs:250}).at,250);
  assert.deepEqual([0,.5,1].map(x=>kharakiHold(()=>x)),[1000,1500,2000]);
});

import {classicSettings,tiersFrom,supportsFixedLeverage,atFixedLeverage} from './lbank-kharaki-settings.mjs';
import {Strategy} from '../strategy.mjs';
import {LbankFuturesBroker} from './lbank-broker.mjs';
test('20x requires venue support and verified settings on both sides',()=>{
  const tiers=tiersFrom({code:200,data:[{maxLeverage:'10',riskLimit:2000},{maxLeverage:'50',riskLimit:200,riskLimitRisk:100}]});
  const row={tiers,max:50,long:20,short:20};
  assert.ok(atFixedLeverage(row));
  assert.equal(supportsFixedLeverage({...row,max:10}),false);
  assert.equal(supportsFixedLeverage({...row,tiers:tiers.slice(0,1)}),false);
  assert.equal(atFixedLeverage({...row,short:50}),false);
  assert.equal(atFixedLeverage({...row,long:10}),false);
  assert.throws(()=>tiersFrom({code:200,data:[]}));
});
test('requires fresh side-specific settings for the exact instrument',async()=>{
  let now=1000,instrument='XYZ',shortLeverage=10;
  const rules={riskLimit:1000,maxVolume:100,minVolume:.1,minNotional:1,contractMultiplier:1,volumeTick:.1};
  const broker={venueSymbols:new Map([['XYZ','XYZ']]),rules:async()=>rules,cachedRules:()=>rules,
    transport:{request:async({path})=>path.includes('MarginRate')?{code:200,data:[{maxLeverage:50,riskLimit:1000}]}:
      {code:200,data:[{data:{InstrumentID:instrument,LongLeverage:20,ShortLeverage:shortLeverage,LongMaxLeverage:50,ShortMaxLeverage:50}}]}}};
  const k=classicSettings(broker,()=>now);await k.refresh('XYZ');
  assert.equal(k.size('XYZ','buy',3,10),null);assert.equal(k.size('XYZ','sell',3,10),null);
  shortLeverage=20;await k.refresh('XYZ');
  assert.equal(k.size('XYZ','buy',3,10).quantity,60);assert.equal(k.size('XYZ','sell',3,10).quantity,60);
  now+=15001;assert.equal(k.size('XYZ','buy',3,10),null);
  instrument='OTHER';assert.equal(await k.refresh('XYZ'),null);
});
test('full and partial fills market-close the verified residual at the deadline even without a quote',async()=>{
  for(const residual of [1,4]){
    let ms=1000,checks=0;const requests=[];
    const broker=new LbankFuturesBroker({volumeMultiple:1,journal:async()=>{},authorization:{approved:true,
      grants:{submitOrders:true,cancelOrders:true},scope:{preset:'Kharaki',symbols:['XYZ'],maxTotalNotionalUsdt:1000}},
      transport:{request:async req=>{requests.push(req);return {code:200,data:{OrderSysID:'close-1'}};}}});
    const ctx={risk:{preset:'Kharaki',slippageBps:10},market:{snapshot:()=>null},now:()=>({wallMs:ms,monoMs:ms}),
      sleep:async d=>{ms+=d},journal:async()=>{},accountAfterFailure:async()=>++checks===1?
        {flat:false,positionSide:'buy',positionQuantity:residual,openOrderCount:0}:{flat:true,openOrderCount:0},
      order:async(sig,phase,order)=>{assert.equal(ms,2400);assert.equal(order.quantity,residual);assert.equal(order.reduceOnly,true);
        return broker.submitIoc({...order,phase,symbol:sig.symbol,clientOrderId:'test-close'});}};
    const state={side:'buy',exitSide:'sell',quantity:4,signal:{id:'signal',symbol:'XYZ'},exitPlan:{
      entryPrice:100,quantity:4,clockStart:1000,deadlineAt:2400,gapMode:'timed_market'}};
    const decision=await Strategy.prototype.runExitPolicy.call(ctx,state);
    const result=await Strategy.prototype.closeOnce.call(ctx,state,{contractMultiplier:1},decision.reason);
    assert.equal(result.closed,true);assert.equal(requests.length,1);
    assert.equal(requests[0].body.OffsetFlag,'1');assert.equal(requests[0].body.OrderPriceType,'4');
    assert.equal('Price' in requests[0].body,false);
  }
});

test('a Binance trade triggering a jump prepares cold settings and submits exactly one verified IOC',async()=>{
  const at={wallMs:1000,monoMs:1000};
  const rules={priceTick:.01,volumeTick:.1,minVolume:.1,maxVolume:1000,minNotional:1,riskLimit:10000,contractMultiplier:1};
  const quote={lbankUsable:true,lbank:{bid:9.99,ask:10,executablePrice:10},binanceBook:{usable:true,bid:10.2,ask:10.21}};
  const sent=[],events=[];
  const b={cachedRules:()=>rules,submitIoc:async order=>{sent.push(order);return {accepted:true,orderId:'1'}},
    reconcile:async req=>({clientOrderId:req.clientOrderId,terminal:true,remainingOpen:false,fills:[],noExposure:true}),
    account:async()=>({flat:true,openOrderCount:0})};
  let verified=false, reads=0;
  const strategy=new Strategy({market:{push(){},snapshot:()=>quote},now:()=>at,journal:async row=>events.push(row),broker:b,
    canEnter:()=>verified,
    globalCooldownMs:0,pairCooldownMs:0,minAttemptGapMs:0,risk:{preset:'Kharaki',maxNotionalUsdt:Number.MAX_VALUE,
      holdMs:1000,leveragePolicy:'accept_current',slippageBps:10,entryPricing:'binance_jump',cachedOnlyPreflight:true,
      signalMode:'confirmed_binance_jump',jumpConfirmations:1,
      prepareCandidate:async()=>{reads++;await Promise.resolve();verified=true;},
      gapEntryOrderKind:'ioc',entryReferenceShare:.5,kharakiSize:(_s,_side,price)=>({quantity:20,notional:20*price,leverage:20})}});
  strategy.markExposureReady('test_flat');
  await strategy.trade('XYZ',{id:1,price:10,at:{wallMs:950,monoMs:950},exchangeMs:950});
  await strategy.trade('XYZ',{id:2,price:10.2,at,exchangeMs:1000});
  assert.equal(reads,1);
  assert.equal(strategy.takeConfirmedJump('XYZ',at),null);
  assert.equal(sent.length,1,JSON.stringify(events.map(x=>[x.event,x.reason,x.cause])));
  assert.equal(sent[0].quantity,20);assert.equal(sent[0].entryLeverage,20);assert.equal(sent[0].orderKind,'ioc');
  assert.equal(strategy.halted,false);
});

test('TRUTHUSDT exits the verified position when only the first fill is visible', async () => {
  const sentQuantity = 166017.7;
  const firstFill = { id:'fill-1', price:0.010793, quantity:4467.5 };
  for (const scenario of ['normal', 'recovery', 'larger unrelated position']) {
    let ms = 10000, accountReads = 0, closed = false;
    const events = [], sent = [];
    const now = () => ({ wallMs:ms, monoMs:ms });
    const rules = {priceTick:.000001,volumeTick:.1,minVolume:.1,maxVolume:300000,minNotional:5,
      riskLimit:5333,contractMultiplier:1};
    const quote = {lbankUsable:true,lbank:{bid:.010791,ask:.010792,executablePrice:.010792},
      binanceBook:{usable:true,bid:.010877,ask:.01088}};
    const broker = {
      cachedRules:()=>rules,
      async submitIoc(order) {
        sent.push({...order, at:ms});
        if (order.reduceOnly) closed=true;
        return {accepted:true,orderId:order.reduceOnly?'exit-1':'entry-1'};
      },
      async reconcile(request) {
        if (request.phase==='open') ms+=1412;
        return {clientOrderId:request.clientOrderId,terminal:true,remainingOpen:false,
          fills:request.phase==='open'?[firstFill]:[]};
      },
      async account() {
        accountReads++;
        if (scenario==='recovery' && accountReads===1) throw Error('one_position_read_failed');
        return closed?{flat:true,accountPositionCount:0,openOrderCount:0}:
          {flat:false,positionSide:'buy',accountPositionCount:1,openOrderCount:0,
            positionQuantity:sentQuantity+(scenario==='larger unrelated position'?100:0),positionOpenPrice:.0107929};
      },
      fillsForOrder:async()=>({fills:[firstFill],complete:true}),
    };
    const strategy = new Strategy({broker,market:{snapshot:()=>quote},now,journal:async row=>events.push(row),
      sleep:async delay=>{ms+=delay},risk:{preset:'Kharaki',maxNotionalUsdt:Number.MAX_VALUE,holdMs:1000,
        leveragePolicy:'accept_current',slippageBps:10,entryPricing:'binance_jump',cachedOnlyPreflight:true,
        closeIocFallbackMs:1000,gapEntryOrderKind:'ioc',entryReferenceShare:.5,
        kharakiSize:(_s,_side,price)=>({quantity:sentQuantity,notional:sentQuantity*price,leverage:20})}});
    strategy.markExposureReady('test_flat');
    await strategy.onSignal({id:'truth',symbol:'TRUTHUSDT',side:'buy',moveBps:101,at:now(),
      triggerMode:'confirmed_binance_jump'});
    if (scenario==='larger unrelated position') {
      assert.equal(sent.length,1);
      assert.ok(events.some(row=>row.event==='exposure_unknown'));
      continue;
    }
    assert.equal(sent.length,2,scenario);
    assert.equal(sent[1].quantity,sentQuantity);
    assert.equal(sent[1].reduceOnly,true);
    assert.equal(sent[1].orderKind,'market');
    const plan=events.find(row=>row.event==='exit_plan');
    assert.equal(plan.quantity,sentQuantity);
    assert.equal(sent[1].at,Math.max(11412,plan.deadlineAt));
    assert.ok(sent[1].at<=12000);
    assert.equal(strategy.exposureState,'ready');
  }
});
