async function fallback(){
 const fs=await import('node:fs'),os=await import('node:os');
 const dir='journals/lbank-cycle/';
 const file=fs.readdirSync(dir).filter(x=>/^live-multi-orders-.*jsonl$/.test(x)).sort().at(-1);
 if(!file) throw Error('missing journal');
 const rows=fs.readFileSync(dir+file,'utf8').split('\n').flatMap(s=>{try{return [JSON.parse(s)]}catch{return []}});
 const by=e=>rows.filter(x=>x.event===e),last=e=>by(e).at(-1);
 const time=x=>Math.round(x?.at?.wallMs??x?.at??0);
 const setup=last('kharaki_setup'),profit=last('profit_target_armed'),hb=last('heartbeat');
 const balances=by('margin_balance_refreshed').filter(x=>Number.isFinite(x.balance));
 const curve=balances.filter((x,i)=>!i||x.balance!==balances[i-1].balance).map(x=>[time(x),x.balance]);
 const index=e=>new Map(by(e).map(x=>[x.clientOrderId,x]));
 const ret=index('order_send_returned'),ack=index('order_ack'),unfilled=index('order_unfilled_confirmed'),rec=index('order_reconciled');
 const orders=by('order_intent').map(x=>{
   const id=x.clientOrderId,r=ret.get(id),a=ack.get(id),f=rec.get(id);
   const rejected=r?.code!=null&&Number(r.code)!==200;
   const status=rejected?'Rejected':unfilled.has(id)?'Unfilled':f?.fillCount>0||f?.terminalReason==='filled'?'Filled':a?.status==='accepted'?'Accepted':a?'Unknown':'Pending';
   return {time:time(x),symbol:x.symbol,phase:x.phase,side:x.side,status,code:rejected?Number(r.code):null,accepted:a?.status==='accepted',ms:Math.round(a?.timing?.signalToAckMs)||null}
 });
 const entries=orders.filter(x=>x.phase==='open'),lat=entries.filter(x=>x.accepted&&x.ms).map(x=>x.ms).sort((a,b)=>a-b);
 let alive=false;
 try{const pid=JSON.parse(fs.readFileSync(dir+'live-multi.lock','utf8')).pid;if(pid>0){process.kill(pid,0);alive=true}}catch{}
 const sample=()=>os.cpus().reduce((a,c)=>[a[0]+c.times.idle,a[1]+Object.values(c.times).reduce((x,y)=>x+y)], [0,0]);
 let p=sample();await new Promise(r=>setTimeout(r,1000));let q=sample();
 console.log(JSON.stringify({file,at:Date.now(),alive,hb:time(hb),mode:setup?'Kharaki':'Other',leverage:setup?.leverage,share:setup?.marginShare,
 start:profit?.startingBalance,goal:profit?profit.startingBalance+profit.profitTargetUsdt:null,
 balance:balances.at(-1)?.balance,read:time(balances.at(-1)),curve:curve.slice(-180),closed:by('close_verified_flat').length,
 cpu:Math.round(100*(1-(q[0]-p[0])/(q[1]-p[1]))),cores:os.cpus().length,free:os.freemem()/2**30,
 count:entries.length,accepted:entries.filter(x=>x.accepted).length,rejected:entries.filter(x=>x.status==='Rejected').length,
 latency:lat.length?Math.round((lat[Math.floor((lat.length-1)/2)]+lat[Math.floor(lat.length/2)])/2):null,orders:orders.slice(-40)}))
}
// Read the signed-in futures panel without making exchange requests or writing
// position margin into the runner's flat-balance series.
async function positionPanel(){
 const fs=await import('node:fs'),{createHash}=await import('node:crypto');
 const dir='journals/lbank-cycle/';
 const plan=JSON.parse(fs.readFileSync(dir+'fee-recovery.json'));
 const {readClassicPage}=await import('./src/live/classic-margin.mjs');
 const lib=await import('./src/lbank/lbank-lib.mjs');
 lib.selectClassicFutures();
 try{
  const view=await lib.withPage(c=>c.eval('('+((read)=>{
   const account=read(),text=document.body.innerText;
   const positions=text.match(/Positions\s*\((\d+)\)/);
   const equity=text.match(/Margin Balance\s+([\d,.]+)\s*USDT/);
   if(!account||account.ambiguous||!positions||!text.includes('System connection stable'))return null;
   return {...account,count:Number(positions[1]),equity:equity?Number(equity[1].replaceAll(',','')):null};
  }).toString()+')('+readClassicPage.toString()+')'));
  if(!view||!view.count||createHash('sha256').update(view.uid).digest('hex')!==plan.account)return;
  if(!Number.isFinite(view.panel)||view.panel<0||
     (view.primary!=null&&Math.abs(view.primary-view.panel)>0.00011))return;
  console.log(JSON.stringify({at:Date.now(),count:view.count,available:view.panel,equity:view.equity}));
 } finally {await lib.closePage()}
}
const panelScript="Set-Location C:/gapbot; @'\nprocess.env.CDP_PORT='18800';await ("+positionPanel.toString()+")().catch(()=>{});\n'@ | .\\node\\node.exe --input-type=module";
// A disconnected page can retain old numbers. Use only signed read queries,
// with the same account binding as the runner. Never modify its journal.
async function apiPosition(){
 const {readFileSync}=await import('node:fs'),{createHash}=await import('node:crypto');
 const plan=JSON.parse(readFileSync('journals/lbank-cycle/fee-recovery.json'));
 const lib=await import('./src/lbank/lbank-lib.mjs');
 const {readClassicPage,marginQuery,chooseMargin}=await import('./src/live/classic-margin.mjs');
 const {createLbankTransport}=await import('./src/live/lbank-transport.mjs');
 lib.selectClassicFutures();
 const read=()=>lib.withPage(c=>c.eval('('+readClassicPage.toString()+')()'));
 let t;
 try{
  const {uid}=await read();
  if(!uid||createHash('sha256').update(uid).digest('hex')!==plan.account)return;
  lib.bindClassicAccount(uid);
  t=await createLbankTransport({directOrders:false,directH2:false,sessionFile:null,requestTimeoutMs:1500});
  await t.warm();
  const at=Date.now();
  const resp=await t.request(marginQuery);
  const margin=chooseMargin(resp,{},null,at);
  if(margin.source!=='api')return;
  const pos=await t.request({method:'GET',path:'/cfd/query/v1.0/Position?ProductGroup=SwapU'});
  const items=pos.data?.data??pos.data;
  if(pos.status!==200||pos.code!==200||!Array.isArray(items)||(await read())?.uid!==uid||Date.now()-at>6000)return;
  const sizes=items.map(p=>p.Position??p.Volume??p.position);
  if(sizes.some(x=>x==null||x===''||!Number.isFinite(Number(x))))return;
  const wallet=resp.data.assetBalance.balance;
  console.log(JSON.stringify({source:'api',at,count:sizes.filter(x=>Math.abs(Number(x))>0).length,
   available:margin.balance,wallet:wallet!=null&&wallet!==''&&Number.isFinite(+wallet)?+wallet:null}));
 }finally{if(t)await t.close();else await lib.closePage()}
}
const apiScript="Set-Location C:/gapbot; @'\nawait ("+apiPosition.toString()+")().catch(()=>{});\n'@ | .\\node\\node.exe --env-file=.env --input-type=module";
const bots=(await fleet()).all().filter(b=>b.comparisonLabel&&b.serverId&&!['terminated','destroyed'].includes(b.state));
const script="Set-Location C:/gapbot; if(Test-Path runtime/read-dashboard.mjs){& ./node/node.exe runtime/read-dashboard.mjs}else{@'\nawait ("+fallback.toString()+")()\n'@ | .\\node\\node.exe --input-type=module}";
console.log(JSON.stringify(await Promise.all(bots.map(async b=>{
 const label=b.comparisonLabel,target=hash(b.serverId);
 try{
  const row=JSON.parse(await runRemote(b,'ssh-run',{script,timeoutMs:20000}));
  if(row.alive&&!row.issue&&row.at-row.hb<90000&&/ [1-4]\/4$/.test(row.mode)){
   try {
    const panel=JSON.parse(await runRemote(b,'ssh-run',{script:panelScript,timeoutMs:7500}));
    if(panel.at>=row.at && panel.at-row.at<10000)row.position=panel;
   }catch{} // Keep the journal's real timestamp when the panel is unavailable.
  }
  if(!row.position&&row.alive&&!row.issue&&row.at-row.hb<90000&&row.at-row.read>=25000&&/ [1-4]\/4$/.test(row.mode)){
   try{
    const sample=JSON.parse(await runRemote(b,'ssh-run',{script:apiScript,timeoutMs:9000}));
    if(sample.at>=row.at&&sample.at-row.at<16000&&Number.isFinite(sample.available))row.position=sample;
   }catch{} // Leave old readings marked stale if neither source is verified.
  }
  return {...row,label,target};
 }
 catch{
  const off=await cloud.serverDetails(b.serverId).then(s=>s.power==='off').catch(()=>false);
  return {label,target,error:true,off}
 }
}))));
