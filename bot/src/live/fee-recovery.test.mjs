import test from 'node:test';
import assert from 'node:assert/strict';
import {phaseFor,reachedPhase,canAdvance} from './fee-recovery.mjs';
const plan = {account:'a'.repeat(64), initial:20,stage:0};
test('two fixed cycles with overshoot, exact boundaries and terminal state',()=>{
 for(const [stage,preset,target,balance] of [[0,'fee',10,9.9],[1,'kharaki',20,20.3],[2,'fee',10,10],[3,'kharaki',20,20]]){
  const phase=phaseFor({...plan,stage});
  assert.deepEqual([phase.preset,phase.target],[preset,target]);
  assert.equal(reachedPhase(phase,15),false);
  assert.ok(canAdvance(phase,{stage,verified:true,success:true,balance,flat:true,openOrders:0}));
 }
 assert.equal(phaseFor({...plan,stage:4}),null);
});
test('missing balance, external stop and unresolved exposure cannot advance',()=>{
 const phase=phaseFor(plan);
 for(const override of [{balance:0},{balance:NaN},{balance:null},{balance:10.00000001},{stage:2},{verified:false},{success:false},{flat:false},{openOrders:1}]){
  assert.equal(canAdvance(phase,{stage:0,verified:true,success:true,balance:10,flat:true,openOrders:0,...override}),false);
 }
 for(const change of [{initial:0},{account:''},{stage:5},{stage:-1}])assert.throws(()=>phaseFor({...plan,...change}));
});

import { mkdtemp, readFile, writeFile, mkdir, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
test('supervisor resumes at the saved stage and never starts a fifth child',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'recovery-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 await mkdir(join(dir,'live'));
 for(const name of ['fee-recovery','lock','random-schedule'])
   await copyFile(new URL('./'+name+'.mjs',import.meta.url),join(dir,'live',name+'.mjs'));
 const file=join(dir,'plan.json');
 await writeFile(file,JSON.stringify(plan));
 await writeFile(join(dir,'run-lbank-cycle.mjs'),`
 import {appendFileSync,existsSync} from 'node:fs';
 const phase=JSON.parse(process.env.LBANK_PLAN_PHASE);
 const trace=new URL('./trace',import.meta.url);
 process.once('message',msg=>{
   const paused=phase.stage===1 && !existsSync(new URL('./resume',import.meta.url));
   appendFileSync(trace,process.env.LBANK_PRESET+' ');
   process.send({type:'phase-result',stage:phase.stage,success:true,flat:true,openOrders:0,
     verified:msg==='phase-start'&&!paused,balance:phase.target},()=>process.disconnect());
 });
 process.send('phase-ready');`);
 const {runPlan}=await import(pathToFileURL(join(dir,'live','fee-recovery.mjs')));
 await runPlan(file);
 assert.equal(JSON.parse(await readFile(file)).stage,1);
 await writeFile(join(dir,'resume'),'');
 await runPlan(file);
 await runPlan(file);
 assert.equal(JSON.parse(await readFile(file)).stage,4);
 assert.equal(await readFile(join(dir,'trace'),'utf8'),'fee kharaki kharaki fee kharaki ');
});
