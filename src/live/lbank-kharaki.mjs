// Port of the Bitbase preset. LBank quantities are multiples of volumeTick,
// which may be fractional even when the contract multiplier is one.
export const KHARAKI = Object.freeze({ name: 'Kharaki', marginShare: 0.9, capShare: 0.9,
  minHoldMs: 1000, maxHoldMs: 2000, leverage: 20 });

const positive = v => Number.isFinite(v) && v > 0;

export function kharakiClock({ dispatchMs, acknowledgedMs, observedMs, terminalMs }) {
  if (!positive(observedMs)) throw Error('missing_reconciliation_time');
  if (positive(dispatchMs) && positive(terminalMs) && terminalMs >= dispatchMs && terminalMs <= observedMs)
    return { at: terminalMs, source: 'venue_terminal' };
  if (positive(acknowledgedMs) && acknowledgedMs <= observedMs && (!positive(dispatchMs) || acknowledgedMs >= dispatchMs))
    return { at: acknowledgedMs, source: 'acknowledgement' };
  return { at: observedMs, source: 'recovery_confirmation' };
}

export function kharakiHold(random = Math.random) {
  return Math.round(KHARAKI.minHoldMs + random() * (KHARAKI.maxHoldMs - KHARAKI.minHoldMs));
}

// All caps must be verified in the same units for the account's own engine.
export function kharakiSize({ available, leverage, price, multiplier, step, minQty, minNotional,
  symbolCap, tierCap, maxQty }) {
  if (![available,price,multiplier,step,minQty,minNotional,symbolCap,tierCap,maxQty].every(positive) ||
      !Number.isSafeInteger(leverage) || leverage <= 0) return null;
  // Integer arithmetic prevents a one-tick overrun at a decimal boundary.
  const ratio = n => {
    const [m,e='0'] = String(n).split('e'), [a,b=''] = m.split('.');
    const scale = b.length - Number(e);
    return [BigInt(a+b) * 10n**BigInt(Math.max(0,-scale)), 10n**BigInt(Math.max(0,scale))];
  };
  const [p,pd] = ratio(price), [m,md] = ratio(multiplier), [s,sd] = ratio(step);
  const [bal,bd] = ratio(available), [cap,cd] = ratio(Math.min(symbolCap,tierCap)), [q,qd] = ratio(maxQty);
  const [minQ,minQD] = ratio(minQty), [minN,minND] = ratio(minNotional);
  const unit=p*m*s, den=pd*md*sd;
  const ticks=[bal*9n*BigInt(leverage)*den/(bd*10n*unit),cap*9n*den/(cd*10n*unit),
    q*9n*sd/(qd*10n*s)].reduce((a,b)=>a<b?a:b);
  if(ticks<=0n || ticks>BigInt(Number.MAX_SAFE_INTEGER) || ticks*s*minQD<minQ*sd ||
     ticks*unit*minND<minN*den) return null;
  return { quantity:Number(ticks*s)/Number(sd), notional:Number(ticks*unit)/Number(den), leverage };
}
