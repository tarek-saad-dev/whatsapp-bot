'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {inspectCheckpoint}=require('../scripts/runtime-recovery-inventory');
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'drvo-synthetic-checkpoint-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'v6','testA'),{recursive:true});
  fs.mkdirSync(path.join(root,'v7','testB','v7-media-pending'),{recursive:true});
  const registry={version:1,accounts:{testA:{desiredState:'RUNNING',runtimeEngine:'BAILEYS_V6'},testB:{desiredState:'RUNNING',runtimeEngine:'BAILEYS_V7'}}};
  function save(){fs.writeFileSync(path.join(root,'registry.json'),JSON.stringify(registry));}
  save();
  // Intentionally fake values; no session credentials or network connections.
  const creds=JSON.stringify({registered:true,noiseKey:{fake:true},signedIdentityKey:{fake:true},signedPreKey:{fake:true}});
  for(const dir of ['v6/testA','v7/testB'])fs.writeFileSync(path.join(root,dir,'creds.json'),creds);
  fs.writeFileSync(path.join(root,'v7/testB','.owner.lock'),'synthetic lock');
  fs.writeFileSync(path.join(root,'v7/testB','v7-qr.png'),'synthetic qr');
  fs.writeFileSync(path.join(root,'v7/testB','v7-media-pending','payload'),'synthetic payload');
  return {root,registry,save};
}
test('offline checkpoint retains V6/V7 data and excludes only known ephemeral files',t=>{
  const {root}=fixture(t);const files=[];
  const report=inspectCheckpoint(root,rel=>files.push(rel));
  assert.equal(report.runningAccounts,2);assert.equal(report.accountsV6,1);assert.equal(report.accountsV7,1);
  assert.equal(report.excludedEphemeral,2);
  assert(files.includes('v7/testB/v7-media-pending/payload'));assert(files.includes('registry.json'));
  assert(!files.some(f=>f.endsWith('.owner.lock')||f.endsWith('v7-qr.png')));
});
test('missing, stopped and duplicate identity fail closed',t=>{
  const f=fixture(t);
  f.registry.accounts.testA.desiredState='STOPPED';f.save();
  assert.throws(()=>inspectCheckpoint(f.root),/STOPPED_ACCOUNT_REQUIRES_REVIEW/);
  f.registry.accounts.testA.desiredState='RUNNING';f.save();
  fs.mkdirSync(path.join(f.root,'v7','testA'));
  assert.throws(()=>inspectCheckpoint(f.root),/UNREGISTERED_OR_DUPLICATE_ACCOUNT/);
  fs.rmdirSync(path.join(f.root,'v7','testA'));
  fs.rmSync(path.join(f.root,'v6','testA'),{recursive:true});
  assert.throws(()=>inspectCheckpoint(f.root),/RUNNING_ACCOUNT_MISSING/);
});
test('rejects symlink, hardlink and incomplete credentials',t=>{
  const f=fixture(t);
  const dir=path.join(f.root,'v6','testA'),link=path.join(dir,'link');
  fs.symlinkSync('/etc/passwd',link);
  assert.throws(()=>inspectCheckpoint(f.root),/UNSAFE_ENTRY/);fs.unlinkSync(link);
  fs.linkSync(path.join(dir,'creds.json'),link);
  assert.throws(()=>inspectCheckpoint(f.root),/HARDLINK_UNSUPPORTED/);fs.unlinkSync(link);
  fs.writeFileSync(path.join(dir,'creds.json'),'{}');
  assert.throws(()=>inspectCheckpoint(f.root),/RUNNING_CREDENTIALS_INCOMPLETE/);
});
test('rejects unexpected checkpoint roots and malformed registry',t=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.root,'unexpected'),'synthetic');
  assert.throws(()=>inspectCheckpoint(f.root),/CHECKPOINT_LAYOUT/);
  fs.unlinkSync(path.join(f.root,'unexpected'));
  fs.writeFileSync(path.join(f.root,'registry.json'),'{}');
  assert.throws(()=>inspectCheckpoint(f.root),/INVALID_REGISTRY/);
});

test('preserves committed V7 outbound receipt metadata and rejects interrupted or unsafe queue',t=>{
  const {root}=fixture(t);
  const file=path.join(root,'v7','testB','v7-outbound-receipts.json');
  fs.writeFileSync(file,JSON.stringify({version:1,rows:[]}),{mode:0o600});
  const files=[];inspectCheckpoint(root,rel=>files.push(rel));
  assert(files.includes('v7/testB/v7-outbound-receipts.json'));
  fs.writeFileSync(file+'.pending','synthetic',{mode:0o600});
  assert.throws(()=>inspectCheckpoint(root),/RECEIPT_PENDING_REQUIRES_REVIEW/);
  fs.unlinkSync(file+'.pending');
  fs.chmodSync(file,0o644);
  assert.throws(()=>inspectCheckpoint(root),/RECEIPT_QUEUE_UNSAFE/);
  fs.chmodSync(file,0o600);fs.writeFileSync(file,'{"version":2,"rows":[]}');
  assert.throws(()=>inspectCheckpoint(root),/RECEIPT_QUEUE_INVALID/);
});
