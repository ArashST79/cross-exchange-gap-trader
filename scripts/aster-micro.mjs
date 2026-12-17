import{AgentStore}from'../src/aster/agent.mjs';import{AsterClient,AsterError}from'../src/aster/client.mjs';
import{AsterRunner}from'../src/aster/runner.mjs';import{marketRules,ceilQuantity}from'../src/aster/sizing.mjs';
import{DurableJournal,readJournal}from'../src/live/journal.mjs';import{acquireLock}from'../src/live/lock.mjs';
import{mkdir,writeFile}from'node:fs/promises';import{join}from'node:path';import{fileURLToPath}from'node:url';import{randomUUID}from'node:crypto';
const root=fileURLToPath(new URL('../',import.meta.url));
export async function microAster({execute=false}={}){
 const store=await new AgentStore(join(root,'runtime/aster-agent.local.json')).load();if(!store.value)throw Error('Configure the Agent first');
 const client=new AsterClient({agent:()=>store.value}),directory=join(root,'journals/aster',store.value.signer.toLowerCase());
 await mkdir(directory,{recursive:true});const lock=await acquireLock(join(directory,'live.lock'));let journal,intent=false,accepted=false,completed=false,report;
 try{
  const history=await readJournal(join(directory,'live-orders.jsonl'));
  if(history.truncatedTail||history.events.findLast(r=>['entry_intent','trade_terminal'].includes(r.event))?.event==='entry_intent')throw Error('Resolve the prior order before another micro test');
  const before=await client.account({fresh:true});if(!before.canTrade||before.positions.length||before.openOrders.length)throw Error('Micro test requires a verified flat trading account');
  const meta=await client.public('/fapi/v3/exchangeInfo');let plan;
  for(const symbol of ['ETHUSDT','BNBUSDT','ASTERUSDT']){
   const row=meta.symbols.find(r=>r.symbol===symbol&&r.status==='TRADING');if(!row)continue;
   const rules=marketRules(row),book=await client.public('/fapi/v3/ticker/bookTicker',{symbol});const ask=Number(book.askPrice);
   if(!(ask>0))continue;const quantity=ceilQuantity(Math.max(rules.minNotional*1.05,5.25,rules.minQty*ask)/ask,rules.step),notional=Number(quantity)*ask;
   if(notional<=10&&Number(quantity)<=rules.maxQty){plan={symbol,rules,quantity,notional,ask};break;}
  }
  if(!plan)throw Error('No test order fits the 10 USDT notional cap');
  if(!execute)return{dryRun:true,symbol:plan.symbol,quantity:plan.quantity,estimatedNotional:plan.notional};
  const prepared=await client.prepare(plan.symbol,20);
  if(plan.notional*(1/prepared.leverage+prepared.takerFee)>before.availableMargin*0.1)throw Error('Micro test would use more than ten percent of available margin');
  journal=await new DurableJournal(join(directory,'live-orders.jsonl')).open();
  const id='micro-'+randomUUID().replaceAll('-','').slice(0,28),positionSide=before.hedge?'LONG':'BOTH';
  await journal.append({event:'entry_intent',source:'micro',symbol:plan.symbol,side:'buy',price:plan.ask,quantity:Number(plan.quantity),timeInForce:'market',
   leverage:prepared.leverage,newClientOrderId:id,estimatedMargin:plan.notional/prepared.leverage});intent=true;
  const executor=new AsterRunner({client});const sentAt=Date.now();
  const response=await executor.send({symbol:plan.symbol,side:'BUY',positionSide,type:'MARKET',quantity:plan.quantity,newClientOrderId:id});
  accepted=true;
  const ackMs=Date.now()-sentAt;await journal.append({event:'entry_ack',orderId:String(response.orderId??''),latencyMs:ackMs,dispatchAt:sentAt});
  const fill=await executor.settled(plan.symbol,id,response),quantity=Number(fill.executedQty);
  await journal.append({event:'entry_terminal',orderId:String(fill.orderId??''),filled:quantity,fillPrice:Number(fill.avgPrice)>0?Number(fill.avgPrice):null,state:fill.status});
  if(!(quantity>0)){const a=await client.account({fresh:true});if(a.positions.length||a.openOrders.length)throw Error('Unfilled micro did not verify flat');await journal.append({event:'trade_terminal',reason:'entry_unfilled'});completed=true;throw Error('Micro entry did not fill');}
  const closeId='micro-'+randomUUID().replaceAll('-','').slice(0,28);
  await journal.append({event:'close_intent',symbol:plan.symbol,quantity,reason:'micro_test_close',newClientOrderId:closeId});
  const closeResponse=await executor.send({symbol:plan.symbol,side:'SELL',positionSide,type:'MARKET',quantity:String(fill.executedQty),...(!before.hedge?{reduceOnly:true}:{}),newClientOrderId:closeId});
  const close=await executor.settled(plan.symbol,closeId,closeResponse);const after=await client.account({fresh:true});
  if(Number(close.executedQty)!==quantity||after.positions.length||after.openOrders.length)throw Error('Micro close has not verified flat');
  await journal.append({event:'trade_terminal',orderId:String(fill.orderId??''),reason:'micro_test_close',exitPrice:Number(close.avgPrice)});completed=true;
  report={success:true,symbol:plan.symbol,quantity,leverage:prepared.leverage,entryPrice:Number(fill.avgPrice),closePrice:Number(close.avgPrice),
   entryAckMs:ackMs,entryStatus:fill.status,closeStatus:close.status,flat:true,openOrders:after.openOrders.length,balanceBefore:before.availableMargin,balanceAfter:after.availableMargin};
  await writeFile(join(root,'runtime/aster-micro-verification.json'),JSON.stringify({at:new Date().toISOString(),...report},null,2));return report;
 }catch(error){
  if(intent&&!completed&&!accepted&&error instanceof AsterError&&!error.unknown&&typeof error.code==='number'){
   await journal.append({event:'trade_terminal',reason:'venue_rejected_'+error.code});completed=true;
  }
  if(intent&&!completed&&journal)await journal.append({event:'runner_halted',reason:'Micro test incomplete; inspect the exchange account'}).catch(()=>{});throw error;
 }
 finally{await journal?.close();await lock.release();}
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
 try{console.log(JSON.stringify(await microAster({execute:process.argv.includes('--execute')})))}catch(error){console.error('Aster micro:',error.message);process.exitCode=1;}
}
