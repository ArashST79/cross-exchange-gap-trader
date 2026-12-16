// Installed in C:/gapbot/runtime. Passive network observer, no order requests.
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';

const actions=new Map([
 ['/cfd/cff/v1/SendOrderInsert','Order'],
 ['/cfd/action/v1.0/SendOrderAction','Cancel'],
 ['/cfd/position/v1/setMultiLeverage','Leverage']
]);
export function metadata({request,wallTime}){
 if(request.method!=='POST')return;
 const url=new URL(request.url), action=actions.get(url.pathname);
 if(!action||url.origin!=='https://uuapi.rerrkvifj.com')return;
 let data={};try{data=JSON.parse(request.postData)}catch{}
 const name=data?.InstrumentID??data?.instrumentID;
 return {time:Math.round(wallTime*1000),action,symbol:typeof name==='string'&&/^[\p{L}\p{N}_-]{1,40}$/u.test(name)?name.toUpperCase():null};
}
export function message(body){
 for(const o of [body,body?.error,body?.data,body?.data?.error]){
  for(const k of ['message','msg','errorMessage','errorMsg','error_description','ErrorMsg','Message','detail','reason','error']){
   const text=o?.[k];
   if(typeof text!=='string'||!text.trim())continue;
   if(/[{}<>]|bearer|token|signature|authorization|cookie|password|secret|api.?key|\buid\b|session.?id|https?:\/\//i.test(text))return '[Sensitive message withheld]';
   return text.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\S+@\S+|\b(?:\d{1,3}\.){3}\d{1,3}\b|[a-z0-9_+=/-]{24,}|\d{6,}/gi,'[redacted]').trim().slice(0,350);
  }
 }
 return null;
}
export function listen(c,save){
 const pending=new Map();
 c.on('Network.requestWillBeSent',p=>{
  pending.delete(p.requestId);
  const m=metadata(p);if(!m)return;
  if(pending.size>=128)pending.delete(pending.keys().next().value);
  pending.set(p.requestId,m);
 });
 c.on('Network.responseReceived',p=>{
  const m=pending.get(p.requestId);if(m)m.http=p.response.status;
 });
 c.on('Network.loadingFailed',p=>pending.delete(p.requestId));
 c.on('Network.loadingFinished',async p=>{
  const meta=pending.get(p.requestId);if(!meta)return;
  pending.delete(p.requestId);
  let code=null,text=null,read=false;
  try{
   const r=await c.send('Network.getResponseBody',{requestId:p.requestId});
   const json=JSON.parse(r.base64Encoded?Buffer.from(r.body,'base64').toString():r.body);
   if(/^-?\d{1,9}$/.test(String(json?.code)))code=Number(json.code);
   text=message(json);read=true;
  }catch{}
  try{save({...meta,code,text,read})}catch{c.close()}
 });
}
async function main(){
 const dir='journals/lbank-cycle/',file=dir+'action-messages.jsonl';
 const {CDP,findPage}=await import('../src/lbank/cdp.mjs');
 for(;;){
  let c;
  try{
   const pid=JSON.parse(fs.readFileSync(dir+'live-multi.lock')).pid;
   if(!(pid>0))throw Error();
   try{process.kill(pid,0)}catch(e){if(e.code!=='EPERM')throw e}
   const page=await findPage();
   if(!page||!new URL(page.url).pathname.includes('/futures/'))throw Error();
   c=await new CDP(page.webSocketDebuggerUrl).connect();
   listen(c,row=>{
    if(fs.existsSync(file)&&fs.statSync(file).size>4000000)fs.renameSync(file,file+'.old');
    fs.appendFileSync(file,JSON.stringify(row)+'\n');
   });
   await c.send('Network.enable',{maxTotalBufferSize:4000000,maxResourceBufferSize:256000,maxPostDataSize:4096});
   while(c.connected&&JSON.parse(fs.readFileSync(dir+'live-multi.lock')).pid===pid){
    try{process.kill(pid,0)}catch(e){if(e.code!=='EPERM')throw e}
    fs.writeFileSync(dir+'action-monitor.json',JSON.stringify({pid,at:Date.now()}));
    await sleep(10000);
   }
  }catch(e){try{fs.writeFileSync(dir+'action-monitor.json',JSON.stringify({at:Date.now(),error:e.code||e.name}))}catch{}}finally{c?.close()}
  await sleep(5000);
 }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
