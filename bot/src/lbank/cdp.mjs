// Persistent-capable CDP transport. No automatic replay of failed commands.
const HOST = process.env.CDP_HOST || '127.0.0.1';
const PORT = process.env.CDP_PORT || '9222';
export async function targets() {
  const r = await fetch(`http://${HOST}:${PORT}/json/list`, {signal: AbortSignal.timeout(5000)});
  if (!r.ok) throw new Error('CDP discovery HTTP '+r.status);
  return r.json();
}
export async function findPage(match='lbank') {
  return (await targets()).find(t=>t.type==='page' && match==='lbank' && isLbankPage(t.url));
}
export function isLbankPage(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      ['www.lbank.com','lbank.com','www.lbank.info','lbank.info'].includes(url.hostname);
  } catch { return false; }
}
export class CDP {
  constructor(url) { this.wsUrl=url;this.id=0;this.pending=new Map();this.handlers=new Map(); }
  async connect() {
    this.ws=new WebSocket(this.wsUrl);
    this.ws.onmessage=ev=>{
      let msg;try {msg=JSON.parse(ev.data);} catch {return;}
      const p=this.pending.get(msg.id);
      if(p) {this.pending.delete(msg.id);clearTimeout(p.timer);msg.error?p.reject(new Error('CDP command error '+msg.error.code)):p.resolve(msg.result);}
      else for(const h of this.handlers.get(msg.method)||[]) {try {h(msg.params);} catch { /* diagnostics cannot interrupt execution */ }}
    };
    this.ws.onclose=()=>this.fail(new Error('CDP disconnected; command outcome may be unknown. Do not retry an order.'));
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.close();reject(new Error('CDP connection timeout'));},5000);
      this.ws.onopen=()=>{clearTimeout(timer);resolve();};
      this.ws.onerror=()=>{clearTimeout(timer);this.fail(new Error('CDP transport error; outcome may be unknown'));reject(new Error('CDP connection error'));};
    });
    return this;
  }
  get connected() {return this.ws?.readyState===1;}
  fail(error) {for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(error);}this.pending.clear();}
  send(method,params={}) {
    if(!this.connected)return Promise.reject(new Error('CDP is not connected'));
    const id=++this.id;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('CDP timeout; outcome may be unknown. Do not retry an order.'));},35000);
      this.pending.set(id,{resolve,reject,timer});
      try {this.ws.send(JSON.stringify({id,method,params}));}catch(error){clearTimeout(timer);this.pending.delete(id);reject(error);}
    });
  }
  on(method,fn) {if(!this.handlers.has(method))this.handlers.set(method,new Set());this.handlers.get(method).add(fn);return ()=>this.handlers.get(method)?.delete(fn);}
  async eval(expression,awaitPromise=true) {
    const r=await this.send('Runtime.evaluate',{expression,awaitPromise,returnByValue:true,userGesture:true,timeout:30000});
    // Do not leak evaluated auth expressions in exceptions.
    if(r.exceptionDetails)throw new Error('Page evaluation failed; verify order state before any retry');
    return r.result?.value;
  }
  close(){this.fail(new Error('CDP session closed'));try{this.ws?.close();}catch{}}
}
