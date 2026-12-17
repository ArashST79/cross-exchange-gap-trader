function fraction(value){const text=String(value);if(!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(text))throw Error('Invalid quantity');
  const [m,e='0']=text.toLowerCase().split('e'),[a,b='']=m.split('.');const scale=b.length-Number(e);
  return scale>=0?[BigInt((a||'0')+b),10n**BigInt(scale)]:[BigInt((a||'0')+b)*10n**BigInt(-scale),1n];}
export function floorQuantity(value,step){const[v,vd]=fraction(value),[s,sd]=fraction(step);if(s<=0n)throw Error('Invalid step');const units=v*sd/(vd*s),n=units*s;
  const decimals=sd.toString().length-1,text=n.toString().padStart(decimals+1,'0');return decimals?text.slice(0,-decimals)+'.'+text.slice(-decimals):text;}
export function ceilQuantity(value,step){const[v,vd]=fraction(value),[s,sd]=fraction(step);if(s<=0n)throw Error('Invalid step');const denominator=vd*s,units=(v*sd+denominator-1n)/denominator,n=units*s;
  const decimals=sd.toString().length-1,text=n.toString().padStart(decimals+1,'0');return decimals?text.slice(0,-decimals)+'.'+text.slice(-decimals):text;}
export function marketRules(symbol){const f=Object.fromEntries(symbol.filters.map(r=>[r.filterType,r]));const lot=Number(f.MARKET_LOT_SIZE?.stepSize)>0?f.MARKET_LOT_SIZE:f.LOT_SIZE;
  if(!lot||!(Number(lot.stepSize)>0)||!(Number(lot.minQty)>0)||!(Number(lot.maxQty)>0))throw Error('Aster market lot filters unavailable');
  return {symbol:symbol.symbol,step:lot.stepSize,minQty:Number(lot.minQty),maxQty:Number(lot.maxQty),minNotional:Number(f.MIN_NOTIONAL?.notional??f.NOTIONAL?.minNotional??0)};}
export function sizeMarket({balance,price,markPrice=price,side='buy',rules,prepared}){
  if(![balance,price,markPrice,prepared.leverage,prepared.maxNotional].every(n=>Number.isFinite(n)&&n>0)||!Number.isFinite(prepared.takerFee)||prepared.takerFee<0)return null;
  const unitCost=Math.max(price,markPrice)/prepared.leverage+price*prepared.takerFee+Math.max(0,side==='buy'?price-markPrice:markPrice-price);
  const notional=Math.min(balance*0.9/unitCost*price,prepared.maxNotional*0.9/Math.max(price,markPrice)*price);
  const quantity=floorQuantity(Math.min(notional/price,rules.maxQty),rules.step),q=Number(quantity);
  if(!(q>=rules.minQty)||q*price<rules.minNotional||q*unitCost>balance*0.9+1e-9)return null;
  return {quantity,notional:q*price,margin:q*unitCost};
}

export function limitRules(symbol){const copy={...symbol,filters:symbol.filters.filter(f=>f.filterType!=='MARKET_LOT_SIZE')};return marketRules(copy);}
export function iocPrice(symbol,side,quote,weight=0.4){
 const filter=symbol.filters.find(f=>f.filterType==='PRICE_FILTER');if(!(Number(filter?.tickSize)>0))throw Error('Aster price tick unavailable');
 const touch=Number(side==='buy'?quote.aster.ask:quote.aster.bid),reference=Number(side==='buy'?quote.binance.bid:quote.binance.ask);
 if(![touch,reference].every(x=>Number.isFinite(x)&&x>0))throw Error('Invalid IOC reference price');
 const raw=touch+(reference-touch)*weight,price=side==='buy'?floorQuantity(raw,filter.tickSize):ceilQuantity(raw,filter.tickSize);
 if(!(Number(price)>0)||Number(filter.minPrice)>Number(price)||(Number(filter.maxPrice)>0&&Number(price)>Number(filter.maxPrice)))throw Error('IOC price outside venue limits');
 return price;
}
