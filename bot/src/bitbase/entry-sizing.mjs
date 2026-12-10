import { kharaki } from './kharaki.mjs';

// Independent ceilings. A margin-limited order doesn't get a second discount.
export const entryMarginPolicy = kharaki.marginPolicy;

export function bufferedLimit(symbolCap, tierCap) {
  return Math.min(symbolCap, tierCap) * entryMarginPolicy.exchangeCapFraction;
}

const positive = n => Number.isFinite(n) && n > 0;
export function entryMarginPlan(availableMargin) {
  if (!positive(availableMargin)) return null;
  const budget = availableMargin * entryMarginPolicy.maxFraction;
  return { minUsdt: budget, maxUsdt: budget };
}

// Convert decimal exchange values to fractions before flooring whole contracts.
// For example, 0.3 / 0.1 must yield three contracts, not two.
function decimal(value) {
  const [mantissa, power = '0'] = String(value).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const scale = fraction.length - Number(power);
  return [BigInt(whole + fraction) * 10n ** BigInt(Math.max(0, -scale)), 10n ** BigInt(Math.max(0, scale))];
}

const [marginShare, marginScale] = decimal(entryMarginPolicy.maxFraction);
const [capShare, capScale] = decimal(entryMarginPolicy.exchangeCapFraction);

export function sizeEntry({ availableMargin, leverage, price, contractSize, minQty, minNotional, maxNotional,
  leverageMaxNotional = maxNotional, maxQty }) {
  if (![availableMargin, leverage, price, contractSize, minQty, minNotional, maxNotional, leverageMaxNotional]
    .every(positive) || !Number.isSafeInteger(leverage) ||
    (maxQty !== undefined && !positive(maxQty))) return null;
  const [p, pd] = decimal(price), [c, cd] = decimal(contractSize);
  const unit = p * c, divisor = pd * cd;
  const [margin, md] = decimal(availableMargin);
  const [cap, capd] = decimal(Math.min(maxNotional, leverageMaxNotional));
  const [min, mind] = decimal(minNotional);
  const affordable = margin * marginShare * BigInt(leverage) * divisor / (marginScale * md * unit);
  const allowed = cap * capShare * divisor / (capScale * capd * unit);
  const quantityLimit = maxQty === undefined ? Number.MAX_SAFE_INTEGER :
    Number(BigInt(Math.floor(maxQty)) * capShare / capScale);
  const quantity = Math.min(Number(affordable), Number(allowed), quantityLimit);
  if (!Number.isSafeInteger(quantity) || quantity < minQty || BigInt(quantity) * unit * mind < min * divisor) return null;
  const notional = Number(BigInt(quantity) * unit) / Number(divisor);
  if (!positive(notional)) return null;
  return { quantity, notional, marginBudget: entryMarginPlan(availableMargin).maxUsdt, estimatedMargin: notional / leverage };
}
