import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockMs, dayPlan, stepPlan, validateProfile, ExperimentProfiles, applyLiveProfile, writeState, entryFeatures, tradingDecision, selectorScore } from './experiment-profiles.mjs';
const day = Date.UTC(2026,10,29), weak={count:0,coins:0}, strong={count:4,coins:2};

test('live mode, disable/enable and Hunter changes retain order limits, observations and spent blocks',()=>{
 const dir=mkdtempSync(join(tmpdir(),'live-profiles-')),state=join(dir,'state.json'),file=join(dir,'profile.json'),at=day+20*blockMs;
 const initial={version:1,enabled:true,tradingMode:'B',hunterVariation:1};
 try{
  let e=new ExperimentProfiles(initial,state,at);writeState(file,initial);
  for(let i=0;i<12;i++)assert.equal(e.reserve(at+i),true);
  e.observations=[{symbol:'TEST',at}];const before=JSON.parse(readFileSync(state));
  e=applyLiveProfile(e,{...initial,tradingMode:'C'},file,at+20);
  assert.equal(e.profile.tradingMode,'C');assert.equal(e.reserve(at+21),false);
  assert.deepEqual(e.state.plan,before.plan);assert.deepEqual(e.observations,[{symbol:'TEST',at}]);
  const saved=JSON.parse(readFileSync(state));
  e=applyLiveProfile(e,{...e.profile,enabled:false},file,at+22);
  assert.deepEqual(JSON.parse(readFileSync(state)),saved);
  e=applyLiveProfile(e,{...e.profile,enabled:true,hunterVariation:3},file,at+23);
  assert.equal(e.reserve(at+24),false);assert.deepEqual(e.state.sends,before.sends);
  assert.equal(e.state.plan.variation,3);
  assert.deepEqual(e.state.plan.decisions.filter(d=>d.slot!==20),before.plan.decisions.filter(d=>d.slot!==20));
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('failed profile persistence rolls back the Hunter state and leaves the active profile unchanged',()=>{
 const dir=mkdtempSync(join(tmpdir(),'failed-profile-')),state=join(dir,'state'),file=join(dir,'profile'),at=day+20*blockMs;
 const initial={version:1,enabled:true,tradingMode:'B',hunterVariation:1};
 try{const e=new ExperimentProfiles(initial,state,at);e.reserve(at);writeState(file,initial);
  const before=JSON.parse(readFileSync(state));
  assert.throws(()=>applyLiveProfile(e,{...initial,tradingMode:'C',hunterVariation:4},file,at+1,{saveProfile:()=>{throw Error('disk failure')}}),/disk failure/);
  assert.deepEqual(JSON.parse(readFileSync(state)),before);assert.deepEqual(e.profile,initial);assert.deepEqual(JSON.parse(readFileSync(file)),initial);
  assert.throws(()=>applyLiveProfile(e,{...initial,tradingMode:'X'},file,at+2));
  assert.deepEqual(JSON.parse(readFileSync(state)),before);
 }finally{rmSync(dir,{recursive:true,force:true})}
});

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
    const previous = e.state.plan.decisions;
    e = new ExperimentProfiles({...profile,hunterVariation:1},path,day+48*blockMs);
    assert.equal(e.state.plan.variation,1);
    assert.deepEqual(e.state.plan.decisions.slice(0,-1),previous.slice(0,-1));
    assert.deepEqual(e.state.sends,saved.sends);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('live Hunter changes reevaluate the current block and respect the daily block allowance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'profiles-'));
  try {
    const profile = { version: 1, enabled: true, tradingMode: 'C', hunterVariation: 1 };
    const e = new ExperimentProfiles(profile, join(dir, 'state.json'), day);
    for (let slot = 0; slot < 48; slot++) {
      const at = day + slot * blockMs;
      e.tick(at);
      const decisions = e.state.plan.decisions.filter(d => d.slot !== slot);
      e.profile = { ...profile, hunterVariation: slot < 20 ? 3 : 4 };
      e.tick(at + 1);
      assert.deepEqual(e.state.plan.decisions.filter(d => d.slot !== slot), decisions);
      if (slot === 0) {
        assert.equal(e.active(at + 1), false);
        assert.ok(e.state.plan.usedBase.includes(slot));
        e.profile = profile;
        assert.equal(e.active(at + 2), true);
      }
    }
    assert.ok(e.state.plan.decisions.filter(d => d.active).length <= 24);
  } finally { rmSync(dir, {recursive:true,force:true}); }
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
  const c=tradingDecision('C',f);assert.equal(c.allowed,c.score>=c.threshold);assert.equal(c.reason,c.allowed?'smart_selector_selected':'smart_selector_rejected');assert.ok(c.score>=0&&c.score<=1);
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

test('Smart Selector admits high scores, rejects low and missing scores, and never sends random entries', () => {
  const f={size_depth_ratio:0.001,notional:1500,remaining_gap_bps:50,spread_bps:8,lb_age_ms:100,bn_age_ms:10,aggression_bps:20,depth_usdt:1500000};
  assert.equal(tradingDecision('C',f).allowed,true);
  assert.equal(tradingDecision('C',{...f,size_depth_ratio:1000}).allowed,false);
  assert.equal(tradingDecision('C',{...f,bn_age_ms:NaN}).allowed,false);
  assert.equal(tradingDecision('C',null).allowed,false);
  assert.equal(tradingDecision('C',f,true).allowed,false);
});
