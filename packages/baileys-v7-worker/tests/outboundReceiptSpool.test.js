import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createOutboundReceiptSpool} from '../src/outboundReceiptSpool.js';
test('persist exact receipt across restart; acknowledge only transmitted IDs; no content stored',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'drvo-receipt-'));
 try{
  const file=path.join(dir,'receipts.json'),at=new Date().toISOString();
  let q=createOutboundReceiptSpool(file);
  assert.equal(q.capture({providerMessageId:'a',observedAt:at,text:'not stored'}),true);
  q.capture({providerMessageId:'b',observedAt:at});
  q=createOutboundReceiptSpool(file);const batch=q.list();assert.equal(batch.length,2);assert.equal(fs.readFileSync(file,'utf8').includes('not stored'),false);
  q.capture({providerMessageId:'c',observedAt:at});q.acknowledge(['a','c','unknown'],batch);
  assert.deepEqual(q.list().map(r=>r.providerMessageId),['b','c']);
  assert.deepEqual(createOutboundReceiptSpool(file).list().map(r=>r.providerMessageId),['b','c']);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('bounded queue, expiry and failed write preserve prior proof',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'drvo-receipt-'));
 try{
  const file=path.join(dir,'receipts.json');let now=Date.now();const at=new Date(now).toISOString();
  const q=createOutboundReceiptSpool(file,{now:()=>now,maxEntries:1});
  q.capture({providerMessageId:'a',observedAt:at});assert.equal(q.capture({providerMessageId:'b',observedAt:at}),false);
  const failing=createOutboundReceiptSpool(file,{now:()=>now,write:()=>{throw Error('disk');}});
  assert.throws(()=>failing.acknowledge(['a'],failing.list()));assert.equal(failing.list().length,1);
  now+=8*86400_000;assert.deepEqual(q.list(),[]);assert.equal(q.stats().pending,0);
  assert.equal(q.capture({providerMessageId:'new',observedAt:new Date(now).toISOString()}),true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('unacknowledged receipts cannot block later receipts',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'drvo-receipt-'));
 try{const q=createOutboundReceiptSpool(path.join(dir,'receipts.json'));const observedAt=new Date().toISOString();for(let i=0;i<51;i++)q.capture({providerMessageId:String(i),observedAt});const first=q.list(),second=q.list();assert.equal(first.length,50);assert.equal(first.some(r=>r.providerMessageId==='50'),false);assert.equal(second.some(r=>r.providerMessageId==='50'),true);q.acknowledge(['50'],second);assert.equal(q.stats().pending,50);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});
