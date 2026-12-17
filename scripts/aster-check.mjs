import { AgentStore } from '../src/aster/agent.mjs';
import { AsterClient } from '../src/aster/client.mjs';
const store=await new AgentStore(new URL('../runtime/aster-agent.local.json',import.meta.url)).load();
const client=new AsterClient({agent:()=>store.value});
try{const markets=await client.public('/fapi/v3/exchangeInfo');const report={publicApi:true,markets:markets.symbols.length,agent:store.publicStatus()};
if(store.value){const a=await client.account();Object.assign(report,{privateApi:true,availableUSDT:a.availableMargin,positions:a.positions.length,openOrders:a.openOrders.length,canTrade:a.canTrade})}
console.log(JSON.stringify(report));}catch(error){console.log(JSON.stringify({error:error.message}));process.exitCode=1;}
