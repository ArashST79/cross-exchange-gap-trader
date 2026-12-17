let initialSetup=true;
const form=document.getElementById('asterAgentForm'),label=document.getElementById('asterAgentStatus');
async function refresh(){try{const s=await(await fetch('/api/aster-setup',{cache:'no-store'})).json();
  document.getElementById('asterAccountBadge').textContent=s.configured?s.connection:'Setup needed';
  if(initialSetup&&s.configured)document.getElementById('asterAccountSetup').open=false;initialSetup=false;
  label.textContent=s.configured?'Local Agent configured · '+s.signer+' · '+s.connection:s.error||'Connect your wallet on Aster, authorize a Pro API Agent, then save that Agent here.';
  form.querySelector('button').disabled=s.locked;
}catch{label.textContent='Aster dashboard connection unavailable'}}
form.addEventListener('submit',async e=>{e.preventDefault();const button=form.querySelector('button');button.disabled=true;
  try{const response=await fetch('/api/aster-setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({user:form.user.value.trim(),signer:form.signer.value.trim(),privateKey:form.agentKey.value.trim()})});
    const data=await response.json();form.agentKey.value='';if(!response.ok)throw Error(data.error||'Could not save Agent');await refresh();
  }catch(error){label.textContent=error.message}finally{button.disabled=false}});
setInterval(refresh,5000);void refresh();
