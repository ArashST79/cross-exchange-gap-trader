import { readFile } from 'node:fs/promises';

export const entryPriceWeightFile = 'entry-price-weight.json';
export const validEntryPriceWeight = value => Number.isInteger(value) && value >= 0 && value <= 100;

export async function readEntryPriceWeight(path) {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (!validEntryPriceWeight(value)) throw Error('Invalid entry price weight');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return 40;
    throw error;
  }
}

export const ENTRY_GAP_BPS=30;
export function jumpGapEntry(signal,quote,rules,referenceShare){
 const lb=quote?.lbank,bb=quote?.binanceBook,buy=signal.side==='buy';
 if(!quote?.lbankUsable||!bb?.usable||!(bb.bid>0&&bb.ask>bb.bid&&lb.bid>0&&lb.ask>lb.bid))return {ok:false,reason:'jump_gap_quotes_unusable'};
 const touch=buy?lb.ask:lb.bid,reference=buy?bb.bid:bb.ask;
 const gapBps=(buy?reference/touch-1:touch/reference-1)*10000;
 if(gapBps+1e-9<ENTRY_GAP_BPS)return {ok:false,reason:'jump_gap_below_minimum',gapBps};
 const target=referenceShare==null?null:touch+(reference-touch)*referenceShare;
 const maxOffsetBps=target==null?Math.abs(signal.moveBps)/2:Math.abs(target/touch-1)*10000;
 if(!rules)return {ok:true,gapBps,touch,reference};
 const tick=rules.priceTick;if(!(tick>0))return {ok:false,reason:'jump_gap_rules_invalid'};
 const edgeBoundary=buy?reference/(1+ENTRY_GAP_BPS/10000):reference*(1+ENTRY_GAP_BPS/10000);
 const cap=target??touch*(1+(buy?1:-1)*maxOffsetBps/10000);
 const raw=buy?Math.min(cap,edgeBoundary):Math.max(cap,edgeBoundary);
 const price=Number(((buy?Math.floor(raw/tick+1e-10):Math.ceil(raw/tick-1e-10))*tick).toPrecision(15));
 const retainedGapBps=(buy?reference/price-1:price/reference-1)*10000;
 if(!(price>0)||(buy?price<touch:price>touch)||retainedGapBps+1e-8<ENTRY_GAP_BPS)return {ok:false,reason:'jump_gap_tick_has_no_valid_price',gapBps};
 return {ok:true,price,gapBps,retainedGapBps,touch,reference,offsetBps:Math.abs(price/touch-1)*10000,maxOffsetBps,referenceVenue:'lbank',binanceBookAgeMs:bb.ageMs,lbankAgeMs:lb.ageMs};
}
