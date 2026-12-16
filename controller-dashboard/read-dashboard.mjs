async function guest(){
 const fs=await import('node:fs'),os=await import('node:os');
 const dir='journals/lbank-cycle/';
 const file=fs.readdirSync(dir).filter(x=>/^live-multi-orders-.*jsonl$/.test(x)).sort().at(-1);
 if(!file) throw Error('missing journal');
 const rows=fs.readFileSync(dir+file,'utf8').split('\n').flatMap(s=>{try{return [JSON.parse(s)]}catch{return []}});
 const by=e=>rows.filter(x=>x.event===e),last=e=>by(e).at(-1);
 const time=x=>Math.round(x?.at?.wallMs??x?.at??0);
 const setup=last('kharaki_setup'),profit=last('profit_target_armed'),hb=last('heartbeat');
 const balances=by('margin_balance_refreshed').filter(x=>Number.isFinite(x.balance));
 const margin=balances.at(-1),failure=last('margin_refresh_unavailable');
 const issue=failure&&(!margin||failure.seq>margin.seq)?failure.issue||'unavailable':null;
 const curve=balances.filter((x,i)=>!i||x.balance!==balances[i-1].balance).map(x=>[time(x),x.balance]);
 const index=e=>new Map(by(e).map(x=>[x.clientOrderId,x]));
 const ret=index('order_send_returned'),ack=index('order_ack'),unfilled=index('order_unfilled_confirmed'),rec=index('order_reconciled');
 let messages=[],monitor=false;
 try{
  const state=JSON.parse(fs.readFileSync(dir+'action-monitor.json'));
  monitor=state.pid>0&&state.pid===JSON.parse(fs.readFileSync(dir+'live-multi.lock')).pid&&Date.now()-state.at<35000;
 }catch{}
 try{
  messages=fs.readFileSync(dir+'action-messages.jsonl','utf8').split('\n').flatMap(s=>{
   try{const {time:t,action,symbol,code,http,text,read}=JSON.parse(s);
    return t>=time(rows[0])?[{time:t,action,symbol,code,http,text,read}]:[]
   }catch{return []}
  })
 }catch{}
 const sends=index('order_send_attempt');
 const orders=by('order_intent').map(x=>{
   const id=x.clientOrderId,r=ret.get(id),a=ack.get(id),f=rec.get(id);
   const rejected=r?.code!=null&&Number(r.code)!==200;
   const status=rejected?'Rejected':unfilled.has(id)?'Unfilled':f?.fillCount>0||f?.terminalReason==='filled'?'Filled':a?.status==='accepted'?'Accepted':a?'Unknown':'Pending';
   const begin=time(sends.get(id))||time(x),end=time(r);
   const hits=messages.filter(m=>m.action==='Order'&&m.symbol===x.symbol&&m.code!=null&&r?.code!=null&&
    m.code===Number(r.code)&&m.time>=begin-5&&m.time<=end+5);
   const match=hits.length===1?hits[0]:null;
   return {seq:x.seq,venueCode:r?.code??null,duration:r?.durationMs,kind:x.orderKind,tif:x.timeInForce,quantity:x.quantity,price:x.price,
     message:r?.venueMessage||match?.text||null,seen:match?.read===true,http:r?.httpStatus,time:time(x),symbol:x.symbol,phase:x.phase,side:x.side,status,code:rejected?Number(r.code):null,accepted:a?.status==='accepted',ms:Math.round(a?.timing?.signalToAckMs)||null}
 });
 const entries=orders.filter(x=>x.phase==='open'),lat=entries.filter(x=>x.accepted&&x.ms).map(x=>x.ms).sort((a,b)=>a-b);
 let alive=false;
 try{const pid=JSON.parse(fs.readFileSync(dir+'live-multi.lock','utf8')).pid;if(pid>0){process.kill(pid,0);alive=true}}catch{}
 const sample=()=>os.cpus().reduce((a,c)=>[a[0]+c.times.idle,a[1]+Object.values(c.times).reduce((x,y)=>x+y)], [0,0]);
 let p=sample();await new Promise(r=>setTimeout(r,1000));let q=sample();
 console.log(JSON.stringify({monitor,messages:messages.slice(-50),file,at:Date.now(),alive,hb:time(hb),mode:setup?'Kharaki':'Other',leverage:setup?.leverage,share:setup?.marginShare,
 start:profit?.startingBalance,goal:profit?profit.startingBalance+profit.profitTargetUsdt:null,
 source:margin?.source,discrepancy:margin?.discrepancy,panel:margin?.panel,issue,balance:margin?.balance,read:time(balances.at(-1)),curve:curve.slice(-180),closed:by('close_verified_flat').length,
 cpu:Math.round(100*(1-(q[0]-p[0])/(q[1]-p[1]))),cores:os.cpus().length,free:os.freemem()/2**30,
 count:entries.length,accepted:entries.filter(x=>x.accepted).length,rejected:entries.filter(x=>x.status==='Rejected').length,
 latency:lat.length?Math.round((lat[Math.floor((lat.length-1)/2)]+lat[Math.floor(lat.length/2)])/2):null,orders:orders.slice(-40)}).replace(/[^\x00-\x7f]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')))
}
await guest();
