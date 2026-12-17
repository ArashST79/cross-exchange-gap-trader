import {createServer} from 'node:http';
import {readFile,mkdir,stat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {AgentStore} from './agent.mjs';
import {AsterClient} from './client.mjs';
import {AsterFeeds} from './feeds.mjs';
import {AsterRunner} from './runner.mjs';
import {PriceWindows} from '../live/price-window.mjs';
import {readJournal} from '../live/journal.mjs';
import {bitbaseJournal,executionSnapshot} from '../bitbase/journal-model.mjs';
import {readJumpThreshold,validJumpThreshold,jumpThresholdFile} from '../live/confirmed-jump-signals.mjs';
import {saveSchedule} from '../live/random-schedule.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
export async function createAsterDashboard({port=8798,directory=join(root,'journals/aster'),agentPath=join(root,'runtime/aster-agent.local.json'),
  store,client,feedsFactory=options=>new AsterFeeds(options),runnerFactory=options=>new AsterRunner(options),onRestart=null}={}){
  if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid Aster port');
  const origin='http://127.0.0.1:'+port,instance=randomUUID();
  store??=await new AgentStore(agentPath).load();client??=new AsterClient({agent:()=>store.value});
  const priceWindows=new PriceWindows(join(directory,'price-windows'),{maxRows:2000,maxCaptures:32,afterMs:1500});
  const candidates=[];let engine,feedsReady=false,feedError=null,restarting=false,closing=false,accountWork=null,timer;
  const feeds=feedsFactory({client,priceWindows,onCandidate:entry=>{candidates.unshift(entry);if(candidates.length>200)candidates.pop();void engine.candidate(entry);}});
  const accountDirectory=()=>join(directory,store.value?.signer.toLowerCase()??'unconfigured');
  const makeRunner=()=>runnerFactory({client,feeds,priceWindows,directory:accountDirectory(),user:store.value?.user??store.value?.signer});
  engine=makeRunner();
  const view=new URL('../dashboard/',import.meta.url),template=await readFile(new URL('dashboard.html',view),'utf8');
  const setup=`<details class="panel aster-account" id="asterAccountSetup" open><summary>Aster Agent Wallet <span id="asterAccountBadge" class="muted">Setup</span></summary><p><a href="https://www.asterdex.com/en/api-wallet" target="_blank" rel="noopener">Open Aster Pro API setup</a>. Use a dedicated Agent Wallet. Save its key locally; never enter the main wallet key.</p><form id="asterAgentForm" class="aster-agent-form"><label>Main account address (optional) <input name="user" autocomplete="off"></label><label>Agent address (optional) <input name="signer" autocomplete="off"></label><label>Agent private key <input name="agentKey" type="password" autocomplete="new-password" required></label><button type="submit">Save Agent locally</button></form><p id="asterAgentStatus" role="status"></p></details>`;
  const html=template.replace('<body>','<body data-trading-venue="Aster" data-dashboard-instance="'+instance+'">').replaceAll('LBank','Aster')
    .replace('<title>Cross-Exchange Execution Monitor</title>','<title>Aster Execution Monitor</title>')
    .replace('id="experimentPanel"','id="experimentPanel" hidden')
    .replace('<option value="scheduled">Scheduled</option>','<option value="scheduled">Scheduled</option><option value="micro">Micro test</option>')
    .replace('0% targets Aster. 100% targets Binance, subject to the retained gap and tick size.','IOC entry prices use 40% of the distance from Aster to Binance. Timed exits use market orders.')
    .replace('<div class="toolbar">',setup+'<div class="toolbar">')
    .replace('</head>','<link rel="stylesheet" href="/aster.css"><script src="/aster-setup.js" type="module"></script></head>');
  const assets=new Map(await Promise.all([
    ['/style.css','dashboard.css','text/css'],['/app.js','dashboard.js','text/javascript'],['/position-timeline.js','position-timeline.js','text/javascript'],
    ['/position-stats.js','position-stats.js','text/javascript'],['/daily-entry-schedule.js','../live/daily-entry-schedule.mjs','text/javascript'],
    ['/aster-setup.js','../aster/setup.js','text/javascript'],['/aster.css','../aster/setup.css','text/css'],
  ].map(async([path,file,type])=>[path,{type,body:await readFile(new URL(file,view))}])));
  const refreshAccount=()=>{if(!store.value||accountWork)return;accountWork=engine.refresh().catch(()=>{}).finally(()=>{accountWork=null});};
  function runnerState(){const live=engine.state.status,healthy=engine.healthy();const a=engine.state.account;
    return {instance,venue:'Aster',status:restarting?'Restart in progress':!store.value?'Configure the Aster Agent Wallet':!feedsReady?'Connecting public feeds · '+(feedError??'loading markets'):
      live==='halted'?'Runner halted · '+engine.state.lastReason:live==='live'?(engine.state.busy?'Managing an Aster trade':healthy?'Live runner active · timed market close · 1–2 seconds':'Live runner armed · new entries paused: account data stale'):
      engine.state.accountError?'Private account unavailable · '+engine.state.accountError:'Live runner stopped · monitoring signals',
      canStart:!!(store.value&&feedsReady&&!restarting&&live==='off'&&healthy&&a?.canTrade&&engine.flat(a)&&a.availableMargin>0),
      canStop:!restarting&&['live','starting'].includes(live),canRestartProject:!!onRestart&&!restarting,canChangeControls:feedsReady&&!restarting,
      canSetHours:false,canSetEntryPriceWeight:false,gapThreshold:feeds.state.thresholdBps,entryPriceWeight:null,researchUpload:null,
      entrySchedule:{active:true,alwaysActive:true,timeZone:'Asia/Tokyo'},accountHealthy:!!healthy,accountError:engine.state.accountError,rate:client.rate??null};
  }
  async function restart(project){const resume=engine.state.status==='live';restarting=true;
    try{await engine.stop();if(!project&&engine.state.status==='halted')throw Error('Review the unresolved Aster trade before restarting');
      if(project)await onRestart(resume);else if(resume)await engine.start();
    }catch(error){engine.state.lastReason=error.message;}finally{restarting=false;}}
  const server=createServer(async(req,res)=>{
    const path=new URL(req.url,origin).pathname;
    const json=(code,data)=>res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(data));
    try{
      if(req.method==='GET'&&path==='/api/aster-runner')return json(200,runnerState());
      if(req.method==='GET'&&path==='/api/aster-setup')return json(200,{...store.publicStatus(),locked:restarting||engine.state.status!=='off'||engine.state.busy,
        connection:engine.healthy()?'account check succeeded':engine.state.accountError??'waiting for authenticated account check'});
      if(req.method==='GET'&&path==='/api/status')return json(200,{venue:'aster',live:engine.state.status,reason:engine.state.lastReason,busy:engine.state.busy,
        configured:!!store.value,accountHealthy:!!engine.healthy(),availableMargin:engine.state.account?.availableMargin??null,
        positions:engine.state.account?.positions.length??null,paper:feeds.state,error:engine.state.accountError??feedError});
      if(req.method==='GET'&&path==='/api/snapshot'){
        const history=await readJournal(join(accountDirectory(),'live-orders.jsonl'));
        const orders=bitbaseJournal(history.events,{venue:'Aster',entryLabel:'IOC limit entry prepared'});
        const a=engine.state.account;
        const data=executionSnapshot({venue:'Aster',session:'aster-'+(store.value?.signer??'monitor'),orders,candidates,symbols:feeds.state.symbols,
          paper:{...feeds.state,lastBitbaseBookAt:feeds.state.lastAsterBookAt},live:engine.state,account:a?{...a,observedAt:a.at}:null});
        Object.assign(data.sessions[0],{moveBps:feeds.state.thresholdBps,minGapBps:0,sides:['buy','sell'],signalConfirmations:1,marketEntry:false,iocEntry:true});return json(200,data);
      }
      if(req.method==='GET'&&path.startsWith('/api/price-window/')){const id=path.slice('/api/price-window/'.length);if(!/^[a-f0-9-]{36}$/i.test(id))return res.writeHead(404).end();
        try{return json(200,JSON.parse(await readFile(join(directory,'price-windows',id+'.json'),'utf8')))}catch{return res.writeHead(404).end()}}
      if(req.method==='POST'){
        if(req.headers.host!==new URL(origin).host||req.headers.origin!==origin)return json(403,{error:'Use the local Aster dashboard',status:'Use the local Aster dashboard'});
        if(restarting)return json(409,{error:'Wait for restart',status:'Wait for restart'});
        if(path==='/api/aster-setup'){
          if(engine.state.status!=='off'||engine.state.busy)return json(409,{error:'Stop the runner before changing Agent Wallets'});
          let body='';for await(const chunk of req){body+=chunk;if(body.length>8192)return json(413,{error:'Configuration too large'})}
          let input;try{input=JSON.parse(body)}catch{return json(400,{error:'Invalid local configuration'})}
          await accountWork;await store.save(input);engine=makeRunner();refreshAccount();return json(200,store.publicStatus());
        }
        if(path!=='/api/aster-runner')return json(404,{error:'Unknown action'});
        const action=req.headers['x-aster-action'];
        if(action==='start-live'){if(!feedsReady)throw Error('Wait for market feeds');await engine.start();}
        else if(action==='stop-live')await engine.stop();
        else if(action==='restart-live'||action==='restart-project'){
          if(action==='restart-project'&&!onRestart)throw Error('Project restart unavailable');
          res.once('finish',()=>void restart(action==='restart-project'));return json(202,{status:'Restart queued'});
        }else if(action==='set-gap'){const value=Number(req.headers['x-lbank-gap-bps']);if(!validJumpThreshold(value))return json(400,{status:'Enter a positive Binance jump threshold'});
          await mkdir(directory,{recursive:true});await saveSchedule(join(directory,jumpThresholdFile),value);feeds.setThreshold(value);
        }else return json(400,{status:'Unsupported Aster control'});
        return json(200,runnerState());
      }
      if(req.method!=='GET')return res.writeHead(405).end();
      if(path==='/')return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}).end(html);
      const asset=assets.get(path);if(asset)return res.writeHead(200,{'Content-Type':asset.type,'Cache-Control':'no-store'}).end(asset.body);
      return res.writeHead(404).end();
    }catch(error){return json(409,{error:error.message,status:error.message});}
  });
  const bootWork=(async()=>{feeds.setThreshold(await readJumpThreshold(join(directory,jumpThresholdFile)));while(!closing){
    try{await feeds.start();feedsReady=true;feedError=null;refreshAccount();return;}catch(e){feedError=e.message;feeds.stop();await new Promise(r=>setTimeout(r,5000));}}})();
  timer=setInterval(refreshAccount,5000);timer.unref();
  return {server,feeds,store,bootWork,runnerState,get engine(){return engine},async close(){closing=true;clearInterval(timer);await engine.stop();feeds.stop();await priceWindows.flush();await client.close?.();if(server.listening)await new Promise(r=>{server.close(r);server.closeAllConnections()});}};
}
export async function runAsterDashboard(){
  process.chdir(root);const port=Number(process.env.ASTER_DASHBOARD_PORT??8798);let app;
  app=await createAsterDashboard({port,onRestart:async resume=>{
    await app.close();
    const child=spawn(process.execPath,[fileURLToPath(import.meta.url),...(resume?['--resume-live']:[])],{cwd:root,env:{...process.env,ASTER_DASHBOARD_PORT:String(port)},detached:true,windowsHide:true,stdio:['ignore','inherit','inherit','ipc']});
    await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{child.kill();reject(Error('Aster restart timed out'))},15000);child.once('error',e=>{clearTimeout(timer);reject(e)});
      child.once('message',m=>{if(m==='dashboard-listening'){clearTimeout(timer);resolve()}});child.once('exit',()=>{clearTimeout(timer);reject(Error('Aster replacement exited'))});});process.exit(0);
  }});
  app.server.listen(port,'127.0.0.1',()=>{console.log('Aster dashboard http://127.0.0.1:'+port+'/');if(process.connected)process.send('dashboard-listening',()=>process.disconnect());});
  if(process.argv.includes('--resume-live'))await app.bootWork.then(()=>app.engine.start()).catch(e=>console.error('Aster resume:',e.message));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await runAsterDashboard();
