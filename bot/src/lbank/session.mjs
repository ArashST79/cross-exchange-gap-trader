import {CDP,findPage} from './cdp.mjs';
// Shared setup promise also handles concurrent callers; failed requests are NEVER retried.
export function createSession({discover=()=>findPage('lbank'),connect=async t=>new CDP(t.webSocketDebuggerUrl).connect(),onConnect=async()=>{}}={}) {
 let client=null,opening=null,generation=0;
 async function warm(){
  if(client?.connected)return client;
  if(opening)return opening;
  const version=generation;
  opening=(async()=>{
   const target=await discover();if(!target)throw new Error('No LBank tab found');
   const c=await connect(target);
   try {await onConnect(c);if(version!==generation)throw new Error('Session closed during setup');client=c;return c;}catch(e){c.close();throw e;}
  })();
  try{return await opening;}finally{opening=null;}
 }
 return {warm,async run(fn){const c=await warm();return fn(c);},close(){generation++;client?.close();client=null;}};
}
