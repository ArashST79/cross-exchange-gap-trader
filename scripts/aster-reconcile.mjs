import {AgentStore} from '../src/aster/agent.mjs';import{AsterClient}from'../src/aster/client.mjs';import{readJournal,DurableJournal}from'../src/live/journal.mjs';import{acquireLock}from'../src/live/lock.mjs';import{join}from'node:path';
const store=await new AgentStore('runtime/aster-agent.local.json').load(),client=new AsterClient({agent:()=>store.value});
const directory=join('journals/aster',store.value.signer.toLowerCase()),lock=await acquireLock(join(directory,'live.lock'));
try{
 const history=await readJournal(join(directory,'live-orders.jsonl'));if(history.truncatedTail)throw Error('Damaged journal');
 const index=history.events.findLastIndex(r=>['entry_intent','trade_terminal'].includes(r.event));const entry=history.events[index];
 if(entry?.event!=='entry_intent')throw Error('No unresolved entry');
 const close=history.events.slice(index).findLast(r=>r.event==='close_intent');
 const fill=await client.order(entry.symbol,entry.newClientOrderId);let exit=null;
 if(!['FILLED','CANCELED','EXPIRED','REJECTED'].includes(fill.status))throw Error('Entry is not terminal');
 if(Number(fill.executedQty)>0){if(!close)throw Error('Filled entry has no recorded close');exit=await client.order(entry.symbol,close.clientOrderId);
 if(exit.status!=='FILLED'||Number(exit.executedQty)!==Number(fill.executedQty)||exit.side===fill.side||exit.symbol!==fill.symbol||exit.positionSide!==fill.positionSide)throw Error('Close does not prove matching exposure closed');}
 const account=await client.account({fresh:true});if(account.positions.length||account.openOrders.length)throw Error('Account not flat');
 console.log(JSON.stringify({symbol:entry.symbol,entryStatus:fill.status,quantity:fill.executedQty,exitStatus:exit?.status,flat:true,balance:account.availableMargin}));
 if(process.argv.includes('--record')){const journal=await new DurableJournal(join(directory,'live-orders.jsonl')).open();try{await journal.append({event:'trade_terminal',orderId:String(fill.orderId),reason:Number(fill.executedQty)>0?'timed_market_close':'entry_unfilled',exitPrice:exit?Number(exit.avgPrice):null,recovered:true,verifiedEntryClientOrderId:entry.newClientOrderId,verifiedExitClientOrderId:close?.clientOrderId});}finally{await journal.close();}}
}finally{await lock.release();}
