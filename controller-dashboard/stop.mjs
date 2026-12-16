// Executed on the controller over SSH. The Mac never receives provider credentials.
export async function stopVps({label,target,file,action}, {bots,remote,cloud,hash,wait}) {
 const matches=bots.filter(b=>b.comparisonLabel===label&&b.serverId&&!['terminated','destroyed'].includes(b.state));
 const b=matches[0];
 if(matches.length!==1||hash(b.serverId)!==target||!['bot','server'].includes(action))return 'changed';
 const status=()=>remote(b,'status');
 const journal=async()=> (await remote(b,'ssh-run',{script:"$ErrorActionPreference='Stop'; Set-Location C:/gapbot; (Get-ChildItem journals/lbank-cycle/live-multi-orders-*.jsonl | Sort-Object Name | Select-Object -Last 1).Name"})).trim();
 const power=async()=> (await cloud.serverDetails(b.serverId)).power;
 if(action==='server'){
  const state=await power();
  if(state==='off')return 'off';
  if(state!=='on')return 'unknown';
 }
 let s=await status();
 if(await journal()!==file)return 'changed';
 if(s.runnerAlive===true){
  if(!(await remote(b,'halt-drain')).drainSent)return 'unknown';
  const deadline=Date.now()+180000;
  while(s.runnerAlive&&Date.now()<deadline){
   await wait(3000);
   s=await status();
  }
 }
 if(s.runnerAlive!==false)return 'unknown';
 const verified=s=>s.runnerAlive===false&&s.summary?.journal===file&&
   s.summary.finalAccount?.flat===true&&s.summary.finalAccount.openOrderCount===0;
 if(!verified(s))return 'unverified';
 if(action==='bot')return 'stopped';
 if(await journal()!==file||!verified(await status()))return 'changed';
 await cloud.powerOff(b.serverId);
 for(let n=0;n<10;n++){
  if(await power()==='off')return 'off';
  await wait(3000);
 }
 return 'powerUnknown';
}
