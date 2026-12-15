import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {cp,mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {ExperimentProfiles,writeState} from '../live/experiment-profiles.mjs';

test('dashboard applies all profiles through runner acknowledgement without replacing the running process',async()=>{
 const root=await mkdtemp(join(tmpdir(),'live-profile-api-')),runtime=join(root,'runtime');
 const socket=createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');const port=socket.address().port;await new Promise(r=>socket.close(r));
 const origin='http://127.0.0.1:'+port,url=origin+'/api/lbank-runner';let child;
 const get=()=>fetch(url).then(r=>r.json());
 const post=(action,body,source=origin)=>fetch(url,{method:'POST',headers:{Origin:source,'X-LBank-Action':action,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const wait=async fn=>{for(let i=0;i<200;i++){try{const value=await fn();if(value)return value}catch{}await new Promise(r=>setTimeout(r,25))}throw Error('Fixture timed out')};
 try{
  await cp(new URL('../',import.meta.url),join(root,'src'),{recursive:true,filter:p=>!p.endsWith('.test.mjs')});
  await mkdir(runtime);await mkdir(join(root,'scripts'));
  const enabled={version:1,enabled:true,tradingMode:'B',hunterVariation:1},manual={...enabled,enabled:false};
  const budget=new ExperimentProfiles(enabled,join(runtime,'experiment-profile-state.json'));for(let i=0;i<12;i++)budget.reserve(Date.now());writeState(join(runtime,'experiment-profile.json'),manual);
  await writeFile(join(root,'scripts/run-lbank-cycle.mjs'),`
   import{existsSync,writeFileSync}from'node:fs';
   import{readProfile,ExperimentProfiles,applyLiveProfile,writeState}from'../src/live/experiment-profiles.mjs';
   process.chdir(process.env.LBANK_RUNTIME_DIR);
   let e=new ExperimentProfiles(readProfile('experiment-profile.json'),'experiment-profile-state.json');
   writeFileSync('runner-pid',String(process.pid));
   const timer=setInterval(()=>{if(existsSync('ready')){clearInterval(timer);process.send('running')}},20);
   process.on('disconnect',()=>process.exit(0));
   process.on('message',m=>{if(m==='drain')process.exit(0);if(m?.type!=='lbank-controls')return;
    try{if(existsSync('reject'))throw Error('fixture rejection');
     if(m.action==='set-experiment-profile')e=applyLiveProfile(e,m.profile,'experiment-profile.json');
     else if(m.action==='reset-hunter-usage')e.resetUsage();
     else if(m.action==='set-entry-schedule')writeState('entry-hours-schedule.json',m.schedule);
     else throw Error('unknown fixture action');
     process.send({type:'lbank-controls-result',id:m.id,status:null});
    }catch{process.send({type:'lbank-controls-result',id:m.id,status:'Change not applied'})}
   });
  `);
  child=spawn(process.execPath,['src/dashboard/dashboard.mjs',String(port)],{cwd:root,windowsHide:true,stdio:['ignore','ignore','inherit'],env:{...process.env, LBANK_PRESET: 'default', DASHBOARD_ALLOW_LBANK_START:'1',LBANK_WEB_SIGNING_KEY_B64:'offline-fixture',LBANK_RUNTIME_DIR:runtime,DASHBOARD_JOURNAL_DIR:runtime}});
  await wait(get);assert.equal((await post('start-live')).status,202);
  assert.equal((await post('set-experiment-profile',enabled)).status,409);
  await writeFile(join(runtime,'ready'),'1');await wait(async()=> (await get()).canStop);
  const initial=await get(),pid=await readFile(join(runtime,'runner-pid'),'utf8');
  assert.equal(initial.canSetExperimentLive,true);assert.equal(initial.canSetExperiment,true);
  assert.equal((await post('reset-hunter-usage')).status,409);
  assert.equal((await post('set-experiment-profile',enabled,'http://other.invalid')).status,403);
  assert.equal((await post('set-experiment-profile',{...enabled,tradingMode:'X'})).status,400);
  for(const profile of [enabled,{...enabled,tradingMode:'C',hunterVariation:3},{...enabled,tradingMode:'A',hunterVariation:4},manual]){
   assert.equal((await post('set-experiment-profile',profile)).status,200);
   const current=await get();assert.deepEqual(current.experimentProfile,profile);assert.equal(current.instance,initial.instance);assert.equal(current.canStop,true);
   assert.equal(await readFile(join(runtime,'runner-pid'),'utf8'),pid);
   assert.equal(JSON.parse(await readFile(join(runtime,'experiment-profile-state.json'))).sends.length,12);
   if(profile.enabled){
    assert.equal((await post('reset-hunter-usage')).status,200);
    const state=JSON.parse(await readFile(join(runtime,'experiment-profile-state.json')));
    assert.equal(state.plan.variation,profile.hunterVariation);
    assert.equal(state.plan.processed.length,1);
    assert.equal(state.plan.usedBase,undefined);
    assert.equal(state.sends.length,12);
    assert.equal(await readFile(join(runtime,'runner-pid'),'utf8'),pid);
   }
  }
  assert.equal((await post('set-entry-schedule',{version:1,timeZone:'UTC',ranges:[]})).status,200);
  await writeFile(join(runtime,'reject'),'1');
  assert.equal((await post('set-experiment-profile',enabled)).status,409);
  assert.deepEqual((await get()).experimentProfile,manual);
 }finally{if(child){const exited=once(child,'exit');child.kill();await exited}await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100})}
});
