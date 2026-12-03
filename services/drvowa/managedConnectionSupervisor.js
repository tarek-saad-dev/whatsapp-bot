'use strict';
// One bounded process-wide timer; no new service, no credentials or DB writes.
function createManagedConnectionSupervisor({manager,registry,logger=console,now=Date.now,intervalMs=30_000,maxPerTick=2}={}){
 let timer=null,busy=false,cursor=0,stopped=false;
 const retry=new Map();
 async function tick(){
  if(stopped||busy)return;
  busy=true;
  try{
   const entries=registry.listRunningEntries();
   const active=new Set(entries.map(e=>e.accountKey));
   for(const key of retry.keys())if(!active.has(key))retry.delete(key);
   if(!entries.length)return;
   let attempted=0,visited=0;
   for(let i=0;i<entries.length&&attempted<maxPerTick&&!stopped;i++){
    visited++;const index=(cursor+i)%entries.length;const key=entries[index].accountKey;
    const status=manager.status(key);
    if(status.ready){retry.delete(key);continue;}
    if(status.qrAvailable||status.state==='LOGGED_OUT')continue;
    // No account entry after a failed boot: allow one bounded restore attempt.
    if(status.recoveryEligible!==true && status.state!=='STOPPED')continue;
    const prev=retry.get(key);if(prev&&now()<prev.next)continue;
    attempted++;
    const count=(prev?.count||0)+1;
    retry.set(key,{count,next:now()+Math.min(900_000,120_000*2**Math.min(count-1,3))});
    try{const recovered=await manager.recoverConnection(key);if(recovered)logger.info('[drvowa-supervisor] recovery_attempt',{accountKey:key,attempt:count});}
    catch(err){logger.warn('[drvowa-supervisor] recovery_failed',{accountKey:key,code:err?.code||'RECOVERY_FAILED'});}
   }
   cursor=(cursor+Math.max(1,visited))%entries.length;
  }catch(err){logger.warn('[drvowa-supervisor] scan_failed',{code:err?.code||'SCAN_FAILED'});}
  finally{busy=false;}
 }
 function start(){if(timer)return;stopped=false;timer=setInterval(()=>void tick(),intervalMs);timer.unref?.();}
 function stop(){stopped=true;if(timer)clearInterval(timer);timer=null;}
 return {start,stop,tick};
}
module.exports={createManagedConnectionSupervisor};
