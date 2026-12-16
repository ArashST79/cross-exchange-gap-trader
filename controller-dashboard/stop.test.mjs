import {test} from 'node:test';
import assert from 'node:assert/strict';
import {stopVps} from './stop.mjs';
for(const [name,action,result,drains,powers] of [
 ['bot only','bot','stopped',1,0],['power off','server','off',1,1],
 ['already stopped','server','off',0,1],['wrong journal','server','unverified',1,0],
 ['open order','server','unverified',1,0],['open position','server','unverified',1,0],
 ['new run','server','changed',0,0],['duplicate','server','changed',0,0],
 ['replacement','server','changed',0,0],['restarted','server','changed',1,0],
 ['invalid','delete','changed',0,0],['already off','server','off',0,0]
]){
 test(name,async()=>{
  const bot={serverId:'abc',comparisonLabel:'A'};
  let d=0,p=0,checks=0;
  const cloud={serverDetails:async()=>({power:p||name==='already off'?'off':'on'}),
   powerOff:async id=>{assert.equal(id,'abc');p++}};
  const remote=async(b,cmd)=>{
   assert.equal(b,bot);
   if(cmd==='ssh-run')return name==='new run'?'other':'file';
   if(cmd==='halt-drain'){d++;return {drainSent:true}}
   assert.equal(cmd,'status'); checks++;
   return {runnerAlive:(!d&&name!=='already stopped')||(name==='restarted'&&checks>2),
    summary:{journal:name==='wrong journal'?'old':'file',finalAccount:{flat:name!=='open position',openOrderCount:name==='open order'?1:0}}};
  };
  const out=await stopVps({label:'A',target:name==='replacement'?'xyz':'abc',file:'file',action},
   {bots:name==='duplicate'?[bot,bot]:[bot],remote,cloud,hash:x=>x,wait:async()=>{}});
  assert.deepEqual([out,d,p],[result,drains,powers]);
 });
}
