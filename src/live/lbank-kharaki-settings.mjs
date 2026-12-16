import { KHARAKI, kharakiSize } from './lbank-kharaki.mjs';

const pos = x => Number.isFinite(x) && x > 0;
const integer = x => Number.isSafeInteger(x) && x > 0;

export function tiersFrom(response) {
  if (response?.code !== 200 || !Array.isArray(response.data) || !response.data.length)
    throw Error('kharaki_tiers_unavailable');
  const tiers = response.data.map(row => ({ leverage:Number(row.maxLeverage),
    cap:Math.min(Number(row.riskLimit),Number(row.riskLimitRisk ?? row.riskLimit)) }));
  if (tiers.some(t => !integer(t.leverage) || !pos(t.cap))) throw Error('kharaki_tier_invalid');
  return tiers;
}
export const tierCap = (tiers,l) => Math.max(0,...tiers.filter(t=>t.leverage>=l).map(t=>t.cap));
export function supportsFixedLeverage(row) {
  return Boolean(row && row.max >= KHARAKI.leverage && tierCap(row.tiers, KHARAKI.leverage) > 0);
}
export function atFixedLeverage(row) {
  return supportsFixedLeverage(row) && row.long === KHARAKI.leverage && row.short === KHARAKI.leverage;
}

// Classic serves brackets and account leverage per instrument. Cache reads
// off the order path and coalesce refreshes when a cold instrument signals.
export function classicSettings(broker, now=Date.now) {
  const rows=new Map(), pending=new Map(), failures=new Map();
  async function refresh(symbol) {
    if (pending.has(symbol)) return pending.get(symbol);
    if (now() < (failures.get(symbol) ?? 0)) return null;
    const task=(async()=>{
      const instrumentID=broker.venueSymbols.get(symbol);
      if (!instrumentID) throw Error('kharaki_symbol_unknown');
      const previous=rows.get(symbol);
      const request=(path,body)=>broker.transport.request({path,method:'POST',body});
      const [rules,tiers,settings]=await Promise.all([broker.rules(symbol),
        previous && now()-previous.tierAt<90000 ? previous.tiers :
          request('/cfd/member/v1/getMarginRate',{instrumentID}).then(tiersFrom),
        request('/cfd/action/v1.0/SendQryLeverage',{InstrumentID:instrumentID,ExchangeID:'Exchange'})]);
      const value=settings?.code===200 && settings.data?.length===1 && settings.data[0]?.data;
      const long=Number(value?.LongLeverage), short=Number(value?.ShortLeverage);
      const max=Math.min(Number(value?.LongMaxLeverage),Number(value?.ShortMaxLeverage));
      if (value?.InstrumentID !== instrumentID || ![long,short,max].every(integer)) throw Error('kharaki_leverage_unverified');
      const row={rules,tiers,long,short,max,at:now(),tierAt:previous?.tiers===tiers ? previous.tierAt : now()};
      rows.set(symbol,row);return row;
    })().catch(()=>{rows.delete(symbol);failures.set(symbol,now()+15000);return null;})
      .finally(()=>pending.delete(symbol));
    pending.set(symbol,task);return task;
  }
  function get(symbol) {
    const r=rows.get(symbol);
    return r && now()-r.at<=15000 && now()-r.tierAt<=90000 && broker.cachedRules(symbol)===r.rules ? r : null;
  }
  function size(symbol,side,price,available) {
    const r=get(symbol);if(!atFixedLeverage(r))return null;
    const leverage=KHARAKI.leverage;
    return kharakiSize({available,price,leverage,tierCap:tierCap(r.tiers,leverage),symbolCap:r.rules.riskLimit,
      multiplier:r.rules.contractMultiplier,step:r.rules.volumeTick,minQty:r.rules.minVolume,
      maxQty:r.rules.maxVolume,minNotional:r.rules.minNotional});
  }
  return {refresh,get,size,invalidate:s=>rows.delete(s)};
}
