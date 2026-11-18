// First read starts immediately; later reads are serial and rate-spaced.
// A read error remains UNKNOWN and is never interpreted as flat or a fill.
export async function observeUntil({read,accept,timeoutMs=15000,minIntervalMs=250,now=()=>performance.now(),sleep=ms=>new Promise(r=>setTimeout(r,ms))}) {
 if(!Number.isFinite(timeoutMs)||timeoutMs<=0||!Number.isFinite(minIntervalMs)||minIntervalMs<100)throw new Error('Invalid observation timing');
 const start=now();let attempts=0,last=null;
 while(now()-start<timeoutMs){
  const begun=now();last=await read();attempts++;
  if(accept(last))return {observed:true,value:last,attempts,observationMs:now()-start};
  const left=timeoutMs-(now()-start);if(left<=0)break;
  await sleep(Math.min(left,Math.max(0,minIntervalMs-(now()-begun))));
 }
 return {observed:false,value:last,attempts,observationMs:now()-start};
}
