import { describe,it,expect,vi } from 'vitest';
import {createRequire} from 'module';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require=createRequire(import.meta.url);
const {createV7WorkerProvider}=require('../../services/drvowa/v7/v7WorkerProvider');
describe('V7 QR cache lifecycle',()=>{
 it('invalidates cached QR when socket leaves pairing and rejects late IPC replies',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'v7-qr-test-'));
  const child=new EventEmitter(); child.connected=true;
  let delayed;
  child.send=vi.fn(msg=>{
    if(msg.type==='getStatus') queueMicrotask(()=>child.emit('message',{type:'reply',requestId:msg.requestId,ok:true,status:{state:'QR_REQUIRED',ready:false,qrAvailable:true}}));
    if(msg.type==='getQr') delayed=()=>child.emit('message',{type:'reply',requestId:msg.requestId,ok:true,qr:{qr:'synthetic-qr'}});
    if(msg.type==='stop') queueMicrotask(()=>{child.emit('message',{type:'reply',requestId:msg.requestId,ok:true});child.connected=false;child.emit('exit',0,null)});
  });
  const p=createV7WorkerProvider({accountKey:'wa_qr_test',authBaseDir:dir,forkFn:()=>child,logger:{info(){},warn(){},error(){}}});
  try {
   await p.start();
   const first=p.refreshQr();delayed();await first;
   expect(p.getQr()).toBe('synthetic-qr');
   const late=p.refreshQr();
   child.emit('message',{type:'status',status:{state:'READY',ready:true,qrAvailable:false}});
   delayed();await late;
   expect(p.getQr()).toBe(null);
  } finally {await p.stop();fs.rmSync(dir,{recursive:true,force:true});}
 });
});
