import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Strategy } from '../strategy.mjs';
import { LbankFuturesBroker } from './lbank-broker.mjs';
import { drawFeeSymbol, feeQuantity, kharaki2RunPolicy, openKharaki2, prepareFeeLeverage } from './kharaki2.mjs';

const rules = { volumeTick: 0.01, minVolume: 0.01, minNotional: 1, maxVolume: 10000,
  priceTick: 0.01, contractMultiplier: 1, riskLimit: 20000 };
const row = { rules, tiers: [{ leverage: 50, cap: 15000 }], long: 50, short: 50, max: 100 };

test('gap-only ignores a configured profit target only for the opted-in Kharaki2 instance', () => {
  const env = { LBANK_PRESET: 'kharaki2', LBANK_KHARAKI2_GAP_ONLY: '1', LBANK_PROFIT_TARGET_USDT: '100' };
  assert.deepEqual(kharaki2RunPolicy(env), { gapOnly: true, profitTargetUsdt: 0 });
  assert.deepEqual(kharaki2RunPolicy({ ...env, LBANK_KHARAKI2_GAP_ONLY: '0' }),
    { gapOnly: false, profitTargetUsdt: 100 });
  assert.deepEqual(kharaki2RunPolicy({ ...env, LBANK_PRESET: 'default' }),
    { gapOnly: false, profitTargetUsdt: 100 });
});

test('gap-only never enables a fee order or target after balance changes and restarts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kharaki2-gap-'));
  const file = join(dir, 'state.json');
  t.after(async () => { await unlink(file); await rmdir(dir); });
  let loop = await openKharaki2(file, () => {}, { gapOnly: true });
  assert.equal(loop.snapshot().base, null);
  // A restart before the first wallet read also remains valid.
  loop = await openKharaki2(file, () => {}, { gapOnly: true });
  for (const balance of [100, 49, 100, 1000, 1, 100000]) {
    await loop.observe(balance);
    loop = await openKharaki2(file, () => {}, { gapOnly: true });
    assert.equal(loop.snapshot().phase, 'gap');
    assert.equal(loop.snapshot().target, null);
    assert.equal(loop.snapshot().base, 100);
    assert.equal(loop.canGap(), true);
    for (const symbol of [null, ...feeSymbolsForTest]) assert.equal(loop.canFee(symbol), false);
  }
});

const feeSymbolsForTest = ['TRXUSDT', 'SOLUSDT', 'BTCUSDT', 'ETHUSDT'];
test('gap-only migrates saved fee state and preserves unfinished restoration and exchange restriction', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kharaki2-migrate-'));
  const file = join(dir, 'state.json');
  t.after(async () => { await unlink(file); await rmdir(dir); });
  await writeFile(file, JSON.stringify({ base: 100, phase: 'fee', nextAt: 123456,
    restore: 'TRXUSDT', blocked: false }));
  let loop = await openKharaki2(file, () => {}, { gapOnly: true });
  assert.equal(loop.canGap(), false);
  assert.equal(loop.canFee('TRXUSDT', 999999), false);
  assert.equal(loop.snapshot().nextAt, 123456);
  assert.equal(loop.snapshot().restore, 'TRXUSDT');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).phase, 'gap');
  await loop.restored();
  assert.equal(loop.canGap(), true);
  await loop.block();
  loop = await openKharaki2(file, () => {}, { gapOnly: true });
  await loop.observe(1000);
  assert.equal(loop.snapshot().blocked, true);
  assert.equal(loop.canGap(), false);
  assert.equal(loop.canFee(), false);
  assert.equal(loop.snapshot().target, null);
});

test('50% TRX and one sixth per remaining symbol, sizing and venue ceilings', () => {
  assert.deepEqual([0,1,2,3,4,5].map(drawFeeSymbol),
    ['TRXUSDT','TRXUSDT','TRXUSDT','SOLUSDT','BTCUSDT','ETHUSDT']);
  for (const share of [0.7, 0.8, 0.9]) {
    assert.equal(feeQuantity(row, 100, 10, share).margin, share * 100);
  }
  assert.equal(feeQuantity({ ...row, short: 20 }, 100, 10), null);
  assert.equal(feeQuantity({ ...row, tiers: [{ leverage: 50, cap: 3000 }] }, 100, 10), null);
  assert.equal(feeQuantity(row, 100, 10, 0.91), null);
});

test('fixed baseline, exact boundaries, overshoots and repeated cycles across restarts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kharaki2-'));
  const file = join(dir, 'state.json');
  t.after(async () => { await unlink(file); await rmdir(dir); });
  let loop = await openKharaki2(file);
  assert.equal(loop.canFee(), false);
  assert.equal(loop.canGap(), false);
  await loop.observe(0);
  assert.equal(loop.snapshot().base, null);
  await loop.observe(100);
  assert.equal(loop.canFee(), true);
  await loop.restoreAfter('TRXUSDT');
  assert.equal(loop.canFee('TRXUSDT'), true);
  assert.equal(loop.canFee('SOLUSDT'), false);
  await loop.closed(100000);
  loop = await openKharaki2(file);
  assert.equal(loop.canFee(null, 160000), false);
  await loop.restored();
  assert.equal(loop.canFee(null, 159999), false);
  assert.equal(loop.canFee(null, 160000), true);
  for (const [balance, mode] of [[130,'fee'],[50.01,'fee'],[50,'gap'],[99.99,'gap'],[100,'fee'],
      [49,'gap'],[120,'fee'],[30,'gap'],[60,'gap'],[100,'fee']]) {
    await loop.observe(balance);
    loop = await openKharaki2(file);
    assert.equal(loop.snapshot().phase, mode);
    assert.equal(loop.snapshot().base, 100);
    assert.equal(loop.snapshot().target, mode === 'gap' ? 100 : 50);
    assert.equal(loop.canGap(), mode === 'gap');
    assert.equal(loop.canFee(), mode === 'fee');
  }
  await loop.restoreAfter('SOLUSDT');
  await loop.observe(45);
  assert.equal(loop.canGap(), false);
  await loop.restored();
  assert.equal(loop.canGap(), true);
  await loop.block();
  loop = await openKharaki2(file);
  await loop.observe(105);
  assert.equal(loop.canGap() || loop.canFee(), false);
});

test('only verified fee entries can use a locked pair and fee fills leave gap losses alone',async t=>{
  const {openPairLocks}=await import('./pair-loss-locks.mjs');
  const {writeFile}=await import('node:fs/promises');
  const dir=await mkdtemp(join(tmpdir(),'kharaki2-'));
  const file=join(dir,'locks.json');
  t.after(async()=>{await unlink(file);await rmdir(dir)});
  await writeFile(file,JSON.stringify({version:1,pairs:{TRXUSDT:{losses:2},SOLUSDT:{losses:1}}}));
  const locks=await openPairLocks(file);
  let allowed=false;
  const broker=new LbankFuturesBroker({volumeMultiple:1,journal:async()=>{},pairLocks:locks,
    feeEntryAllowed:()=>allowed, authorization:{approved:true,grants:{submitOrders:true,cancelOrders:true},
      scope:{preset:'Kharaki',symbols:['TRXUSDT'],feeSymbols:['TRXUSDT'],maxTotalNotionalUsdt:1000}},
    transport:{request:async()=>({code:200,data:{OrderSysID:'fee-1'}})}});
  const request={symbol:'TRXUSDT',side:'buy',orderKind:'market',random:true,majorEntrySource:'kharaki_fee',
    clientOrderId:'fee',phase:'open',price:1,quantity:5};
  await assert.rejects(broker.submitIoc(request),/fee_entry_unavailable/);
  allowed=true;
  assert.equal((await broker.submitIoc(request)).accepted,true);
  await assert.rejects(broker.submitIoc({...request,random:false,orderKind:'ioc',majorEntrySource:undefined}),/pair_entry_locked/);
  locks.observe({...request,symbol:'SOLUSDT',event:'order_intent',signalId:'fee'});
  await locks.closed({signalId:'fee'});
  assert.equal(locks.due(Date.now()),false);
  assert.equal(locks.blocked('SOLUSDT'),false);
  assert.equal(locks.blocked('TRXUSDT'),true);
});

test('50x allowed only on approved symbols after support and readback', async () => {
  const changes=[];
  const broker=new LbankFuturesBroker({ volumeMultiple:1, journal: async()=>{},
    authorization:{approved:true,grants:{setLeverage:true},scope:{symbols:['TRXUSDT','OTHER'],
      preset:'Kharaki',feeSymbols:['TRXUSDT'],leverage:20,leveragePolicy:'fixed'}},
    transport:{request:async req=>{changes.push(req.body.longLeverage);return {code:200}}}});
  await assert.rejects(broker.setLeverage('OTHER',50,100),/leverage_mismatch/);
  await assert.rejects(broker.setLeverage('TRXUSDT',50,20),/leverage_mismatch/);
  let n=0;
  const settings={invalidate(){},refresh:async()=>++n===1?{...row,long:20,short:20}:row};
  const params={symbol:'TRXUSDT',broker,settings,cycle:{restoreAfter:async()=>{}},canProceed:()=>true};
  assert.ok(await prepareFeeLeverage(params));
  await broker.setLeverage('TRXUSDT',20,100);
  assert.deepEqual(changes,[50,20]);
  settings.refresh=async()=>({...row,short:20});
  assert.equal(await prepareFeeLeverage(params),false);
});

test('fee entry and partial-fill market close use 3–5 minutes while gap entries are paused', async () => {
  let ms=100000;
  const sent=[];
  const now=()=>({wallMs:ms,monoMs:ms});
  const broker={cachedRules:()=>rules,submitIoc:async order=>{
    sent.push({...order,time:ms});
    return {accepted:true,orderId:String(sent.length)};
  },reconcile:async req=>({clientOrderId:req.clientOrderId,terminal:true,remainingOpen:false,
    fills:[{id:'test',price:10,quantity:5}]}),
    account:async()=>sent.length===1?{flat:false,positionSide:sent[0].side,positionQuantity:5,
        accountPositionCount:1,openOrderCount:0}:{flat:true,openOrderCount:0}};
  const strategy=new Strategy({now,broker,journal:async()=>{},sleep:async delay=>{ms+=delay},
    market:{snapshot:()=>sent.length?null:{lbankUsable:true,lbank:{executablePrice:10}}},
    risk:{preset:'Kharaki',maxNotionalUsdt:Number.MAX_VALUE,holdMs:1000,leveragePolicy:'accept_current',
      slippageBps:10,cachedOnlyPreflight:true,entriesActive:()=>false,feeEntryAllowed:()=>true,
      feeSize:()=>feeQuantity(row,100,10,0.8),closeIocFallbackMs:1000}});
  strategy.markExposureReady('test');
  const result=await strategy.randomEntry({symbol:'TRXUSDT',orderKind:'market',majorEntrySource:'kharaki_fee',
    majorLeverage:50,holdMsMin:180000,holdMsMax:300000});
  assert.equal(result.closed,true,JSON.stringify(result));
  assert.equal(sent.length,2);
  assert.equal(sent[0].quantity,400);
  assert.equal(sent[0].orderKind,'market');
  assert.equal(sent[1].quantity,5);
  assert.equal(sent[1].reduceOnly,true);
  assert.equal(sent[1].orderKind,'market');
  assert.ok(sent[1].time-sent[0].time>=180000 && sent[1].time-sent[0].time<=300000);
});
