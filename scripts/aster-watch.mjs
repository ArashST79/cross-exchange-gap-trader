import fs from'node:fs';import{setTimeout as sleep}from'node:timers/promises';
const until=Date.parse(process.argv.find(a=>a.startsWith('--until='))?.slice(8)??new Date(Date.now()+3600000).toISOString());
fs.mkdirSync('runtime',{recursive:true});const path='runtime/aster-hour-watch.jsonl';let previous='',samples=0;
while(Date.now()<until){
 try{const [a,r]=await Promise.all(['/api/status','/api/aster-runner'].map(p=>fetch('http://127.0.0.1:8798'+p,{signal:AbortSignal.timeout(3000)}).then(r=>r.json())));
 const row={at:Date.now(),status:r.status?.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g,'[IP]'),live:a.live,healthy:r.accountHealthy,positions:a.positions,balance:a.availableMargin,
  candidates:a.paper?.candidates,observed:a.paper?.observed,asterBooks:a.paper?.asterBookPairs,binanceBooks:a.paper?.binanceBookPairs,pairs:a.paper?.pairs,
  reason:a.reason?.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g,'[IP]'),rate:r.rate,error:a.error};
 fs.appendFileSync(path,JSON.stringify(row)+'\n');samples++;
 const key=JSON.stringify([row.live,row.status,row.positions]);if(key!==previous||samples%12===0){console.log(JSON.stringify(row));previous=key;}
 }catch{fs.appendFileSync(path,JSON.stringify({at:Date.now(),dashboardUnavailable:true})+'\n');}
 await sleep(Math.min(5000,Math.max(0,until-Date.now())));
}
console.log(JSON.stringify({watchComplete:true,at:new Date().toISOString(),samples,path}));
