import {mkdir,writeFile} from 'node:fs/promises';
export class PriceWindows {
 constructor(dir='price-windows'){this.dir=dir;this.rings=new Map();this.active=new Map();this.lastBook=new Map();}
 push(row){
  if(row.venue==='lbank'){const key=JSON.stringify([row.bid,row.ask,row.bids,row.asks]);if(this.lastBook.get(row.symbol)===key)return;this.lastBook.set(row.symbol,key);}
  let ring=this.rings.get(row.symbol)??[];ring=ring.filter(x=>x.receiptMs>=row.receiptMs-2500);ring.push(row);this.rings.set(row.symbol,ring);
  for(const c of this.active.values())if(c.symbol===row.symbol&&row.receiptMs>=c.start&&row.receiptMs<=c.end)c.rows.push(row);
 }
 event(row){
  const rootId=row.signal?.id??row.signalId;const id=row.event==='entry_retry_ready'?rootId+'-try-'+row.attemptNumber:rootId;const at=row.signal?.at?.wallMs??row.at?.wallMs??row.at;
  if((row.event==='signal'||row.event==='random_entry_planned'||row.event==='entry_retry_ready')&&id&&!this.active.has(id)){
   const symbol=row.signal?.symbol??row.symbol;const c={signalId:id,originalSignalId:rootId,symbol,anchor:at,start:at-1000,end:at+1500,basis:'local receipt time; exchange timestamps shown separately',rows:(this.rings.get(symbol)??[]).filter(x=>x.receiptMs>=at-1000&&x.receiptMs<=at+1500),events:[]};
   this.active.set(id,c);setTimeout(()=>{this.active.delete(id);c.rows.sort((a,b)=>a.receiptMs-b.receiptMs);mkdir(this.dir,{recursive:true}).then(()=>writeFile(this.dir+'/'+id+'.json',JSON.stringify(c))).catch(e=>console.error('price window save failed',e.message));},1650);
  }
  for(const c of this.active.values())if(c.originalSignalId===rootId&&at>=c.start&&at<=c.end)c.events.push({receiptMs:at,event:row.event,phase:row.phase,price:row.price,quantity:row.quantity});
 }
}
