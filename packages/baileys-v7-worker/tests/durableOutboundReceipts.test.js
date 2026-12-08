import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
