'use strict';

import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const { createV7WorkerProvider } = require('../../services/drvowa/v7/v7WorkerProvider');

describe('V7 provider pairing generations', () => {
  it('starts the worker on demand, begins a generation and polls its status', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v7-pairing-test-'));
    const child = new EventEmitter();
    child.connected = true;
    let pairing = { state: 'idle' };
    const seen = [];
    child.send = vi.fn((msg) => {
      seen.push(msg.type);
      queueMicrotask(() => {
        if (msg.type === 'getStatus') {
          child.emit('message', { type: 'reply', requestId: msg.requestId, ok: true, status: { state: 'CONNECTING', ready: false, qrAvailable: false } });
        } else if (msg.type === 'beginPairing') {
          pairing = { state: 'starting' };
          child.emit('message', { type: 'reply', requestId: msg.requestId, ok: true, pairing });
        } else if (msg.type === 'getPairingStatus') {
          child.emit('message', { type: 'reply', requestId: msg.requestId, ok: true, pairing });
        } else if (msg.type === 'stop') {
          child.emit('message', { type: 'reply', requestId: msg.requestId, ok: true });
          child.connected = false;
          child.emit('exit', 0, null);
        }
      });
    });
    const provider = createV7WorkerProvider({
      accountKey: 'wa_pairing_test',
      authBaseDir: dir,
      forkFn: () => child,
      logger: { info() {}, warn() {}, error() {} },
    });
    try {
      expect(await provider.getPairingStatus()).toEqual({ state: 'idle' });
      expect(await provider.startPairing('12025550123')).toEqual({ state: 'starting' });
      pairing = { state: 'code_ready', pairingCode: 'AB12CD34', expiresAt: '2026-12-23T00:02:00.000Z' };
      expect(await provider.getPairingStatus()).toEqual(pairing);
      expect(seen).toContain('beginPairing');
      expect(seen).toContain('getPairingStatus');

      // Worker death mid-generation is reported as a failed generation.
      pairing = { state: 'awaiting_code', pairingCode: 'AB12CD34', expiresAt: '2026-12-23T00:02:00.000Z' };
      await provider.getPairingStatus();
      child.connected = false;
      child.emit('exit', 1, null);
      expect(await provider.getPairingStatus()).toEqual({ state: 'failed', errorCode: 'WORKER_EXIT' });
    } finally {
      await provider.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('V7 receiver proof private current worker IPC',()=>{
 it('never starts worker for proof and rejects stale or disconnected observation',async()=>{
   const dir=fs.mkdtempSync(path.join(os.tmpdir(),'v7-receiver-test-'));const child=new EventEmitter();child.connected=true;
   const nonce='Q'.repeat(43),connectedAt=new Date().toISOString(),seen=[];let stale=false;
   child.send=vi.fn((msg)=>{seen.push(msg.type);queueMicrotask(()=>{
    if(msg.type==='getStatus') child.emit('message',{type:'reply',requestId:msg.requestId,ok:true,status:{accountKey:'wa_owned',state:'READY',ready:true,qrAvailable:false,lastConnectedAt:connectedAt}});
    if(msg.type==='receiverOwnershipProof') {expect(msg.accountKey).toBe('wa_owned');expect(msg.expectedE164).toBe('+12025550123');expect(msg.nonce).toBe(nonce);
      child.emit('message',{type:'reply',requestId:msg.requestId,ok:true,proof:{matched:true,observedAtMs:Date.now()-(stale?6000:0),nonce,rawSecret:'not returned'}});}
    if(msg.type==='stop'){child.emit('message',{type:'reply',requestId:msg.requestId,ok:true});child.connected=false;child.emit('exit',0,null);}
   });});
   const fork=vi.fn(()=>child);const provider=createV7WorkerProvider({accountKey:'wa_owned',authBaseDir:dir,forkFn:fork,logger:{info(){},warn(){},error(){}}});
   try{expect(await provider.receiverOwnershipProof('+12025550123',nonce)).toEqual({matched:false,observedAtMs:null,nonce});expect(fork).not.toHaveBeenCalled();
    await provider.start();expect(await provider.receiverOwnershipProof('+12025550123',nonce)).toEqual({matched:true,observedAtMs:expect.any(Number),nonce});
    stale=true;expect(await provider.receiverOwnershipProof('+12025550123',nonce)).toEqual({matched:false,observedAtMs:null,nonce});
    expect(seen.filter(s=>s==='receiverOwnershipProof')).toHaveLength(2);expect(seen).not.toContain('send');
    child.connected=false;expect(await provider.receiverOwnershipProof('+12025550123',nonce)).toEqual({matched:false,observedAtMs:null,nonce});
   }finally{await provider.stop().catch(()=>{});fs.rmSync(dir,{recursive:true,force:true});}
 });
});
