// Bounded, single-writer per-account queue. Only positive recipient-matched
// evidence enters from deliveryEvidence. No message content, auth keys or send API.
import fs from 'node:fs';
import path from 'node:path';
const MAX=512, MAX_BYTES=512*1024, TTL=7*86400_000;
const validId=id=>typeof id==='string'&&id.length>0&&id.length<=256;
function valid(row){
 return row&&validId(row.providerMessageId)&&typeof row.observedAt==='string'&&Number.isFinite(Date.parse(row.observedAt))&&
  Number.isSafeInteger(row.sentAt)&&row.sentAt>=0&&row.sentAt<=Date.parse(row.observedAt)&&
  typeof row.contactKey==='string'&&/^[1-9]\d{7,14}@s\.whatsapp\.net$/.test(row.contactKey);
}
export function createOutboundReceiptQueue({file,now=Date.now}){
 let rows=[],healthy=true,failures=0,expired=0;
 function syncDir(){const fd=fs.openSync(path.dirname(file),fs.constants.O_RDONLY);try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
 try{
  if(!path.isAbsolute(file))throw Error('QUEUE_PATH');
  const parent=fs.lstatSync(path.dirname(file));
  if(!parent.isDirectory()||parent.isSymbolicLink())throw Error('QUEUE_PATH');
  // Interrupted atomic write is ambiguous even when no committed file exists.
  try{fs.lstatSync(file+'.pending');throw Error('QUEUE_PENDING_REVIEW');}catch(e){if(e?.code!=='ENOENT')throw e;}
  let fd;
  try{
   fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
   const st=fs.fstatSync(fd);
   if(!st.isFile()||st.nlink!==1||st.size>MAX_BYTES||(st.mode&0o077)!==0)throw Error('QUEUE_FILE');
   const body=JSON.parse(fs.readFileSync(fd,'utf8'));
   if(body.version!==1||!Array.isArray(body.rows)||body.rows.length>MAX||!body.rows.every(valid)||new Set(body.rows.map(x=>x.providerMessageId)).size!==body.rows.length)throw Error('QUEUE_SHAPE');
   rows=body.rows.map(x=>({providerMessageId:x.providerMessageId,observedAt:x.observedAt,sentAt:x.sentAt,contactKey:x.contactKey}));
  }catch(e){if(e?.code!=='ENOENT')throw e;}finally{if(fd!==undefined)fs.closeSync(fd);}
 }catch{healthy=false;failures++;}
 function commit(next){
  if(!healthy)return false;
  const tmp=file+'.pending';let fd,created=false;
  try{
   const body=JSON.stringify({version:1,rows:next});
   if(Buffer.byteLength(body)>MAX_BYTES)throw Error('QUEUE_CAPACITY');
   fd=fs.openSync(tmp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);created=true;
   fs.writeFileSync(fd,body);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
   fs.renameSync(tmp,file);created=false;syncDir();rows=next;return true;
  }catch{healthy=false;failures++;return false;}
  finally{if(fd!==undefined)try{fs.closeSync(fd);}catch{}if(created)try{fs.unlinkSync(tmp);}catch{}}
 }
 function prune(){
  const t=now(),next=rows.filter(x=>Date.parse(x.observedAt)>t-TTL);
  if(next.length===rows.length)return true;
  const count=rows.length-next.length;if(!commit(next))return false;expired+=count;return true;
 }
 return {
  capture(row){
   if(!healthy||!valid(row)||Date.parse(row.observedAt)>now()+60_000||Date.parse(row.observedAt)<=now()-TTL){failures++;return false;}
   if(!prune())return false;
   const old=rows.find(x=>x.providerMessageId===row.providerMessageId);
   if(old){if(old.contactKey!==row.contactKey){failures++;return false;}return true;}
   if(rows.length>=MAX){failures++;return false;}
   return commit([...rows,{providerMessageId:row.providerMessageId,observedAt:row.observedAt,sentAt:row.sentAt,contactKey:row.contactKey}]);
  },
  maintain(){return healthy&&prune();},
  batch(allowed){if(!healthy||!prune())return [];return rows.filter(allowed).slice(0,50);},
  settle(batch,accepted){
   const sent=new Set(batch.map(x=>x.providerMessageId)),acked=new Set(accepted);
   if([...acked].some(id=>!sent.has(id)))return false;
   // Unaccepted rows rotate to the tail so missing canonical rows cannot starve later receipts.
   const next=[...rows.filter(x=>!sent.has(x.providerMessageId)),...rows.filter(x=>sent.has(x.providerMessageId)&&!acked.has(x.providerMessageId))];
   // An unchanged empty/partial acknowledgement must not fsync the same snapshot.
   if(next.length===rows.length&&next.every((row,i)=>row===rows[i]))return healthy;
   return commit(next);
  },
  stats:()=>({enabled:true,healthy,pending:rows.length,captureFailures:failures,expired})
 };
}
async function readResponse(response){
 const reader=response.body?.getReader();if(!reader)throw Error('RECEIPT_RESPONSE');
 const chunks=[];let bytes=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>65536){await reader.cancel();throw Error('RECEIPT_RESPONSE');}chunks.push(Buffer.from(value));}
 return JSON.parse(Buffer.concat(chunks).toString('utf8'));}finally{reader.releaseLock();}
}
export function createReceiptReporter({queue,accountKey,baseUrl,token,refreshPolicy,allowed,fetchImpl=globalThis.fetch,now=Date.now}){
 let busy=false,failures=0,nextAt=0,lastStatus=null;
 async function flush(){
  if(busy||!queue.stats().healthy)return;
  busy=true;
  try{
   // Expire receipt metadata even if reporting is unavailable or rate limited.
   if(!queue.maintain()||!token||!accountKey||!queue.stats().pending||now()<nextAt)return;
   await refreshPolicy();
   const batch=queue.batch(allowed);
   if(!batch.length)return;
   const response=await fetchImpl(String(baseUrl).replace(/\/+$/,'')+'/api/runtime/whatsapp/outbound-receipts',{
    method:'POST',redirect:'error',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:JSON.stringify({accountKey,records:batch.map(({providerMessageId,observedAt})=>({providerMessageId,observedAt}))}),signal:AbortSignal.timeout(8000)
   });
   lastStatus=response.status;
   if(!response.ok){await response.body?.cancel();throw Error('RECEIPT_HTTP');}
   const body=await readResponse(response);
   if(!Array.isArray(body?.acceptedIds)||body.acceptedIds.length>batch.length||!body.acceptedIds.every(validId)||new Set(body.acceptedIds).size!==body.acceptedIds.length||!queue.settle(batch,body.acceptedIds))throw Error('RECEIPT_ACK');
   failures=0;nextAt=now()+30_000;
  }catch{failures=Math.min(failures+1,10);nextAt=now()+Math.min(300_000,30_000*2**Math.min(failures-1,4));}
  finally{busy=false;}
 }
 return {flush,stats:()=>({reportFailures:failures,lastHttpStatus:lastStatus})};
}
