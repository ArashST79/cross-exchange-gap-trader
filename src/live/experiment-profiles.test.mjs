import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockMs, dayPlan, stepPlan, validateProfile, ExperimentProfiles, entryFeatures, tradingDecision, selectorScore } from './experiment-profiles.mjs';
const day = Date.UTC(2026,10,29), weak={count:0,coins:0}, strong={count:4,coins:2};

test('all variations cover 12 hours without overlap inside their own plan, including Pacific midnight', () => {
  for(let variation=1;variation<=4;variation++) {
    const p=dayPlan(day,variation);
    assert.equal(new Set([...p.preferred,...p.fallback]).size,24);
    for(let slot=0;slot<48;slot++) stepPlan(p,day+slot*blockMs,weak);
    assert.equal(p.decisions.filter(d=>d.active).length,24);
  }
  const p=dayPlan(day,4); assert.ok(p.preferred.includes(0)); assert.ok(p.preferred.includes(47)); assert.ok(!p.preferred.includes(4));
});
test('strong opportunities replace only future fallback blocks, then cap extensions at 16 hours', () => {
  for(let variation=1;variation<=4;variation++) {
    const p=dayPlan(day,variation);
    for(let slot=0;slot<48;slot++) {
      const past=p.decisions.map(d=>({...d}));
      stepPlan(p,day+slot*blockMs,strong);
      assert.deepEqual(p.decisions.slice(0,past.length),past);
      assert.equal(new Set([...p.preferred,...p.fallback]).size,24);
      assert.ok(new Set([...p.preferred,...p.fallback,...p.extra]).size<=32);
      assert.equal(stepPlan(p,day+slot*blockMs,strong),false);
    }
    assert.equal(p.decisions.filter(d=>d.active).length,32);
  }
});
test('restart retains sends and decisions; rolling-hour cap expires, daily budget resets but cap does not', () => {
  const dir=mkdtempSync(join(tmpdir(),'profiles-')),path=join(dir,'state.json');
  const profile={version:1,enabled:true,tradingMode:'B',hunterVariation:4};
  try {
    const at=day+47*blockMs;
    let e=new ExperimentProfiles(profile,path,at);
    for(let i=0;i<12;i++) assert.equal(e.reserve(at+i),true);
    assert.equal(e.reserve(at+20),false);
    e=new ExperimentProfiles(profile,path,at+30);
    assert.equal(e.reserve(at+30),false);
    e.tick(day+48*blockMs);
    assert.equal(e.state.plan.day,Math.floor(day/86400000)+1);
    assert.equal(e.reserve(day+48*blockMs),false);
    assert.equal(e.reserve(at+3600000+12),true);
    const saved=JSON.parse(readFileSync(path));assert.equal(saved.sends.length,1);
    assert.throws(()=>new ExperimentProfiles({...profile,hunterVariation:1},path,day+48*blockMs),/next UTC day/);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('liquidity sums only eligible levels and does not demand full size; features match research formulas', () => {
  const q={lbankUsable:true,binanceBook:{usable:true,bid:102,ask:103,ageMs:20},lbank:{bid:99,ask:100,ageMs:100,levels:{asks:[[100,100],[101,200],[102,900]],bids:[[99,400],[98,900]]}}};
  const f=entryFeatures(q,{side:'buy',price:101,quantity:1000,contractMultiplier:1});
  assert.equal(f.depth_usdt,30200);assert.equal(f.notional,101000);
  assert.equal(f.spread_bps,10000/99.5);
  assert.equal(tradingDecision('B',f).allowed,true);
  assert.equal(entryFeatures(q,{side:'buy',price:101,quantity:1000,contractMultiplier:10}),null);
  assert.equal(tradingDecision('B',null).allowed,false);
  assert.equal(tradingDecision('A',null).allowed,true);
  assert.equal(tradingDecision('A',f,true).allowed,false);
  const sell=entryFeatures(q,{side:'sell',price:99,quantity:1,contractMultiplier:1});
  assert.equal(sell.depth_usdt,39600);
  const c=tradingDecision('C',f);assert.equal(c.allowed,false);assert.equal(c.reason,'smart_selector_shadow_only');assert.ok(c.score>=0&&c.score<=1);
  assert.equal(selectorScore({...f,bn_age_ms:null}),null);
});
test('profiles reject invalid values and missing features do not wake Hunter', () => {
  assert.throws(()=>validateProfile({version:1,enabled:true,tradingMode:'X',hunterVariation:1}));
  const dir=mkdtempSync(join(tmpdir(),'profiles-'));
  try {
    const e=new ExperimentProfiles({version:1,enabled:true,tradingMode:'A',hunterVariation:1},join(dir,'state'),day);
    e.observe('A',day,null,'buy');assert.equal(e.observations.length,0);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
