import {describe,it,expect,vi,beforeEach,afterEach} from 'vitest';
import {createRequire} from 'node:module';
import express from 'express';
import request from 'supertest';
const require=createRequire(import.meta.url);
const router=require('../../routes/accounts');
const { _resetWhatsAppAccountManagerForTests:reset }=require('../../services/drvowa');
const {createWhatsAppAccountManager}=require('../../services/drvowa/accountManager');
const {observeReceiverOwnership}=require('../../services/drvowa/receiverOwnershipProof');
const pin={accountKey:'wa_approved_receiver',expectedE164:'+12025550123'},nonce='A'.repeat(43);
const url='/api/accounts/receiver-ownership-proof';
let app,proof,other,manager;
describe('existing S2S authenticated receiver match proof',()=>{
 beforeEach(()=>{
  vi.stubEnv('DRVOWA_MULTI_ACCOUNT_ENABLED','true');vi.stubEnv('DRVOWA_RUNTIME_TOKEN','synthetic-runtime-token');
  vi.stubEnv('CUT_CLUB_RECEIVER_PROOF_ENABLED','true');vi.stubEnv('CUT_CLUB_RECEIVER_PROOF_ACCOUNT_KEY',pin.accountKey);vi.stubEnv('CUT_CLUB_RECEIVER_PROOF_EXPECTED_E164',pin.expectedE164);
  manager=createWhatsAppAccountManager({enabled:()=>true,registry:{},createProvider:()=>{throw Error('no account creation')},createV7Provider:()=>{throw Error('no worker creation')}});
  const socket={user:{id:'12025550123:1@s.whatsapp.net'},ws:{isOpen:true}};
  proof=vi.fn((expectedE164,n)=>observeReceiverOwnership({socket,expectedE164,nonce:n,isCurrent:()=>true}));
  other=vi.fn();
  manager._accounts.set(pin.accountKey,{provider:{getStatus:()=>({accountKey:pin.accountKey,state:'READY',ready:true}),receiverOwnershipProof:proof},runtimeEngine:'BAILEYS_V6'});
  manager._accounts.set('wa_other',{provider:{getStatus:()=>({accountKey:'wa_other',state:'READY',ready:true}),receiverOwnershipProof:other},runtimeEngine:'BAILEYS_V6'});
  reset(manager);app=express();app.use('/api/accounts',router);
 });
 afterEach(()=>{reset();vi.unstubAllEnvs();});
 const authenticated=(path)=>request(app).get(path).set('Authorization','Bearer synthetic-runtime-token');
 it('rejects unauthorized, malformed or caller-selected account/phone before lookup',async()=>{
  expect((await request(app).get(url+'?nonce='+nonce)).status).toBe(401);
  expect((await authenticated(url+'?nonce=short')).status).toBe(400);
  expect((await authenticated(url+'?nonce='+nonce+'&accountKey=wa_other')).status).toBe(400);
  expect((await authenticated(url+'?nonce='+nonce+'&expectedE164=%2B12025550123')).status).toBe(400);
  expect((await authenticated(url+'?nonce='+nonce+'&nonce='+nonce)).status).toBe(400);
  vi.stubEnv('CUT_CLUB_RECEIVER_PROOF_ENABLED','false');
  expect((await authenticated(url+'?nonce='+nonce)).status).toBe(503);
  expect(proof).not.toHaveBeenCalled();expect(other).not.toHaveBeenCalled();
 });
 it('returns fixed nonce-bound boolean/time from exactly configured ready account only',async()=>{
  const response=await authenticated(url+'?nonce='+nonce);
  expect(response.status).toBe(200);expect(response.headers['cache-control']).toContain('no-store');
  expect(response.body).toEqual({success:true,matched:true,observedAtMs:expect.any(Number),nonce});
  expect(proof).toHaveBeenCalledWith(pin.expectedE164,nonce);expect(other).not.toHaveBeenCalled();
  manager._accounts.delete(pin.accountKey);
  const missing=await authenticated(url+'?nonce='+nonce);
  expect(missing.body).toEqual({success:true,matched:false,observedAtMs:null,nonce});
  expect(proof).toHaveBeenCalledTimes(1);expect(other).not.toHaveBeenCalled();
 });
});
