import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import model from './entry-selector-model.json' with { type: 'json' };
export const profileFile = 'experiment-profile.json';
export const profileStateFile = 'experiment-profile-state.json';
export const defaultProfile = () => ({ version: 1, enabled: false, tradingMode: 'A', hunterVariation: 1 });
export function validateProfile(p) {
  if (p?.version !== 1 || typeof p.enabled !== 'boolean' || !['A','B','C'].includes(p.tradingMode) ||
      ![1,2,3,4].includes(p.hunterVariation)) throw Error('Choose trading mode A/B/C and Hunter variation 1–4.');
  return { version: 1, enabled: p.enabled, tradingMode: p.tradingMode, hunterVariation: p.hunterVariation };
}
export function readProfile(path) {
  try { return validateProfile(JSON.parse(readFileSync(path, 'utf8'))); }
  catch (e) { if (e.code === 'ENOENT') return defaultProfile(); throw e; }
}
export function writeState(path, state) {
  writeFileSync(path + '.tmp', JSON.stringify(state), { flush: true });
  renameSync(path + '.tmp', path);
}
// This runner accepts multiplier-1 instruments only; quote sizes are base units.
export function entryFeatures(quote, order) {
  if (order.contractMultiplier !== 1 || !quote?.lbankUsable || !quote?.binanceBook?.usable) return null;
  const buy = order.side === 'buy', lb = quote.lbank, bn = quote.binanceBook;
  const levels = buy ? lb.levels?.asks : lb.levels?.bids;
  if (!Array.isArray(levels) || !levels.length || !(order.price > 0 && order.quantity > 0)) return null;
  let depth = 0;
  for (const [price, quantity] of levels) {
    if (!(Number.isFinite(price) && price > 0 && Number.isFinite(quantity) && quantity >= 0)) return null;
    if (buy ? price <= order.price : price >= order.price) depth += price * quantity;
  }
  const reference = buy ? bn.bid : bn.ask, touch = buy ? lb.ask : lb.bid;
  const notional = order.price * order.quantity;
  const f = { size_depth_ratio: notional / depth, notional,
    remaining_gap_bps: (buy ? reference - order.price : order.price - reference) / order.price * 10000,
    spread_bps: (lb.ask - lb.bid) / ((lb.ask + lb.bid) / 2) * 10000,
    lb_age_ms: lb.ageMs, bn_age_ms: bn.ageMs,
    aggression_bps: (buy ? order.price - touch : touch - order.price) / touch * 10000,
    depth_usdt: depth };
  return Object.values(f).every(Number.isFinite) && depth > 0 && f.lb_age_ms >= 0 && f.bn_age_ms >= 0 ? f : null;
}
export function selectorScore(f) {
  if (!f || !model.features.every(k => Number.isFinite(f[k]))) return null;
  let z = model.intercept;
  model.features.forEach((k,i) => {
    const x = i === 0 ? Math.log10(Math.min(1000, Math.max(1e-6, f[k]))) : Math.log1p(Math.max(0, f[k]));
    z += model.coefficients[i] * (x - model.mean[i]) / model.scale[i];
  });
  return 1 / (1 + Math.exp(-z));
}
export function tradingDecision(mode, features, random = false) {
  if (random) return { allowed: false, reason: 'experiment_no_random_entries' };
  if (mode === 'A') return { allowed: true, reason: 'broad_control' };
  if (!features) return { allowed: false, reason: 'experiment_missing_features' };
  if (mode === 'B') return { allowed: features.depth_usdt >= 30000, reason: 'liquid_window', depthUsdt: features.depth_usdt };
  if (mode !== 'C') throw Error('invalid_trading_mode');
  const score = selectorScore(features);
  const selected = Number.isFinite(score) && score >= model.accept_score_at_least;
  return { allowed: selected, reason: selected ? 'smart_selector_selected' : 'smart_selector_rejected', score,
    wouldSelect: selected, threshold: model.accept_score_at_least };
}
export const blockMs = 30 * 60_000;
const dayMs = 48 * blockMs;
export function dayPlan(at, variation) {
  const day = Math.floor(at / dayMs), start = (variation - 1) * 12;
  const preferred = Array.from({ length: 16 }, (_,i) => (start + i) % 48).sort((a,b) => a-b);
  // Eight half-hour fallbacks, spread through the 16 hours outside preference.
  const fallback = Array.from({ length: 8 }, (_,i) => (start + 16 + i * 4 + (variation - 1) % 4) % 48).sort((a,b) => a-b);
  return { day, variation, preferred, fallback, extra: [], processed: [], decisions: [] };
}
export function stepPlan(plan, at, opportunity) {
  const slot = Math.floor(at / blockMs) % 48;
  if (plan.processed.includes(slot)) return false;
  plan.processed.push(slot);
  const preferred = plan.preferred.includes(slot), fallback = plan.fallback.includes(slot);
  const previous = plan.decisions.find(d => d.slot === slot - 1);
  // Proposed, not fitted: several fresh signals across multiple coins in 5 min.
  const strong = opportunity.count >= (previous?.active ? 2 : 3) && opportunity.coins >= 2;
  let reason = preferred ? 'preferred' : fallback ? 'fallback' : 'rest';
  if (!preferred && !fallback && strong) {
    const future = plan.fallback.find(s => s > slot && !plan.processed.includes(s));
    if (future !== undefined) {
      plan.fallback = plan.fallback.filter(s => s !== future); plan.fallback.push(slot);
      reason = 'opportunity_replaces_future_fallback';
    } else if (plan.extra.length < 8) { plan.extra.push(slot); reason = 'opportunity_extension'; }
  }
  const active = preferred || plan.fallback.includes(slot) || plan.extra.includes(slot);
  plan.decisions.push({ slot, active, reason, opportunity, at });
  return true;
}
function reschedulePlan(previous, at, variation) {
  const slot = Math.floor(at / blockMs) % 48;
  const next = dayPlan(at, variation);
  next.processed = previous.processed.filter(s => s !== slot);
  next.decisions = previous.decisions.filter(d => d.slot !== slot);
  next.extra = previous.extra;
  next.usedBase = [...new Set([...(previous.usedBase ?? []),
    ...previous.decisions.filter(d => d.active && !previous.extra.includes(d.slot)).map(d => d.slot)])];
  let remaining = Math.max(0, 24 - next.usedBase.length);
  const canAllocate = s => {
    if (s < slot || next.processed.includes(s)) return false;
    if (next.usedBase.includes(s) || next.extra.includes(s)) return true;
    if (!remaining) return false;
    remaining--;
    return true;
  };
  next.preferred = next.preferred.filter(canAllocate);
  next.fallback = next.fallback.filter(canAllocate);
  return next;
}
export class ExperimentProfiles {
  constructor(profile, path, at = Date.now(), {persist=true,observations=[]} = {}) {
    this.profile = validateProfile(profile); this.path = path; this.observations = [...observations];this.persist=persist;
    this.state = { version: 1, sends: [], plan: null };
    if (!this.profile.enabled) return; // Legacy mode must not read or overwrite experimental budgets.
    try { this.state = JSON.parse(readFileSync(path, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; this.state = { version: 1, sends: [], plan: null }; }
    if (this.state.version !== 1 || !Array.isArray(this.state.sends) || !this.state.sends.every(Number.isFinite)) throw Error('Invalid experiment state');
    // Always validate persisted decisions before they can permit entries.
    const p = this.state.plan;
    if (p && (!Number.isInteger(p.day) || ![1,2,3,4].includes(p.variation) ||
      !['preferred','fallback','extra','processed'].every(k => Array.isArray(p[k]) && p[k].every(s => Number.isInteger(s) && s >= 0 && s < 48)) ||
      (p.usedBase !== undefined && (!Array.isArray(p.usedBase) || !p.usedBase.every(s => Number.isInteger(s) && s >= 0 && s < 48))) ||
      !Array.isArray(p.decisions) || p.decisions.some(d => !Number.isInteger(d.slot) || typeof d.active !== 'boolean'))) throw Error('Invalid Hunter plan');
    this.tick(at);
  }
  observe(symbol, at, quote, side, limitPrice) {
    const lb=quote?.lbank, bn=quote?.binanceBook;
    if (!lb || !bn) return;
    const price=limitPrice ?? (side==='buy'?lb.ask:lb.bid);
    const f=entryFeatures(quote,{ side, price, quantity:1, contractMultiplier:1 });
    if (!f || f.lb_age_ms > 500 || f.bn_age_ms > 500 || f.depth_usdt < 30000 || f.remaining_gap_bps < 32) return;
    // One observation per symbol per 30 seconds, rather than counting repeated ticks.
    this.observations=this.observations.filter(o=>at-o.at<=300000 && at>=o.at);
    if (!this.observations.some(o=>o.symbol===symbol && at-o.at<30000)) this.observations.push({symbol,at});
  }
  tick(at=Date.now()) {
    if (!this.profile.enabled) return;
    const day=Math.floor(at/dayMs);
    if (!this.state.plan || this.state.plan.day !== day) this.state.plan=dayPlan(at,this.profile.hunterVariation);
    const changed = this.state.plan.variation !== this.profile.hunterVariation;
    if (changed) this.state.plan = reschedulePlan(this.state.plan, at, this.profile.hunterVariation);
    if (stepPlan(this.state.plan,at,this.recentOpportunity(at)) || changed) this.save();
  }
  recentOpportunity(at) {
    const recent = this.observations.filter(o => at - o.at <= 300000 && at >= o.at);
    return { count: recent.length, coins: new Set(recent.map(o => o.symbol)).size };
  }
  resetUsage(at = Date.now()) {
    if (!this.profile.enabled) throw Error('Opportunity Hunter is disabled');
    const plan = dayPlan(at, this.profile.hunterVariation);
    stepPlan(plan, at, this.recentOpportunity(at));
    const state = { ...this.state, plan };
    if (this.persist) writeState(this.path, state);
    this.state = state;
  }
  active(at=Date.now()) {
    if (!this.profile.enabled) return true;
    this.tick(at);
    return this.state.plan.decisions.find(d=>d.slot===Math.floor(at/blockMs)%48)?.active === true;
  }
  reserve(at=Date.now()) {
    this.state.sends=this.state.sends.filter(t=>at-t<3600000); // future timestamps remain conservative on clock rollback
    if(this.state.sends.length>=12) return false;
    this.state.sends.push(at); this.save(); return true;
  }
  save(){if(this.persist)writeState(this.path,this.state)}
}

// Called while entries are paused. No await occurs between budget persistence,
// profile persistence, and publishing the replacement in the caller.
export function applyLiveProfile(current,profile,profilePath,at=Date.now(),{saveProfile=writeState}={}){
 const next=validateProfile(profile);
 const candidate=new ExperimentProfiles(next,current.path,at,{persist:false,observations:current.observations});
 let previous;try{previous=readFileSync(current.path,'utf8')}catch(e){if(e.code!=='ENOENT')throw e}
 if(next.enabled)writeState(current.path,candidate.state);
 try{saveProfile(profilePath,next)}catch(error){
  if(next.enabled){if(previous!==undefined)writeState(current.path,JSON.parse(previous));else unlinkSync(current.path)}
  throw error;
 }
 candidate.persist=true;
 return candidate;
}
