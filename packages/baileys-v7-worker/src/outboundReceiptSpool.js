import fs from 'node:fs';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const {writeAtomicFile}=require('../../../services/drvowa/atomicWrite.js');
const TTL=7*86400_000, LIMIT=1024, FILE_LIMIT=512*1024;
// Only one worker owns this private account path. This queue is diagnostic
// metadata, not a message outbox: it NEVER resends customer messages.
export function createOutboundReceiptSpool(file,{now=Date.now,write=writeAtomicFile,maxEntries=LIMIT}={}){
 if(!Number.isInteger(maxEntries)||maxEntries<1||maxEntries>LIMIT)throw Error('RECEIPT_QUEUE_LIMIT');
 let records=new Map();
 let dropped=0, cursor=0;
 const valid=r=>r&&typeof r.providerMessageId==='string'&&r.providerMessageId.length>0&&r.providerMessageId.length<=256&&typeof r.observedAt==='string'&&Number.isFinite(Date.parse(r.observedAt));
 try{
  if(fs.statSync(file).size>FILE_LIMIT)throw Error('RECEIPT_FILE_OVERSIZED');
  const data=JSON.parse(fs.readFileSync(file,'utf8'));
  if(data.version!==1||!Array.isArray(data.records)||data.records.length>LIMIT||data.records.some(r=>!valid(r)))throw Error('RECEIPT_FILE_INVALID');
  records=new Map(data.records.map(r=>[r.providerMessageId,{providerMessageId:r.providerMessageId,observedAt:r.observedAt}]));
  if(records.size>maxEntries)throw Error('RECEIPT_QUEUE_LIMIT');
 }catch(err){if(err?.code!=='ENOENT')throw err;}
 function persist(next){
  // Update memory only after successful atomic write. No message contents/JIDs.
  const payload=JSON.stringify({version:1,records:[...next.values()]});
  if(Buffer.byteLength(payload)>FILE_LIMIT)throw Error('RECEIPT_FILE_OVERSIZED');
  write(file,payload);records=next;
 }
 function expire(next){
  let expired=0;
  for(const [id,r] of next)if(Date.parse(r.observedAt)<now()-TTL){next.delete(id);expired++;}
  return expired;
 }
 function sweep(){const next=new Map(records),n=expire(next);if(n){persist(next);dropped+=n;}return n;}
 function capture(record){
  if(!valid(record)||Date.parse(record.observedAt)>now()+60_000||Date.parse(record.observedAt)<now()-TTL)return false;
  if(records.has(record.providerMessageId))return true;
  const next=new Map(records),n=expire(next);
  if(next.size>=maxEntries){dropped++;return false;}
  next.set(record.providerMessageId,{providerMessageId:record.providerMessageId,observedAt:record.observedAt});
  persist(next);dropped+=n;return true;
 }
 function list(){
  sweep();
  const rows=[...records.values()];
  if(!rows.length){cursor=0;return [];}
  // A receipt may precede canonical message ingest, or refer to an expired/
  // private message. Never let one missing batch starve later valid receipts.
  const start=cursor%rows.length,n=Math.min(50,rows.length);
  const batch=Array.from({length:n},(_,i)=>({...rows[(start+i)%rows.length]}));
  cursor=(start+n)%rows.length;
  return batch;
 }
 function acknowledge(ids,sent){
  // Only delete receipts that were in this particular transmitted batch.
  const allowed=new Set(sent.map(r=>r.providerMessageId)),next=new Map(records);
  for(const id of ids)if(allowed.has(id))next.delete(id);
  if(next.size!==records.size)persist(next);
 }
 return {capture,list,acknowledge,stats:()=>({pending:records.size,dropped})};
}
