// WEEX controller serving the same HTML, CSS, charts and tables as LBank/Bitbase.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, mkdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createWeexAdapter } from './adapter.mjs';
import { startWeexFeed } from './feed.mjs';
import { startWeexPaper } from './paper-runner.mjs';
import { createWeexLive } from './live-runner.mjs';
import { bitbaseJournal, executionSnapshot } from '../bitbase/journal-model.mjs';
import { readJournal } from '../live/journal.mjs';
import { readJumpThreshold, validJumpThreshold, jumpThresholdFile } from '../live/confirmed-jump-signals.mjs';
import { saveSchedule } from '../live/random-schedule.mjs';
import { PriceWindows } from '../live/price-window.mjs';
import { accountFresh } from './account-health.mjs';

export function weexOrders(events) {
  let timing, intent;
  const normalized = events.map(row => {
    if (row.event === 'entry_intent') { timing = null; intent = row; }
    if (row.event === 'entry_timing') timing = row;
    return { ...row,
      ...(row.event === 'entry_intent' ? { side: row.side === 'long' ? 'buy' : row.side === 'short' ? 'sell' : row.side, timeInForce: 'market' } : {}),
      ...(row.event === 'entry_ack' ? { latencyMs: row.latencyMs ?? timing?.toAck,
        dispatchAt: row.dispatchAt ?? (Number.isFinite(timing?.toAck) ? row.at - timing.toAck : null),
        signalAt: intent?.signalAt } : {}),
    };
  });
  return bitbaseJournal(normalized, { venue: 'WEEX', entryLabel: 'Market entry prepared' });
}

export async function createWeexDashboard({ port = Number(process.env.WEEX_DASHBOARD_PORT ?? 8795), directory = 'journals/weex',
  adapter = createWeexAdapter({ directory }), feedFactory = startWeexFeed, paperFactory = startWeexPaper,
  liveFactory = createWeexLive, autoBoot = true } = {}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid WEEX dashboard port');
  const instance = randomUUID(), origin = 'http://127.0.0.1:' + port;
  const viewRoot = new URL('../dashboard/', import.meta.url);
  const template = await readFile(new URL('dashboard.html', viewRoot), 'utf8');
  const html = template.replace('<body>', '<body data-trading-venue="WEEX" data-dashboard-instance="' + instance + '">')
    .replaceAll('LBank', 'WEEX').replace('<title>Cross-Exchange Execution Monitor</title>', '<title>WEEX Execution Monitor</title>')
    .replace('id="experimentPanel"', 'id="experimentPanel" hidden')
    .replace('0% targets WEEX. 100% targets Binance, subject to the retained gap and tick size.', 'WEEX uses market entries; entry limit weighting is not applicable.')
    .replace('id="entryHoursNext" class="muted"></span>', 'id="entryHoursNext" class="muted"></span><strong>WEEX</strong><span class="muted">Market entries · timed market close in 1–2 seconds</span>');
  const assets = new Map(await Promise.all([
    ['/style.css','dashboard.css','text/css'], ['/app.js','dashboard.js','text/javascript'],
    ['/daily-entry-schedule.js','../live/daily-entry-schedule.mjs','text/javascript'],
    ['/position-timeline.js','position-timeline.js','text/javascript'], ['/position-stats.js','position-stats.js','text/javascript'],
  ].map(async ([path,file,type]) => [path, { type, body: await readFile(new URL(file,viewRoot)) }])));
  const live = liveFactory(adapter, {}, { directory });
  const priceWindows = new PriceWindows(join(directory,'price-windows'),{maxRows:2000,maxCaptures:32,afterMs:1500});
  const state = { feed: null, paper: null, error: null, accountError:null, account: null, candidates: [], ready: false };
  let wanted = false, closing = false, restarting = false, saving = false, accountTimer;
  let journalSnapshot;
  const accountStatus = async () => {
    try {
      const next = await adapter.status();
      if(!Number.isFinite(next.availableMargin))throw Error('WEEX account balance unavailable');
      state.account = { ...next, observedAt: Date.now() };state.accountError=null;
      return next;
    }catch(error){state.accountError=error.message;throw error;}
  };
  async function boot() {
    await adapter.attestation();
    state.feed = await feedFactory(adapter, { log: message => console.log('feed',message) });
    state.paper = paperFactory(adapter,state.feed,{ priceWindows, onCandidate: entry => {
      state.candidates.unshift({ ...entry, at: entry.at ?? Date.now() });
      state.candidates.length = Math.min(state.candidates.length,150);
      if(live.state.status==='live'&&!live.state.busy)priceWindows.event({event:'signal',signalId:entry.id,symbol:entry.symbol.replace('_','').toUpperCase(),at:entry.at});
      void live.candidate({ ...entry, signalId: entry.id, side: entry.side === 'buy' ? 'long' : 'short', leverage: 50 })
        .catch(error => { state.error = error.message; });
    } });
    state.paper.setThreshold(await readJumpThreshold(join(directory,jumpThresholdFile)));
    await state.paper.start();
    await accountStatus();
    state.ready = true; state.error = null;
    accountTimer = setInterval(() => { if (!closing) void accountStatus().catch(() => {}); },6000);
    accountTimer.unref();
  }
  const bootWork = autoBoot ? (async () => {
    while (!closing) {
      try { await boot(); return; }
      catch(error) {
        state.ready = false; state.error = error.message;
        state.paper?.stop(); await state.feed?.close().catch(() => {});
        console.error('WEEX boot failed:',error.message);
        await delay(5000);
      }
    }
  })() : Promise.resolve();
  function runnerStatus() {
    const active = live.state.status === 'live';
    const accountHealthy=accountFresh(state.account?.observedAt)&&(!active||accountFresh(live.state.lastAccountAt??state.account?.observedAt));
    return { instance,venue:'WEEX',accountHealthy,accountError:state.accountError??live.state.accountError,
      canStart:state.ready && accountHealthy && !restarting && live.state.status === 'off',
      canStop:!restarting && ['live','starting'].includes(live.state.status),
      canRestartProject:!restarting && !saving,canChangeControls:state.ready && !restarting && !saving,
      canSetHours:false,canSetEntryPriceWeight:false,entryPriceWeight:null,gapThreshold:state.paper?.state.thresholdBps ?? 100,
      entrySchedule:{active:true,alwaysActive:true,timeZone:'Asia/Tokyo'}, researchUpload:null,
      status:restarting ? 'Restart queued. Waiting for a flat account.' : !state.ready ? 'Connecting to WEEX · ' + (state.error ?? 'loading feeds') :
        live.state.status === 'halted' ? 'Live runner halted · ' + live.state.lastReason :
        active&&!accountHealthy ? 'Live runner armed · new entries paused: WEEX account data stale' :
        active&&!live.state.busy&&live.state.lastReason==='leverage_confirmation_failed' ? 'Live runner armed · last entry skipped: WEEX leverage not confirmed' :
        active ? live.state.busy ? 'Live runner managing a trade' : 'Live runner active · timed market close · 1–2 seconds' :
        live.state.status === 'off' ? 'Live runner stopped'+(!accountHealthy?' · WEEX private account connection unavailable':'') : 'Live runner ' + live.state.status };
  }
  async function orders() {
    const path=join(directory,'live-orders.jsonl'),info=await stat(path).catch(() => null);
    const version=info ? info.mtimeMs+'/'+info.size : '';
    if(journalSnapshot?.version!==version){ const data=await readJournal(path); journalSnapshot={version,orders:weexOrders(data.events)}; }
    return journalSnapshot.orders;
  }
  async function restart(project=false) {
    const resume=live.state.status==='live';wanted=false;restarting=true;
    try {
      await live.stop({flatten:false});
      while(live.state.busy||live.state.status==='stopping')await delay(200);
      const account=await accountStatus();
      if(live.state.status!=='off'||account.positions!==0||account.openOrders!==0)throw Error('WEEX restart requires a verified flat account');
      if(project){
        state.paper?.stop();await state.feed?.close();await priceWindows.flush();
        await new Promise((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();});
        const child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--port='+port,...(resume?['--resume-live']:[])],{
          cwd:process.cwd(),detached:true,windowsHide:true,stdio:['ignore','inherit','inherit','ipc'],env:{...process.env,WEEX_RUNTIME_DIR:directory}});
        await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{child.kill();reject(Error('WEEX dashboard restart timed out'))},15000);
          child.once('error',error=>{clearTimeout(timer);reject(error)});
          child.once('exit',()=>{clearTimeout(timer);reject(Error('WEEX dashboard replacement exited'))});
          child.once('message',m=>{if(m==='dashboard-listening'){clearTimeout(timer);resolve()}})});
        await adapter.close();process.exit(0);
      }else if(resume){await live.start();wanted=true;}
    }catch(error){state.error=error.message;if(!server.listening){server.listen(port,'127.0.0.1');state.ready=false;await boot();}}
    finally{restarting=false;}
  }
  const server=createServer(async(request,response)=>{
    const url=new URL(request.url,origin),path=url.pathname;
    const json=(code,body)=>response.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(body));
    try{
      if(path==='/api/weex-runner'&&request.method==='GET')return json(200,runnerStatus());
      if(path==='/api/status'&&request.method==='GET'){const p=state.paper?.state??{};return json(200,{
        venue:'weex',live:live.state.status,reason:live.state.lastReason,busy:live.state.busy,
        balance:state.account?.availableMargin??null,positions:state.account?.positions??null,
        weexBooks:p.weexBookPairs??0,binanceBooks:p.binanceBookPairs??0,pairs:p.pairs??0,
        evaluated:p.evaluated??0,candidates:p.candidates??0,thresholdBps:p.thresholdBps??100,error:state.accountError??state.error,
        accountLastSuccessAt:state.account?.observedAt??null,recent:state.candidates.slice(0,8)});}
      if(path==='/api/snapshot'&&request.method==='GET'){
        const p=state.paper?.state??{};
        const result=executionSnapshot({venue:'WEEX',session:'weex',orders:await orders(),candidates:state.candidates,
          symbols:p.symbols??[],paper:{...p,lastBitbaseBookAt:p.lastWeexBookAt},live:live.state,account:state.account});
        Object.assign(result.sessions[0],{moveBps:p.thresholdBps??100,minGapBps:0,sides:['buy','sell']});
        return json(200,result);
      }
      if(path.startsWith('/api/price-window/')&&request.method==='GET'){
        const id=path.slice('/api/price-window/'.length);
        if(!/^[a-f0-9-]{36}$/i.test(id))return response.writeHead(404).end();
        try{return json(200,JSON.parse(await readFile(join(directory,'price-windows',id+'.json'),'utf8')))}
        catch{return response.writeHead(404).end()}
      }
      if(request.method==='POST'){
        if(request.headers.host!==new URL(origin).host||request.headers.origin!==origin)return json(403,{status:'Use the local WEEX dashboard'});
        const action=path==='/api/weex-runner'?request.headers['x-weex-action']:path==='/api/live'?url.searchParams.get('action'):path==='/api/threshold'?'set-gap':null;
        if(restarting||saving)return json(409,{status:'Wait for the current change to finish'});
        if(action==='restart-project'){response.once('finish',()=>void restart(true));return json(202,{status:'Restart queued'});}
        if(!state.ready)return json(409,{status:'Wait for the WEEX connection and account check'});
        if(['start','start-live'].includes(action)){await live.start();wanted=true;}
        else if(['stop','stop-live'].includes(action)){wanted=false;await live.stop({flatten:false});}
        else if(action==='restart-live'){response.once('finish',()=>void restart());return json(202,{status:'Restart queued'});}
        else if(action==='set-gap'){
          const value=Number(request.headers['x-lbank-gap-bps']??url.searchParams.get('bps'));
          if(!validJumpThreshold(value))return json(400,{status:'Enter a positive Binance jump threshold'});
          saving=true;try{await state.paper.setThreshold(value);await mkdir(directory,{recursive:true});await saveSchedule(join(directory,jumpThresholdFile),value);}finally{saving=false;}
        }else return json(400,{status:'Unsupported WEEX control'});
        return json(200,{ok:true,...runnerStatus()});
      }
      if(request.method!=='GET')return response.writeHead(405).end();
      if(path==='/')return response.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}).end(html);
      const asset=assets.get(path);if(asset)return response.writeHead(200,{'Content-Type':asset.type,'Cache-Control':'no-store'}).end(asset.body);
      return response.writeHead(404).end();
    }catch(error){return json(409,{status:error.message,error:error.message});}
  });
  return {server,state,live,bootWork,runnerStatus,async close(){closing=true;clearInterval(accountTimer);wanted=false;
    await live.stop({flatten:false});while(live.state.busy)await delay(100);state.paper?.stop();await state.feed?.close();await priceWindows.flush();await adapter.close();
    if(server.listening)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections()});}};
}

export async function runWeexDashboard(){
  const arg=process.argv.find(a=>a.startsWith('--port='));
  const dashboard=await createWeexDashboard({port:Number(arg?.slice(7)??process.env.WEEX_DASHBOARD_PORT??8795),directory:process.env.WEEX_RUNTIME_DIR??'journals/weex'});
  dashboard.server.listen(Number(arg?.slice(7)??process.env.WEEX_DASHBOARD_PORT??8795),'127.0.0.1',()=>{
    console.log('WEEX dashboard http://127.0.0.1:'+(arg?.slice(7)??process.env.WEEX_DASHBOARD_PORT??8795));
    if(process.connected)process.send('dashboard-listening',()=>process.disconnect());
  });
  if(process.argv.includes('--resume-live'))void dashboard.bootWork.then(async()=>{if(dashboard.state.ready)await dashboard.live.start()}).catch(error=>console.error('WEEX resume:',error.message));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await runWeexDashboard();
