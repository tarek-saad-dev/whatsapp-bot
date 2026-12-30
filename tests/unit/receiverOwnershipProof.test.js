import {describe,it,expect,vi,afterEach} from 'vitest';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {readReceiverProofPin,observeReceiverOwnership,sanitizeReceiverProof,noReceiverProof}=require('../../services/drvowa/receiverOwnershipProof');
const {createWhatsAppAccountManager}=require('../../services/drvowa/accountManager');
const pin={accountKey:'wa_approved_receiver',expectedE164:'+12025550123'};
const nonce='A'.repeat(43),now=1700000000000;
const setPin=()=>{vi.stubEnv('CUT_CLUB_RECEIVER_PROOF_ENABLED','true');vi.stubEnv('CUT_CLUB_RECEIVER_PROOF_ACCOUNT_KEY',pin.accountKey);vi.stubEnv('CUT_CLUB_RECEIVER_PROOF_EXPECTED_E164',pin.expectedE164);};
const makeSocket=(id='12025550123:2@s.whatsapp.net')=>({user:{id},ws:{isOpen:true,readyState:1},authState:{creds:{me:{id:'12025550123@s.whatsapp.net'}}}});
const observe=(socket,isCurrent=()=>true,expectedE164=pin.expectedE164)=>observeReceiverOwnership({socket,isCurrent,nonce,expectedE164,now:()=>now});
afterEach(()=>vi.unstubAllEnvs());
describe('fixed receiver ownership proof',()=>{
 it('requires exact configured account pin, canonical E.164 and explicit enablement',()=>{
  expect(readReceiverProofPin({})).toBeNull();
  expect(readReceiverProofPin({CUT_CLUB_RECEIVER_PROOF_ENABLED:'true',CUT_CLUB_RECEIVER_PROOF_ACCOUNT_KEY:'../wrong',CUT_CLUB_RECEIVER_PROOF_EXPECTED_E164:pin.expectedE164})).toBeNull();
  setPin();expect(readReceiverProofPin()).toEqual(pin);
  vi.stubEnv('CUT_CLUB_RECEIVER_PROOF_EXPECTED_E164','02025550123');expect(readReceiverProofPin()).toBeNull();
 });
 it('matches only direct live PN self-JID, canonical device suffix allowed, never discloses identity',()=>{
  expect(observe(makeSocket())).toEqual({matched:true,observedAtMs:now,nonce});
  expect(observe(makeSocket('12025550123@s.whatsapp.net'))).toEqual({matched:true,observedAtMs:now,nonce});
  for(const id of ['12025550123@lid','12025550123@g.us','12025550123@broadcast','12025550124@s.whatsapp.net','12025550123:garbage@s.whatsapp.net','12025550123@c.us','12025550123@newsletter'])
    expect(observe(makeSocket(id))).toEqual(noReceiverProof(nonce));
  const onlyCreds=makeSocket();delete onlyCreds.user;expect(observe(onlyCreds)).toEqual(noReceiverProof(nonce));
  expect(observe(makeSocket(),()=>true,'+12025550124')).toEqual(noReceiverProof(nonce));
  expect(observe(makeSocket(),()=>false)).toEqual(noReceiverProof(nonce));
  let checks=0;expect(observe(makeSocket(),()=>++checks===1)).toEqual(noReceiverProof(nonce));
  const closed=makeSocket();closed.ws={isOpen:false,readyState:3};expect(observe(closed)).toEqual(noReceiverProof(nonce));
  const inconsistent=makeSocket();inconsistent.ws={isOpen:true,readyState:3};expect(observe(inconsistent)).toEqual(noReceiverProof(nonce));
 });
 it('strict nonce, freshness and response projection; stale or future receipt rejected',()=>{
  expect(sanitizeReceiverProof({matched:true,observedAtMs:now,nonce,rawSecret:'never'},nonce,now)).toEqual({matched:true,observedAtMs:now,nonce});
  for(const raw of [{matched:true,observedAtMs:now-5001,nonce},{matched:true,observedAtMs:now+1,nonce},{matched:true,observedAtMs:now,nonce:'B'.repeat(43)},{matched:'true',observedAtMs:now,nonce}])expect(sanitizeReceiverProof(raw,nonce,now)).toEqual(noReceiverProof(nonce));
  expect(observeReceiverOwnership({socket:makeSocket(),expectedE164:pin.expectedE164,nonce:'short',isCurrent:()=>true})).toEqual(noReceiverProof('short'));
 });
 it('manager never chooses another account, starts/reconnects, or accepts a replaced entry',async()=>{
  setPin();
  const manager=createWhatsAppAccountManager({enabled:()=>true,registry:{},createProvider:()=>{throw Error('must not create provider')},createV7Provider:()=>{throw Error('must not create worker')}});
  const prove=vi.fn(async(_phone,n)=>({matched:true,observedAtMs:Date.now(),nonce:n,rawSecret:'ignore'}));
  const provider={getStatus:()=>({accountKey:pin.accountKey,state:'READY',ready:true}),receiverOwnershipProof:prove};
  manager._accounts.set(pin.accountKey,{provider,runtimeEngine:'BAILEYS_V6'});
  expect(await manager.receiverOwnershipProof({...pin,accountKey:'other'},nonce)).toEqual(noReceiverProof(nonce));expect(prove).not.toHaveBeenCalled();
  expect(await manager.receiverOwnershipProof(pin,nonce)).toMatchObject({matched:true,nonce});expect(prove).toHaveBeenCalledWith(pin.expectedE164,nonce);
  prove.mockImplementationOnce(async(_phone,n)=>{manager._accounts.delete(pin.accountKey);return {matched:true,observedAtMs:Date.now(),nonce:n};});
  expect(await manager.receiverOwnershipProof(pin,nonce)).toEqual(noReceiverProof(nonce));
  expect(await manager.receiverOwnershipProof(pin,nonce)).toEqual(noReceiverProof(nonce));expect(prove).toHaveBeenCalledTimes(2);
 });
});
