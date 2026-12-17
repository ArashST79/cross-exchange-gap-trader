import test from 'node:test';import assert from 'node:assert/strict';
import {Wallet,verifyTypedData} from 'ethers';
import {AsterClient,AsterError,signingDomain,signingTypes} from './client.mjs';
import {validateAgent} from './agent.mjs';
import {floorQuantity,ceilQuantity,marketRules,sizeMarket,iocPrice,limitRules} from './sizing.mjs';
const key='0x'+'11'.repeat(32),wallet=new Wallet(key),user=new Wallet('0x'+'22'.repeat(32)).address;
const config=validateAgent({user,privateKey:key});
test('Aster V3 signs the exact submitted query and allocates distinct microsecond nonces',async()=>{
 const calls=[];const c=new AsterClient({agent:()=>config,now:()=>1700000000000,fetcher:async(url,options)=>{calls.push({url,options});return Response.json({orderId:1})}});
 await Promise.all([c.private('POST','/fapi/v3/order',{symbol:'BTCUSDT',side:'BUY',quantity:'0.001',type:'MARKET'}),c.private('POST','/fapi/v3/order',{symbol:'ETHUSDT',side:'SELL',quantity:'0.01',type:'MARKET'})]);
 const nonces=[];for(const call of calls){const q=new URLSearchParams(call.options.body),sig=q.get('signature');q.delete('signature');
  assert.equal(verifyTypedData(signingDomain,signingTypes,{msg:q.toString()},sig),wallet.address);assert.equal(q.get('user'),user);assert.equal(q.get('signer'),wallet.address);
  assert.ok(!call.options.body.includes(key));nonces.push(q.get('nonce'));assert.ok(BigInt(q.get('nonce'))>=1700000000000000n);}
 assert.equal(new Set(nonces).size,2);
});
test('POST timeout and server error preserve an unknown outcome and never replay an order',async()=>{
 for(const server of [false,true]){let count=0;const c=new AsterClient({agent:()=>config,fetcher:async()=>{count++;if(!server)throw Error('timeout');return Response.json({msg:'unavailable'},{status:503})}});
 await assert.rejects(c.create({symbol:'BTCUSDT'}),e=>e instanceof AsterError&&e.unknown);assert.equal(count,1);}
});
test('registered Agent-only authentication omits an unavailable main address',async()=>{
 const only=validateAgent({signer:wallet.address,privateKey:key});let sent;
 const c=new AsterClient({agent:()=>only,fetcher:async(url)=>{sent=new URL(url);return Response.json({})}});
 await c.private('GET','/fapi/v3/account');assert.equal(sent.searchParams.has('user'),false);assert.equal(sent.searchParams.get('signer'),wallet.address);
 const q=new URLSearchParams(sent.searchParams),signature=q.get('signature');q.delete('signature');
 assert.equal(verifyTypedData(signingDomain,signingTypes,{msg:q.toString()},signature),wallet.address);
});
test('account status uses available USDT and actual positions, not wallet balance or order status',async()=>{
 const c=new AsterClient();c.private=async(_,path)=>path.endsWith('/account')?{canTrade:true,assets:[{asset:'USDT',availableBalance:'12',walletBalance:'1000'}],positions:[{symbol:'BTCUSDT',positionAmt:'0.002'},{symbol:'ETHUSDT',positionAmt:'0'}]}:path.endsWith('/openOrders')?[]:{dualSidePosition:false};
 const a=await c.account();assert.equal(a.availableMargin,12);assert.equal(a.walletBalance,1000);assert.equal(a.positions.length,1);assert.equal(a.openOrders.length,0);
 c.private=async()=>({});await assert.rejects(c.account({fresh:true}),/Incomplete/);
});
test('contract preparation waits for the venue-capped leverage acknowledgement',async()=>{
 const c=new AsterClient(),calls=[];c.private=async(method,path,params)=>{calls.push({method,path,params});if(path.endsWith('/leverageBrackets'))return[{symbol:'BTCUSDT',brackets:[{initialLeverage:25}]}];if(path.endsWith('/commissionRate'))return{takerCommissionRate:'0.0004'};return{leverage:25,maxNotionalValue:'100000'}};
 const result=await c.prepare('BTCUSDT',50);assert.equal(result.leverage,25);assert.equal(calls.at(-1).params.leverage,25);assert.equal(result.takerFee,0.0004);
});
test('configuration rejects the main wallet key and never includes secrets in validation errors',()=>{
 assert.throws(()=>validateAgent({user:wallet.address,privateKey:key}),/dedicated/);
 try{validateAgent({user,privateKey:'SECRET_INVALID_VALUE'})}catch(e){assert.ok(!e.message.includes('SECRET_INVALID_VALUE'))}
 assert.throws(()=>validateAgent({user,privateKey:key,signer:user}),/does not match/);
});
test('market sizing floors decimal steps and includes taker fees and venue caps',()=>{
 assert.equal(floorQuantity(0.3,'0.1'),'0.3');assert.equal(floorQuantity('0.00129','0.0001'),'0.0012');
 assert.equal(ceilQuantity(0.3,'0.1'),'0.3');assert.equal(ceilQuantity('0.00121','0.0001'),'0.0013');
 const rules={step:'0.001',minQty:0.001,maxQty:1000,minNotional:5},prepared={leverage:10,maxNotional:10000,takerFee:0.001};
 const r=sizeMarket({balance:100,price:100,rules,prepared});assert.ok(Number(r.quantity)*100*(1/10+0.001)<=90);
 assert.equal(sizeMarket({balance:0.01,price:100,rules,prepared}),null);
 const filters=marketRules({symbol:'BTCUSDT',filters:[{filterType:'MARKET_LOT_SIZE',stepSize:'0',minQty:'0',maxQty:'0'},{filterType:'LOT_SIZE',stepSize:'0.001',minQty:'0.001',maxQty:'100'},{filterType:'MIN_NOTIONAL',notional:'5'}]});assert.equal(filters.step,'0.001');
});

test('account polling coalesces and caches without making old observations fresh; mode is cached',async()=>{
 let now=10000;const calls=[];const c=new AsterClient({now:()=>now});c.private=async(_,path)=>{calls.push(path);return path.endsWith('/account')?{canTrade:true,assets:[{asset:'USDT',availableBalance:'12',walletBalance:'12'}],positions:[]}:path.endsWith('/openOrders')?[]:{dualSidePosition:false};};
 const [a,b]=await Promise.all([c.account(),c.account()]);assert.equal(calls.length,3);assert.equal(a,b);now+=1000;assert.equal((await c.account()).observedAt,10000);assert.equal(calls.length,3);await c.account({fresh:true});assert.equal(calls.length,5);assert.equal(c.accountCache.observedAt,11000);
});
test('IOC price uses conservative tick rounding and limit quantity filters',()=>{
 const symbol={symbol:'BTCUSDT',filters:[{filterType:'PRICE_FILTER',tickSize:'0.1',minPrice:'0.1',maxPrice:'10000'},{filterType:'LOT_SIZE',stepSize:'0.01',minQty:'0.01',maxQty:'10'},{filterType:'MARKET_LOT_SIZE',stepSize:'1',minQty:'1',maxQty:'10'}]};
 assert.equal(iocPrice(symbol,'buy',{aster:{ask:100},binance:{bid:101.1}}),'100.4');assert.equal(iocPrice(symbol,'sell',{aster:{bid:100},binance:{ask:98.9}}),'99.6');assert.equal(limitRules(symbol).step,'0.01');
});

test('rate-limit headers pause account polling without replaying the rejected request',async()=>{
 let calls=0;const c=new AsterClient({now:()=>10000,fetcher:async()=>{calls++;return Response.json({code:-1003,msg:'rate limit'},{status:429,headers:{'retry-after':'120','x-mbx-used-weight-1m':'2400'}});}});
 await assert.rejects(c.public('/fapi/v3/time'));assert.equal(c.rate.usedWeight,2400);assert.equal(c.rate.retryAt,130000);await assert.rejects(c.account(),/cooldown/);assert.equal(calls,1);
});

test('margin sizing reserves adverse mark-price loss for both long and short entries',()=>{
 const rules={step:'0.001',minQty:0.001,maxQty:1000,minNotional:5},prepared={leverage:5,maxNotional:10000,takerFee:0.0004};
 for(const [side,price,markPrice]of[['buy',110,100],['sell',90,100]]){const result=sizeMarket({balance:15,price,markPrice,side,rules,prepared});const cost=Number(result.quantity)*(Math.max(price,markPrice)/5+price*.0004+10);assert.ok(cost<=13.5);assert.ok(result.margin<=13.5);}
});

test('a replacement Agent cannot inherit an in-flight previous account balance or mode',async()=>{
 let owner={signer:'old'},release;const gate=new Promise(r=>release=r);const c=new AsterClient({agent:()=>owner});let first=true;
 c.private=async(_,path)=>{const captured=owner.signer;if(path.endsWith('/account')){if(first){first=false;await gate;}return{canTrade:true,assets:[{asset:'USDT',availableBalance:captured==='old'?'12':'99',walletBalance:'100'}],positions:[]};}if(path.endsWith('/openOrders'))return[];return{dualSidePosition:captured==='new'};};
 const old=c.account();owner={signer:'new'};const next=c.account();release();assert.equal((await old).accountUid,'old');const a=await next;assert.equal(a.accountUid,'new');assert.equal(a.availableMargin,99);assert.equal(a.hedge,true);
});
