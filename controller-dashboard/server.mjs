import {randomUUID} from 'node:crypto';
import {stopVps} from './stop.mjs';
const key=randomUUID();
const ssh=['-a','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ClearAllForwardings=yes','lbank-controller','cd /opt/lbot && node --env-file=.env --input-type=module'];
import http from 'node:http';
import {execFile} from 'node:child_process';
import {readFileSync} from 'node:fs';
const port=8787,host='127.0.0.1',url='http://'+host+':'+port;
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');
const common=read('controller.mjs');
const source=common+read('collect.mjs');
const files={'/':['text/html',read('index.html')],'/style.css':['text/css',read('style.css')],'/ui.js':['text/javascript',read('ui.js')]};
let snapshot={rows:[],updated:0},last=0,busy=null;
const viewers=new Set();
function event(){return 'data: '+JSON.stringify({...snapshot,key,actions,next:last+30000})+'\n\n'}
setInterval(()=>{
 if(!viewers.size)return;
 if(Date.now()-last>=30000&&!busy)refresh();
},500);
setInterval(()=>{for(const client of viewers)client.write(': heartbeat\n\n')},10000);
function refresh(){
 if(busy)return busy;
 if(Date.now()-last<5000)return Promise.resolve(snapshot);
 last=Date.now();
 busy=new Promise(resolve=>{
 const p=execFile('/usr/bin/ssh',ssh,{timeout:37000,maxBuffer:2000000},(err,out)=>{
 try{
 if(err)throw err;
 const data=JSON.parse(out);if(!Array.isArray(data)||!data.length)throw Error();
 const rows=data.map(r=>r.error?{...snapshot.rows.find(x=>x.label===r.label),...r}:r).sort((a,b)=>a.label.localeCompare(b.label));
 snapshot={rows,updated:Date.now()};
 }catch{snapshot={...snapshot,error:true}}
 busy=null;resolve(snapshot);
 for(const client of viewers)client.write(event());
 });
 p.stdin.on('error',()=>{});p.stdin.end(source);
 });
 return busy;
}
const actions={};
function broadcast(){for(const client of viewers)client.write(event())}
function control(req,res){
 const match=/^\/stop\/([ABC])\/(bot|server)$/.exec(req.url);
 if(!match||req.headers.origin!==url||req.headers['sec-fetch-site']!=='same-origin'||req.headers['x-dashboard-key']!==key){
  res.writeHead(403);return res.end();
 }
 const [,label,action]=match;
 const row=snapshot.rows.find(r=>r.label===label);
 if(!row?.file||row.error||snapshot.error||Date.now()-snapshot.updated>65000||actions[label]?.pending||
    req.headers['x-dashboard-run']!==row.target+'/'+row.file){
  res.writeHead(409);return res.end();
 }
 const input={label,action,file:row.file,target:row.target};
 actions[label]={action,pending:true};
 broadcast();
 res.writeHead(202);res.end();
 const code=common+stopVps.toString()+'\nconsole.log(await stopVps('+JSON.stringify(input)+
  ',{bots:(await fleet()).all(),remote:runRemote,cloud,hash,wait}));';
 const p=execFile('/usr/bin/ssh',ssh,{timeout:600000},async(err,out)=>{
  if(busy)await busy;
  last=0;
  await refresh();
  actions[label]={action,result:err?'unknown':out.trim(),at:Date.now()};
  broadcast();
 });
 p.stdin.on('error',()=>{});p.stdin.end(code);
}
const app=http.createServer(async(req,res)=>{
 res.setHeader('Cache-Control','no-store');
 res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
 res.setHeader('X-Content-Type-Options','nosniff');
 if(req.headers.host!==host+':'+port||(req.headers['sec-fetch-site']&&!['same-origin','none'].includes(req.headers['sec-fetch-site']))){res.writeHead(403);return res.end()}
 if(req.method==='POST')return control(req,res);
 if(req.method!=='GET'){res.writeHead(405);return res.end()}
 if(req.url==='/live'){
  res.writeHead(200,{'Content-Type':'text/event-stream','Connection':'keep-alive'});
  res.write('retry: 3000\n\n');
  viewers.add(res);res.on('close',()=>viewers.delete(res));
  if(snapshot.updated||snapshot.error)res.write(event());
  if(!snapshot.updated||Date.now()-last>=30000)refresh();
  return;
 }
 if(req.url==='/snapshot'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({...await refresh(),key,actions,next:last+30000}))}
 if(!Object.hasOwn(files,req.url)){res.writeHead(404);return res.end()}
 const [type,body]=files[req.url];res.setHeader('Content-Type',type+'; charset=utf-8');res.end(body);
});
app.on('error',e=>{console.error(e.code);process.exit(1)});
app.listen(port,host,()=>console.log(url));
