const $=id=>document.getElementById(id),num=Number.isFinite;
const esc=x=>String(x??'—').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const fmt=x=>num(x)?x.toFixed(4):'—',signed=x=>num(x)?(x>0?'+':'')+fmt(x):'—';
const age=ms=>!num(ms)?'—':ms<60000?Math.max(0,Math.floor(ms/1000))+'s':ms<3600000?Math.floor(ms/60000)+'m':Math.floor(ms/3600000)+'h';
const tone=x=>!num(x)||x===0?'':x>0?'good':'bad';
let filter='',data,busy=false;
let hoveredStep=null;
function chart(r){
 const list=r.curve||[];
 if(!list.length)return '<div class="chart muted">No readings</div>';
 const v=list.map(p=>p[1]),lo=Math.min(...v),hi=Math.max(...v),first=list[0][0],duration=Math.max(1,r.read-first);
 const y=n=>lo===hi?31:54-46*(n-lo)/(hi-lo);
 let d='M0 '+y(v[0]),moves='';
 for(let i=1;i<list.length;i++){
  const x=320*(list[i][0]-first)/duration;
  d+=' H'+x+' V'+y(v[i]);
  moves+='<path d="M'+x+' '+y(v[i-1])+' V'+y(v[i])+'" stroke="'+(v[i]>v[i-1]?'#66e3bc':'#ff8b8b')+'" stroke-width="2.5"/>';
 }
 d+=' H320';
 const color=v.at(-1)<v[0]?'#ff8b8b':'#66e3bc';
 return '<div class="chart steps" data-server="'+esc(r.label)+'"><svg viewBox="0 0 320 64" preserveAspectRatio="none" role="img" aria-label="Available USDT. Hover over a move for its percentage change."><path d="'+d+' V64 H0Z" fill="'+color+'" opacity=".09"/><path d="'+d+'" fill="none" stroke="'+color+'" stroke-width="2"/>'+moves+'</svg><i hidden></i><div class="step-tip" role="tooltip" hidden></div></div>'
}
function inspectStep(el,clientX,clientY,selectedTime){
 const r=data.rows.find(x=>x.label===el.dataset.server),points=r.curve;
 const rect=el.getBoundingClientRect(),duration=Math.max(1,r.read-points[0][0]);
 const x=i=>rect.width*(points[i][0]-points[0][0])/duration;
 let i=points.findIndex(p=>p[0]===selectedTime);
 if(i<0){
  if(!num(clientX))return;
  const cursor=clientX-rect.left;
  let nearest=Infinity;
  i=0;
  for(let j=1;j<points.length;j++){
   const distance=Math.abs(cursor-x(j));
   if(distance<=9&&distance<nearest){nearest=distance;i=j}
   else if(nearest===Infinity&&x(j)<=cursor)i=j;
  }
 }
 const [at,value]=points[i],before=points[i-1]?.[1];
 const delta=value-before,percent=before>0?100*delta/before:null;
 const text=i===0?'First reading':percent===null?'Change unavailable':(percent>0?'+':'')+percent.toFixed(2)+'%';
 const tip=el.querySelector('.step-tip'),guide=el.querySelector('i');
 hoveredStep={server:r.label,at,clientX,clientY};
 tip.innerHTML='<div class="row"><strong class="'+tone(delta)+'">'+text+'</strong><time>'+esc(new Date(at).toLocaleTimeString())+'</time></div><div>'+(i?fmt(before)+' → ':'')+fmt(value)+' USDT</div>';
 tip.hidden=guide.hidden=false;
 guide.style.left=x(i)+'px';
 guide.className=tone(delta);
 tip.style.left=Math.max(0,Math.min(rect.width-tip.offsetWidth,x(i)-tip.offsetWidth/2))+'px';
}
function hideStep(){
 if(!hoveredStep)return;
 hoveredStep=null;
 $('cards').querySelectorAll('.steps i,.step-tip').forEach(n=>n.hidden=true);
}
document.addEventListener('pointermove',e=>{
 const el=e.target.closest('.steps');
 if(!el||el.dataset.server!==hoveredStep?.server)hideStep();
 if(el)inspectStep(el,e.clientX,e.clientY);
});
document.addEventListener('pointerout',e=>{
 if(!e.relatedTarget||e.target.closest('.steps'))hideStep();
});
window.addEventListener('blur',hideStep);
function restoreStep(){
 if(!hoveredStep)return;
 const el=Array.from($('cards').querySelectorAll('.steps')).find(x=>x.dataset.server===hoveredStep.server);
 const {clientX,clientY,at}=hoveredStep;
 if(el&&el.contains(document.elementFromPoint(clientX,clientY)))inspectStep(el,clientX,clientY,at);
 else hoveredStep=null;
}
function messageCell(text,fallback){
 return '<td class="message">'+(text?'<bdi dir="auto">'+esc(text)+'</bdi>':'<span class="muted">'+fallback+'</span>')+'</td>';
}
function responses(){
 const all=data.rows.filter(x=>!filter||x.label===filter).flatMap(r=>(r.messages||[]).map(m=>({...m,label:r.label}))).sort((a,b)=>b.time-a.time);
 const html=all.map(m=>{
  const fail=m.code!==200||m.http>=400;
  if($('errors').checked&&!fail)return '';
  return '<tr><td>'+esc(new Date(m.time).toLocaleString())+'</td><td>VPS '+esc(m.label)+'</td><td>'+esc(m.action)+'</td><td>'+esc(m.symbol)+'</td><td>'+esc(m.http)+'</td><td class="'+(fail?'bad':'good')+'">'+esc(m.code)+'</td>'+messageCell(m.text,m.read?'No message returned':'Response unavailable')+'</tr>';
 }).join('');
 $('responses').innerHTML=html||'<tr><td class="empty muted" colspan="7">No matching responses recorded</td></tr>';
}
$('errors').onchange=()=>{if(data)responses()};
let selected=null;
const dialog=$('orderDetail');
const keyOf=o=>JSON.stringify([o.label,o.seq,o.time,o.symbol,o.phase,o.side]);
const explanations={
 Rejected:'LBank declined the order request.',
 Unfilled:'No fill was confirmed. The bot verified a flat account and no open orders.',
 Accepted:'LBank acknowledged the order. Execution is still unconfirmed.',
 Filled:'The bot recorded an execution. This alone does not establish profit.',
 Unknown:'The bot could not verify the order outcome.',
 Pending:'Waiting for the bot to record a result.'
};
function showOrder(o,historical=false){
 const field=(name,value)=>'<dt>'+name+'</dt><dd>'+esc(value)+'</dd>';
 const ms=x=>num(x)?Math.round(x)+' ms':'—';
 const fallback=o.seen?'LBank returned no message text.':o.status==='Pending'?'Waiting for LBank’s response.':'No response text was captured for this attempt.';
 $('orderTitle').textContent='VPS '+o.label+' · '+o.symbol;
 $('orderBody').innerHTML='<div class="sub">'+esc(new Date(o.time).toLocaleString())+' · '+esc(o.phase)+' · '+esc(o.side)+'</div>'+
 '<h3 class="'+({Rejected:'bad',Unknown:'warn',Filled:'good'}[o.status]||'')+'">'+esc(o.status)+'</h3><p>'+esc(explanations[o.status])+'</p>'+
 '<section class="reply"><small>LBANK MESSAGE</small><div dir="auto">'+esc(o.message||fallback)+'</div></section>'+
 '<dl>'+field('LBank code',o.venueCode??o.code)+field('HTTP status',o.http)+field('Order type',o.kind)+field('Time in force',o.tif)+field('Requested quantity',o.quantity)+field('Requested price',o.price)+field('Signal to ACK',ms(o.ms))+field('Request duration',ms(o.duration))+'</dl>'+
 (historical?'<p class="warn">This attempt has left the recent list. Showing its last details.</p>':'');
}
$('closeOrder').onclick=()=>dialog.close();
dialog.onclose=()=>{selected=null};
dialog.onclick=e=>{if(e.target===dialog)dialog.close()};
function orders(){
 responses();
 const rows=data.rows.filter(x=>!filter||x.label===filter).flatMap(r=>(r.orders||[]).map(o=>({...o,label:r.label}))).sort((a,b)=>b.time-a.time);
 const active=document.activeElement?.dataset?.order;
 $('orders').innerHTML=rows.map((o,i)=>'<tr data-index="'+i+'"><td>'+esc(new Date(o.time).toLocaleString())+'</td><td>VPS '+esc(o.label)+'</td><td>'+esc(o.symbol)+'</td><td>'+esc(o.phase)+' · '+esc(o.side)+'</td><td class="'+({Rejected:'bad',Unknown:'warn',Filled:'good',Unfilled:'muted'}[o.status]||'')+'">'+esc(o.status)+(o.code!=null?' · '+esc(o.code):'')+'</td><td>'+(num(o.ms)?Number(o.ms)+' ms':'—')+'</td><td><button class="detail" data-order="'+esc(keyOf(o))+'" aria-haspopup="dialog" aria-label="View '+esc(o.symbol)+' order details on VPS '+esc(o.label)+'">Details ›</button></td></tr>').join('')||'<tr><td class="empty muted" colspan="7">No order attempts in the selected runs</td></tr>';
 $('orders').onclick=e=>{
  const tr=e.target.closest('tr[data-index]');if(!tr)return;
  selected=rows[Number(tr.dataset.index)];showOrder(selected);dialog.showModal();
 };
 if(active)Array.from($('orders').querySelectorAll('button')).find(x=>x.dataset.order===active)?.focus({preventScroll:true});
 if(selected&&dialog.open){
  const latest=rows.find(o=>keyOf(o)===keyOf(selected));
  if(latest)selected=latest;
  showOrder(selected,!latest);
 }
 $('filters').replaceChildren(...['',...data.rows.map(r=>r.label)].map(l=>{const el=document.createElement('button');el.textContent=l?'VPS '+l:'All';el.className=l===filter?'active':'';el.onclick=()=>{filter=l;orders()};return el}))
}
const results={
 stopped:'Bot stopped. No open positions or orders at exit.',
 off:'Server powered off.',
 changed:'Server or run changed. Refresh before trying again.',
 unverified:'Bot exited. Could not verify positions and orders. Server left on.',
 powerUnknown:'Power-off requested. Check Kamatera for confirmation.',
 unknown:'Stop status unknown. Check the VPS and LBank before retrying.'
};
function controls(r,stale){
 const a=data.actions?.[r.label];
 const disabled=stale||!r.file||a?.pending;
 const message=a?.pending?(a.action==='bot'?'Stopping bot…':'Checking bot exit before power-off…'):
  a&&Date.now()-a.at<120000?results[a.result]||results.unknown:'';
 const button=(type,title,block)=>'<button type="button" data-stop="'+type+'" data-label="'+esc(r.label)+'" '+(block?'disabled':'')+'>'+title+'</button>';
 return '<div class="controls">'+button('bot','Stop Bot',disabled||!r.alive)+button('server','Stop Server',disabled)+'</div>'+
  '<div role="status" class="outcome '+(['off','stopped'].includes(a?.result)?'good':'warn')+'">'+esc(message)+'</div>';
}
$('cards').addEventListener('click',async e=>{
 const btn=e.target.closest('[data-stop]');
 if(!btn||btn.disabled)return;
 const {stop,label}=btn.dataset,r=data.rows.find(x=>x.label===label);
 const prompt=stop==='bot'?'Stop the bot on VPS '+label+'? The server will stay on.':
  'Stop the bot and power off VPS '+label+'? The server will be kept. Power-off requires a verified exit with no open positions or orders.';
 if(!confirm(prompt+'\n\nThe bot will stop opening trades and may close existing positions.'))return;
 try{
  const response=await fetch('/stop/'+label+'/'+stop,{method:'POST',headers:{
   'X-Dashboard-Key':data.key,'X-Dashboard-Run':r.target+'/'+r.file
  }});
  if(!response.ok)alert('Request declined. Refresh the dashboard and check VPS '+label+' before trying again.');
 }catch{alert('Connection lost. Check VPS '+label+' before retrying.')}
});
function modePanel(r,running){
 const match=/^(Fee Mode|Kharaki|Kharaki 2 · Fee|Kharaki 2 · Gap) ([1-4])\/4$/.exec(r.mode||'');
 const name=match?match[1]:r.mode;
 const stage=match?Number(match[2]):0;
 const label=r.completed?'Plan complete':running?'Current mode':'Last recorded mode';
 const color=!running?'':(name==='Fee Mode'||name==='Kharaki 2 · Fee')?' fee':(name==='Kharaki'||name==='Kharaki 2 · Gap')?' kharaki':'';
 const progress=stage?'<span>Cycle '+Math.ceil(stage/2)+' of 2 · Stage '+stage+' of 4</span>':'';
 return '<div class="mode-panel'+color+'"><div>'+label+'</div><div class="mode-detail"><strong>'+esc(name||'Unknown')+'</strong>'+progress+'</div></div>';
}
function render(){
 if(!data)return;
 const notes=[],offline=data.error||disconnected||Date.now()-data.updated>65000;
 $('link').textContent=offline?'●  Disconnected':'●  SSH connected';$('link').className=offline?'warn':'good';
 $('stamp').textContent=data.updated?'Last update · '+new Date(data.updated).toLocaleTimeString():'Waiting for controller';
 if(offline)notes.push(disconnected?'Dashboard disconnected. Retrying automatically. Last readings are historical.':'Controller data unavailable. Retrying automatically. Last readings are historical.');
 const rows=data.rows,live=[],fresh=[];
 $('cards').innerHTML=rows.map(r=>{
 const name='VPS '+esc(r.label),stale=offline||r.error,lag=Math.max(0,Date.now()-data.updated),elapsed=Date.now()-r.at;
 const since=t=>t?Math.max(0,r.at-t)+(stale?Math.max(0,elapsed):lag):Infinity;
 const hb=since(r.hb),bal=since(r.read),running=!stale&&r.alive&&hb<90000;
 if(r.error&&!r.off)notes.push(name+' is unreachable. Check its power state or SSH connection.');
 if(!r.file)return '<article><h3>'+name+'</h3><p class="warn">'+(r.off?'Server off':'No journal available')+'</p>'+controls(r,true)+'</article>';
 if(running)live.push(r);
 const pos=running&&!r.issue&&r.position?.count>=0&&num(r.position.available)&&since(r.position.at)<60000?r.position:null;
 const valid=!!pos||(running&&!r.issue&&bal<60000&&num(r.balance));
 if(pos?.source==='api')notes.push(name+' · Using the LBank API because the browser reading is unavailable. Wallet balance excludes unrealized P&L.'+(pos.count?'':' The bot has not refreshed its own balance yet.'));
 if(valid)fresh.push(pos?{...r,position:pos,balance:pos.available}: {...r,position:null});
 if(running&&r.issue)notes.push(name+' · Balance check failed ('+esc(r.issue)+'). Last value excluded from total.');
 else if(running&&!pos&&r.discrepancy)notes.push(name+' · Exchange available margin '+fmt(r.balance)+' USDT. Browser reading '+fmt(r.panel)+' USDT. Using the API.');
 if(running&&!valid&&!r.issue)notes.push(name+' has no recent balance reading. Its last value is excluded from the total.');
 if(!stale&&r.alive&&!running)notes.push(name+' has a runner process but no recent heartbeat.');
 const status=r.off&&!offline?'Server off':stale?'Unreachable':!r.alive?'Stopped':!running?'No heartbeat':!valid?'Stale balance':pos?(pos.count?'Position open':'Awaiting bot refresh'):'Running';
 const delta=!pos&&num(r.balance)&&num(r.start)?r.balance-r.start:null;
 const pct=r.goal>0&&num(r.balance)?Math.max(0,Math.min(100,r.balance/r.goal*100)):0;
 const line=(k,v,c='')=>'<dt>'+k+'</dt><dd class="'+c+'">'+v+'</dd>';
 const last=r.orders?.at(-1);
 if(running&&last?.status==='Rejected')notes.push(name+' · Last order rejected'+(last.code?' with code '+esc(last.code):'')+(last.message?' · <bdi dir="auto">'+esc(last.message)+'</bdi>':'.'));
 return '<article><div class="row"><h3>'+name+'</h3><span class="badge '+(valid?'good':'warn')+'">● '+status+'</span></div>'+modePanel(r,running)+'<div class="sub">'+[num(r.leverage)?r.leverage+'×':null,r.mode?.startsWith('Kharaki 2 · Fee')?'70–90% sizing':num(r.share)?Math.round(100*r.share)+'% sizing':null,num(r.cores)?r.cores+' vCPU':null].filter(Boolean).join(' · ')+'</div><div class="muted">'+(valid?'Available margin':'Last recorded margin')+'</div><div class="row"><div class="amount">'+fmt(pos?pos.available:r.balance)+' <em>USDT</em></div><span class="'+tone(delta)+'">'+(num(delta)&&r.start>0?(delta>0?'+':'')+(100*delta/r.start).toFixed(1)+'%':'—')+'</span></div>'+(pos?'<div class="muted">'+(pos.source==='api'?'Wallet balance '+fmt(pos.wallet):'Margin balance '+fmt(pos.equity))+' USDT · '+pos.count+' open</div><div class="muted">Chart through last flat balance</div>':'')+chart(r)+'<div class="row muted"><span>Start '+fmt(r.start)+'</span><span>Target '+fmt(r.goal)+'</span></div><div class="bar"><i style="width:'+pct+'%"></i></div><dl>'+
 line('Balance source',pos?(pos.source==='api'?'LBank API · fallback':'LBank position panel'):r.source==='api'?'LBank API':r.source?.startsWith('browser_')?'Browser fallback':'—',r.discrepancy||r.issue||r.source?.startsWith('browser_')?'warn':'')+line('Message capture',stale?'—':r.monitor?'Listening':'Offline',stale?'':r.monitor?'good':'warn')+(pos?line('Last flat balance',fmt(r.balance)+' USDT'):line('Balance change',signed(delta),tone(delta)))+line('Entries accepted',r.accepted+' / '+r.count)+line('Rejected entries',r.rejected,r.rejected?'warn':'')+line('Verified closes',r.closed)+line('Median entry ACK',r.latency?r.latency+' ms':'—')+line('CPU · free RAM',stale?'—':r.cpu+'% · '+Number(r.free).toFixed(1)+' GB',!stale&&r.cpu>=90?'warn':'')+line('Heartbeat age',age(hb),running?'':'warn')+line('Balance age',age(pos?since(pos.at):bal),valid?'':'warn')+(pos?line('Bot reading age',age(bal)):'')+'</dl>'+controls(r,stale)+'</article>'
 }).join('');
 restoreStep();
 const sum=(rs,f)=>rs.reduce((s,r)=>s+f(r),0);
 const metric=(name,v,hint,c='')=>'<div class="metric"><span>'+name+'</span><strong class="'+c+'">'+v+'</strong><span>'+hint+'</span></div>';
 const total=fresh.length?sum(fresh,r=>r.balance):null,delta=fresh.length&&!fresh.some(r=>r.position)?sum(fresh,r=>r.balance-r.start):null;
 $('stats').innerHTML=metric('Available USDT',fmt(total),fresh.length+' of '+rows.length+' readings current')+metric('Change · USDT',signed(delta),fresh.some(r=>r.position)?'Paused during open trades':'From starting margin',tone(delta))+metric('Active runners',live.length+' / '+rows.length,'Recent heartbeat')+metric('Verified closes',sum(live,r=>r.closed),'Active runs');
 $('alerts').innerHTML=notes.length?'<div class="note">'+notes.join('<br>')+'</div>':'';
}
let disconnected=false,stream,lastEvent=0;
function clock(){
 const secs=Math.ceil(((data?.next||0)-Date.now())/1000);
 $('timer').textContent=disconnected?'Reconnecting…':busy||secs<=0?'Reading servers…':'Next update in '+secs+'s';
}
function receive(value){
 if(data?.updated>value.updated&&!value.error)return;
 data=value;lastEvent=Date.now();disconnected=false;
 render();orders();clock();
}
function connect(){
 stream?.close();
 stream=new EventSource('/live');
 stream.onmessage=e=>receive(JSON.parse(e.data));
 stream.onerror=()=>{disconnected=true;data??={rows:[],updated:0};render();clock()};
}
$('refresh').onclick=async()=>{
 if(busy)return;
 busy=true;$('refresh').disabled=true;clock();
 try{
  if(stream.readyState!==EventSource.OPEN)connect();
  const result=await fetch('/snapshot',{signal:AbortSignal.timeout(42000)});
  if(!result.ok)throw Error();
  receive(await result.json());
 }catch{disconnected=true;render()}
 finally{busy=false;$('refresh').disabled=false;clock()}
};
function check(){
 if(Date.now()-lastEvent>65000){disconnected=true;lastEvent=Date.now();connect()}
 render();clock()
}
lastEvent=Date.now();connect();clock();
setInterval(clock,1000);setInterval(check,5000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)check()});
