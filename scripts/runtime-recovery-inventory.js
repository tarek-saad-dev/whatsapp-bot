'use strict';
// Offline recovery-checkpoint validation only. Never start a socket, mutate auth,
// expose identifiers, or use this against a mutable live runtime directory.
const fs = require('node:fs');
const path = require('node:path');
const { validateAccountKey } = require('../services/drvowa/accountKey');
const MAX_FILES = 250000;
const MAX_REGISTRY = 4 * 1024 * 1024;
const MAX_CREDS = 4 * 1024 * 1024;
const EXCLUDED = new Set(['.owner.lock', 'v7-qr.png']);
function assert(ok, code) { if (!ok) throw Object.assign(new Error(code), { code }); }
function inspectCheckpoint(root, onEntry = () => {}) {
  assert(path.isAbsolute(root) && root !== '/' && fs.realpathSync(root) === root, 'INVALID_CHECKPOINT');
  const rootStat=fs.lstatSync(root);
  assert(rootStat.isDirectory() && !rootStat.isSymbolicLink(), 'INVALID_CHECKPOINT');
  const result={accountsV6:0,accountsV7:0,runningAccounts:0,stoppedAccounts:0,files:0,bytes:0,excludedEphemeral:0,entries:0};
  function stat(rel) {
    const s=fs.lstatSync(path.join(root,rel));
    assert(!s.isSymbolicLink()&&s.dev===rootStat.dev&&(s.isDirectory()||s.isFile()),'UNSAFE_ENTRY');
    if(s.isFile())assert(s.nlink===1,'HARDLINK_UNSUPPORTED');
    return s;
  }
  function json(rel,limit) {
    const s=stat(rel);
    assert(s.isFile()&&s.size>0&&s.size<=limit,'INVALID_JSON_SIZE');
    const fd=fs.openSync(path.join(root,rel),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try{
      const b=Buffer.alloc(s.size+1);let n=0;
      while(n<b.length){const k=fs.readSync(fd,b,n,b.length-n,null);if(!k)break;n+=k;}
      assert(n===s.size,'CHECKPOINT_CHANGED');
      return JSON.parse(b.subarray(0,n).toString('utf8'));
    }finally{fs.closeSync(fd);}
  }
  function safeName(name) {
    assert(name!=='.'&&name!=='..'&&name.length<=255&&!/[\u0000-\u001f\u007f\\/]/.test(name),'UNSAFE_NAME');
  }
  function entries(rel,visit) {
    const dir=fs.opendirSync(path.join(root,rel));
    try{let e;while((e=dir.readSync())!==null){
      safeName(e.name);result.entries++;
      assert(result.entries<=MAX_FILES,'CHECKPOINT_LIMIT');
      visit(e.name,rel?rel+'/'+e.name:e.name);
    }}finally{dir.closeSync();}
  }
  const top=new Set();
  entries('',(name,rel)=>{stat(rel);top.add(name);});
  assert(top.size===3&&['v6','v7','registry.json'].every(x=>top.has(x)),'CHECKPOINT_LAYOUT');
  const registry=json('registry.json',MAX_REGISTRY);
  assert(registry&&registry.version===1&&registry.accounts&&typeof registry.accounts==='object'&&!Array.isArray(registry.accounts),'INVALID_REGISTRY');
  const registered=new Map();
  for(const [key,entry] of Object.entries(registry.accounts)){
    assert(validateAccountKey(key).ok&&key===key.trim()&&entry&&['RUNNING','STOPPED'].includes(entry.desiredState)&&['BAILEYS_V6','BAILEYS_V7'].includes(entry.runtimeEngine),'INVALID_REGISTRY_ENTRY');
    registered.set(key,entry);
    if(entry.desiredState==='RUNNING')result.runningAccounts++;else result.stoppedAccounts++;
  }
  function include(rel,s){
    if(s.isFile()){
      result.files++;result.bytes+=s.size;
      assert(Number.isSafeInteger(result.bytes),'CHECKPOINT_SIZE_LIMIT');
    }
    onEntry(rel);
  }
  include('registry.json',stat('registry.json'));
  const found=new Set();
  function walk(rel,depth){
    assert(depth<=12,'CHECKPOINT_DEPTH_LIMIT');
    const s=stat(rel);
    include(rel,s);
    if(s.isDirectory())entries(rel,(name,child)=>{
      const childStat=stat(child);
      // Only account-root known ephemeral files; nested content is preserved.
      if(depth===0&&EXCLUDED.has(name)){
        assert(childStat.isFile(),'UNSAFE_EPHEMERAL');
        result.excludedEphemeral++;return;
      }
      // A frozen checkpoint must not normalize an interrupted receipt queue write.
      // Preserve the committed queue; never silently discard its pending snapshot.
      if(depth===0&&rel.startsWith('v7/')){
        assert(name!=='v7-outbound-receipts.json.pending','RECEIPT_PENDING_REQUIRES_REVIEW');
        if(name==='v7-outbound-receipts.json'){
          assert(childStat.isFile()&&childStat.size>0&&childStat.size<=512*1024&&(childStat.mode&0o077)===0,'RECEIPT_QUEUE_UNSAFE');
          const queue=json(child,512*1024);
          assert(queue&&queue.version===1&&Array.isArray(queue.rows)&&queue.rows.length<=512,'RECEIPT_QUEUE_INVALID');
        }
      }
      walk(child,depth+1);
    });
  }
  for(const [dir,engine] of [['v6','BAILEYS_V6'],['v7','BAILEYS_V7']]){
    const s=stat(dir);assert(s.isDirectory(),'ENGINE_ROOT_INVALID');include(dir,s);
    entries(dir,(key,rel)=>{
      const r=registered.get(key);
      assert(validateAccountKey(key).ok&&key===key.trim()&&stat(rel).isDirectory(),'INVALID_ACCOUNT_DIRECTORY');
      // Stale or unregistered credentials could resurrect deleted identities.
      assert(r&&r.runtimeEngine===engine&&!found.has(key),'UNREGISTERED_OR_DUPLICATE_ACCOUNT');
      found.add(key);
      if(engine==='BAILEYS_V6')result.accountsV6++;else result.accountsV7++;
      if(r.desiredState==='RUNNING'){
        const creds=json(rel+'/creds.json',MAX_CREDS);
        assert(creds&&typeof creds==='object'&&!Array.isArray(creds)&&creds.registered===true&&creds.noiseKey&&creds.signedIdentityKey&&creds.signedPreKey,'RUNNING_CREDENTIALS_INCOMPLETE');
      } else {
        // Stopped identities may have been intentionally revoked; do not back up their
        // auth until the operator resolves the privacy and recovery eligibility.
        assert(false,'STOPPED_ACCOUNT_REQUIRES_REVIEW');
      }
      walk(rel,0);
    });
  }
  for(const [key,entry] of registered)if(entry.desiredState==='RUNNING')assert(found.has(key),'RUNNING_ACCOUNT_MISSING');
  return result;
}
if(require.main===module){
  try{
    const [mode,root]=process.argv.slice(2);
    assert(process.argv.length===4&&['--inventory','--files0'].includes(mode),'INVALID_ARGUMENTS');
    // This CLI emits names only into the private tar pipe in files0 mode.
    // The caller must independently establish immutable, coordinated snapshot provenance.
    const result=inspectCheckpoint(root,mode==='--files0'?rel=>fs.writeSync(1,rel+'\0'):undefined);
    if(mode==='--inventory')console.log(JSON.stringify({status:'STRUCTURE_VALID',...result,sessionRestoreProven:false}));
  }catch(e){
    const safe=typeof e?.code==='string'&&/^[A-Z_]{1,80}$/.test(e.code)?e.code:'CHECKPOINT_UNAVAILABLE';
    console.error('BLOCKED: '+safe);process.exitCode=2;
  }
}
module.exports={inspectCheckpoint};
