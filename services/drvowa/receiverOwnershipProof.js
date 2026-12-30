'use strict';
const {validateAccountKey}=require('./accountKey');
const EXPECTED_E164=/^\+[1-9][0-9]{7,14}$/;
const NONCE=/^[A-Za-z0-9_-]{43}$/;
const DIRECT_SELF_JID=/^([1-9][0-9]{7,14})(?::[0-9]{1,5})?@s\.whatsapp\.net$/;
const MAX_OBSERVATION_AGE_MS=5000;
function validProofNonce(nonce){return typeof nonce==='string'&&NONCE.test(nonce);}
function validExpectedE164(phone){return typeof phone==='string'&&EXPECTED_E164.test(phone);}
/** Exact reviewed server-side integration pin, never request fields. */
function readReceiverProofPin(env=process.env){
 if(env.CUT_CLUB_RECEIVER_PROOF_ENABLED!=='true')return null;
 const account=validateAccountKey(env.CUT_CLUB_RECEIVER_PROOF_ACCOUNT_KEY);
 const expectedE164=env.CUT_CLUB_RECEIVER_PROOF_EXPECTED_E164;
 if(!account.ok||account.accountKey!==env.CUT_CLUB_RECEIVER_PROOF_ACCOUNT_KEY||!validExpectedE164(expectedE164))return null;
 return {accountKey:account.accountKey,expectedE164};
}
function noReceiverProof(nonce){return {matched:false,observedAtMs:null,nonce:validProofNonce(nonce)?nonce:null};}
function socketIsOpen(socket){
 const ws=socket?.ws;
 if(!ws)return false;
 if(typeof ws.isOpen==='boolean')return ws.isOpen===true&&(typeof ws.readyState!=='number'||ws.readyState===1);
 return ws.readyState===1;
}
/** Current socket.user.id only; no stored creds, LID, customer messages or
 * guessed digits. Direct PN JID may have a Baileys device suffix. */
function observeReceiverOwnership({socket,expectedE164,nonce,isCurrent,now=Date.now}={}){
 if(!validProofNonce(nonce)||!validExpectedE164(expectedE164)||typeof isCurrent!=='function')return noReceiverProof(nonce);
 try{
  if(!isCurrent()||!socketIsOpen(socket))return noReceiverProof(nonce);
  const raw=socket?.user?.id;
  const direct=typeof raw==='string'?DIRECT_SELF_JID.exec(raw):null;
  if(!direct||'+'+direct[1]!==expectedE164||!isCurrent()||!socketIsOpen(socket))return noReceiverProof(nonce);
  const observedAtMs=now();
  if(!Number.isSafeInteger(observedAtMs)||observedAtMs<=0)return noReceiverProof(nonce);
  return {matched:true,observedAtMs,nonce};
 }catch(_){return noReceiverProof(nonce);}
}
/** Fresh nonce-bound observation only. Never serialize raw provider payload. */
function sanitizeReceiverProof(raw,nonce,nowMs=Date.now()){
 if(!validProofNonce(nonce)||!raw||raw.matched!==true||raw.nonce!==nonce||
   !Number.isSafeInteger(raw.observedAtMs)||!Number.isSafeInteger(nowMs)||
   raw.observedAtMs>nowMs||nowMs-raw.observedAtMs>MAX_OBSERVATION_AGE_MS)return noReceiverProof(nonce);
 return {matched:true,observedAtMs:raw.observedAtMs,nonce};
}
module.exports={validProofNonce,validExpectedE164,readReceiverProofPin,noReceiverProof,observeReceiverOwnership,sanitizeReceiverProof};
