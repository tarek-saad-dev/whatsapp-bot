import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createServer} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createDeliveryEvidence} from '../src/deliveryEvidence.js';
import {createOutboundReceiptQueue,createReceiptReporter} from '../src/durableOutboundReceipts.js';
function fixture(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'drvo-receipt-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return path.join(dir,'queue.json');}
const now=()=>1700000000000;
const key={id:'exact',fromMe:true,remoteJid:'201001234567@s.whatsapp.net'};
const row=(id='exact')=>({providerMessageId:id,observedAt:new Date(now()).toISOString(),sentAt:now(),contactKey:key.remoteJid});
test('only matching positive receipt is captured, persists across restart, no content',t=>{
 const file=fixture(t),q=createOutboundReceiptQueue({file,now});
 const e=createDeliveryEvidence({now,onConfirmed:r=>q.capture(r)});
 e.setConnected(true);e.recordSent(key,key.remoteJid);
 assert.equal(e.recordUpdate(key,2),false);assert.equal(e.recordUpdate({...key,remoteJid:'201001234568@s.whatsapp.net'},3),false);
 assert.equal(q.stats().pending,0);assert.equal(e.recordUpdate(key,3),true);
 e.setConnected(false);
 const reopened=createOutboundReceiptQueue({file,now});
 assert.deepEqual(reopened.batch(()=>true),[row()]);assert.equal(fs.statSync(file).mode&0o777,0o600);
});
test('HTTP failures, wrong ACK and privacy exclusions retain pending; exact ACK removes only accepted',async t=>{
 const file=fixture(t),q=createOutboundReceiptQueue({file,now});q.capture(row());q.capture(row('later'));
 let time=now(),calls=0,reply=new Response('',{status:503}),allowed=false;
 const reporter=createReceiptReporter({queue:q,accountKey:'synthetic',baseUrl:'https://example.invalid',token:'fixture',now:()=>time,refreshPolicy:async()=>{},allowed:()=>allowed,fetchImpl:async(_url,opt)=>{
  calls++;const body=JSON.parse(opt.body);assert.equal(body.records.length,2);assert.equal('contactKey' in body.records[0],false);assert.equal('sentAt' in body.records[0],false);return reply;
 }});
 await reporter.flush();assert.equal(calls,0);allowed=true;await reporter.flush();assert.equal(q.stats().pending,2);
 time+=300000;reply=Response.json({acceptedIds:['not-sent']});await reporter.flush();assert.equal(q.stats().pending,2);
 time+=300000;reply=Response.json({acceptedIds:['later']});await reporter.flush();assert.deepEqual(createOutboundReceiptQueue({file,now}).batch(()=>true),[row()]);
});
test('corrupt queue fails closed and does not overwrite',t=>{
 const file=fixture(t);fs.writeFileSync(file,'broken',{mode:0o600});const q=createOutboundReceiptQueue({file,now});
 assert.equal(q.stats().healthy,false);assert.equal(q.capture(row()),false);assert.equal(fs.readFileSync(file,'utf8'),'broken');
});
test('expired receipt metadata is pruned, not retried',t=>{
 const file=fixture(t);let time=now();const q=createOutboundReceiptQueue({file,now:()=>time});q.capture(row());time+=7*86400_000;
 assert.deepEqual(q.batch(()=>true),[]);assert.equal(q.stats().expired,1);
});

test('unchanged ack skips snapshot rewrite, and duplicate recipient mismatch is rejected',t=>{
 const file=fixture(t),q=createOutboundReceiptQueue({file,now});q.capture(row());
 const before=fs.statSync(file);
 assert.equal(q.settle(q.batch(()=>true),[]),true);
 assert.equal(fs.statSync(file).ino,before.ino);
 assert.equal(q.capture({...row(),contactKey:'201001234568@s.whatsapp.net'}),false);
 assert.deepEqual(q.batch(()=>true),[row()]);
});
test('interrupted pending write blocks startup without touching either snapshot',t=>{
 const file=fixture(t);fs.writeFileSync(file+'.pending','fixture',{mode:0o600});
 const q=createOutboundReceiptQueue({file,now});
 assert.equal(q.stats().healthy,false);assert.equal(q.capture(row()),false);
 assert.equal(fs.readFileSync(file+'.pending','utf8'),'fixture');assert.equal(fs.existsSync(file),false);
});
test('receipt metadata TTL is maintained even without reporter token',async t=>{
 let time=now();const file=fixture(t),q=createOutboundReceiptQueue({file,now:()=>time});q.capture(row());
 const reporter=createReceiptReporter({queue:q,accountKey:'synthetic',baseUrl:'https://example.invalid',token:'',now:()=>time,refreshPolicy:async()=>{throw Error('unexpected');},allowed:()=>true,fetchImpl:async()=>{throw Error('unexpected');}});
 time+=7*86400_000;await reporter.flush();assert.equal(q.stats().expired,1);assert.equal(q.stats().pending,0);
});

test('actual reporter fetch over loopback HTTP preserves exact ACK and retries after lost response',async t=>{
 const file=fixture(t);let time=now(),accepted=new Set(),calls=0;
 const first=createOutboundReceiptQueue({file,now:()=>time});
 first.capture(row('exact'));first.capture(row('not-synced'));
 const server=createServer(async(req,res)=>{
  try{
   assert.equal(req.method,'POST');assert.equal(req.url,'/api/runtime/whatsapp/outbound-receipts');
   assert.equal(req.headers.authorization,'Bearer synthetic-wire-token');
   const chunks=[];let bytes=0;
   for await(const chunk of req){bytes+=chunk.length;if(bytes>65536){res.writeHead(413).end();return;}chunks.push(chunk);}
   const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
   assert.deepEqual(Object.keys(body).sort(),['accountKey','records']);assert.equal(body.accountKey,'synthetic');
   assert(body.records.length<=50);
   for(const r of body.records){assert.deepEqual(Object.keys(r).sort(),['observedAt','providerMessageId']);assert.equal(r.observedAt,row().observedAt);}
   calls++;
   // Simulate server committing the canonical proof before losing its response.
   for(const r of body.records)if(r.providerMessageId==='exact')accepted.add(r.providerMessageId);
   if(calls===1){req.socket.destroy();return;}
   res.writeHead(200,{'Content-Type':'application/json'});
   res.end(JSON.stringify({acceptedIds:body.records.filter(r=>accepted.has(r.providerMessageId)).map(r=>r.providerMessageId)}));
  }catch{res.writeHead(400).end();}
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 const opts={accountKey:'synthetic',baseUrl:'http://127.0.0.1:'+server.address().port,token:'synthetic-wire-token',now:()=>time,refreshPolicy:async()=>{},allowed:()=>true};
 await createReceiptReporter({...opts,queue:first}).flush();
 assert.equal(calls,1);assert.equal(first.stats().pending,2);assert.equal(accepted.size,1);
 const restarted=createOutboundReceiptQueue({file,now:()=>time});
 time+=300000;const reporter=createReceiptReporter({...opts,queue:restarted});
 await reporter.flush();assert.equal(calls,2);assert.equal(reporter.stats().lastHttpStatus,200);
 assert.deepEqual(createOutboundReceiptQueue({file,now:()=>time}).batch(()=>true),[row('not-synced')]);
 accepted.add('not-synced');time+=30000;await reporter.flush();assert.equal(calls,3);assert.equal(restarted.stats().pending,0);
});
