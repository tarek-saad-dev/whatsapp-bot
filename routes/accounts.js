'use strict';

const express = require('express');
const {
  isMultiAccountEnabled,
  verifyRuntimeBearer,
} = require('../services/drvowa/s2sAuth');
const { validateAccountKey } = require('../services/drvowa/accountKey');
const {readReceiverProofPin,validProofNonce,sanitizeReceiverProof}=require('../services/drvowa/receiverOwnershipProof');
const { getWhatsAppAccountManager } = require('../services/drvowa');

const router = express.Router();

function requireS2S(req, res, next) {
  const auth = verifyRuntimeBearer(req.headers.authorization);
  if (!auth.ok) {
    return res.status(auth.status).json({ success: false, error: auth.error });
  }
  return next();
}

function requireMultiAccount(req, res, next) {
  if (!isMultiAccountEnabled()) {
    return res.status(503).json({
      success: false,
      error: 'DRVOWA multi-account runtime is disabled',
      code: 'MULTI_ACCOUNT_DISABLED',
    });
  }
  return next();
}

function parseAccountKey(req, res) {
  const validated = validateAccountKey(req.params.accountKey);
  if (!validated.ok) {
    res.status(400).json({ success: false, error: validated.error, code: 'INVALID_ACCOUNT_KEY' });
    return null;
  }
  return validated.accountKey;
}

router.use(requireS2S);
router.use(requireMultiAccount);

// Fixed receiver proof after existing S2S auth. No account/phone path or body.
router.get('/receiver-ownership-proof', async (req,res)=>{
  res.set('Cache-Control','private, no-store, max-age=0');
  const keys=Object.keys(req.query||{}),nonce=req.query?.nonce;
  if(keys.length!==1||keys[0]!=='nonce'||!validProofNonce(nonce))
    return res.status(400).json({success:false,code:'INVALID_RECEIVER_PROOF_REQUEST'});
  const pin=readReceiverProofPin();
  if(!pin)return res.status(503).json({success:false,code:'RECEIVER_PROOF_UNAVAILABLE'});
  try{
    const proof=await getWhatsAppAccountManager().receiverOwnershipProof(pin,nonce);
    return res.json({success:true,...sanitizeReceiverProof(proof,nonce)});
  }catch(_){return res.status(503).json({success:false,code:'RECEIVER_PROOF_UNAVAILABLE'});}
});

// Safe session inventory (masked keys, no paths/phones) for orphan review.
router.get('/', (req, res) => {
  try {
    return res.json({ success: true, sessions: getWhatsAppAccountManager().listSessions() });
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'Session list unavailable',
      code: err.code || 'SESSION_LIST_FAILED',
    });
  }
});

// Permanent purge for workspace deletion. Idempotent; partial failures are
// reported with 207 and success=false so callers never assume a clean wipe.
async function handlePurge(req, res) {
  const accountKey = parseAccountKey(req, res);
  if (!accountKey) return undefined;
  try {
    const result = await getWhatsAppAccountManager().purge(accountKey);
    return res.status(result.complete ? 200 : 207).json({
      success: result.complete,
      code: result.complete ? undefined : 'PURGE_PARTIAL',
      result,
    });
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'Account purge failed',
      code: err.code || 'PURGE_FAILED',
    });
  }
}

router.delete('/:accountKey', handlePurge);
router.post('/:accountKey/purge', handlePurge);

router.post('/:accountKey/start', async (req, res) => {
  const accountKey = parseAccountKey(req, res);
  if (!accountKey) return;
  try {
    const runtimeEngine = req.body && req.body.runtimeEngine === 'BAILEYS_V7'
      ? 'BAILEYS_V7'
      : (req.body && req.body.runtimeEngine === 'BAILEYS_V6' ? 'BAILEYS_V6' : undefined);
    const rePair = req.body && req.body.rePair === true;
    const status = await getWhatsAppAccountManager().start(accountKey, { runtimeEngine, rePair });
    return res.status(200).json({ success: true, status });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({
      success: false,
      error: err.message || 'start_failed',
      code: err.code || 'START_FAILED',
    });
  }
});

router.post('/:accountKey/stop', async (req, res) => {
  const accountKey = parseAccountKey(req, res);
  if (!accountKey) return;
  try {
    const status = await getWhatsAppAccountManager().stop(accountKey);
    return res.status(200).json({ success: true, status });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({
      success: false,
      error: err.message || 'stop_failed',
      code: err.code || 'STOP_FAILED',
    });
  }
});

router.post('/:accountKey/unlink', async (req,res)=>{
  const accountKey=parseAccountKey(req,res); if(!accountKey)return;
  try {const status=await getWhatsAppAccountManager().unlink(accountKey);return res.json({success:true,status});}
  catch(err){return res.status(err.status||503).json({success:false,code:err.code||'UNLINK_FAILED',error:'WhatsApp unlink could not be confirmed'});}
});

router.get('/:accountKey/status', (req, res) => {
  const accountKey = parseAccountKey(req, res);
  if (!accountKey) return;
  try {
    const status = getWhatsAppAccountManager().status(accountKey);
    return res.status(200).json({ success: true, status });
  } catch (err) {
    const statusCode = err.status || 500;
    return res.status(statusCode).json({
      success: false,
      error: err.message || 'status_failed',
      code: err.code || 'STATUS_FAILED',
    });
  }
});

// Phone-number pairing generations. POST starts a generation for the
// number (or returns the in-flight one for the same number) and responds
// immediately without waiting for the code; GET returns the current
// generation state ('idle' when there is none). Shape:
// { success: true, state, pairingCode?, expiresAt?, errorCode? } with
// state in starting|code_ready|awaiting_code|connected|expired|failed
// (plus idle on GET). Never log phone numbers or pairing codes.
function pairingApiError(res, err) {
  const statuses = {
    INVALID_PAIRING_PHONE: 400,
    PAIRING_NOT_READY: 409,
    ACCOUNT_UNLINK_BUSY: 409,
    ENGINE_OWNERSHIP_CONFLICT: 409,
    MULTI_ACCOUNT_DISABLED: 503,
  };
  const known = Object.hasOwn(statuses, err?.code);
  const status = known ? statuses[err.code] : 502;
  console.warn('[phone-pairing-api]', JSON.stringify({ outcome: known ? err.code : 'PAIRING_CODE_FAILED', status }));
  return res.status(status).json({
    success: false,
    code: known ? err.code : 'PAIRING_CODE_FAILED',
    error: 'WhatsApp pairing code unavailable',
  });
}

router.post('/:accountKey/pairing-code', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const accountKey = parseAccountKey(req, res);
  if (!accountKey) return;
  const phoneNumber = req.body?.phoneNumber;
  if (typeof phoneNumber !== 'string' || !/^[1-9]\d{6,14}$/.test(phoneNumber))
    return res.status(400).json({ success: false, code: 'INVALID_PAIRING_PHONE' });
  try {
    const snapshot = await getWhatsAppAccountManager().startPairingCode(accountKey, phoneNumber);
    console.info('[phone-pairing-api]', JSON.stringify({ outcome: snapshot.state, status: 200 }));
    return res.json({ success: true, ...snapshot });
  } catch (err) {
    return pairingApiError(res, err);
  }
});

router.get('/:accountKey/pairing-code', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const accountKey = parseAccountKey(req, res);
  if (!accountKey) return;
  try {
    const snapshot = await getWhatsAppAccountManager().getPairingCodeStatus(accountKey);
    return res.json({ success: true, ...snapshot });
  } catch (err) {
    return pairingApiError(res, err);
  }
});

router.get('/:accountKey/qr', (req, res) => {
  const accountKey = parseAccountKey(req, res);
  if (!accountKey) return;
  try {
    const qr = getWhatsAppAccountManager().qr(accountKey);
    return res.status(200).json({ success: true, ...qr });
  } catch (err) {
    const statusCode = err.status || 500;
    return res.status(statusCode).json({
      success: false,
      error: err.message || 'qr_failed',
      code: err.code || 'QR_FAILED',
    });
  }
});

router.post('/:accountKey/delivery-evidence', async (req,res)=>{
  const accountKey=parseAccountKey(req,res); if(!accountKey)return;
  const ids=req.body?.ids;
  if(!Array.isArray(ids)||ids.length>50||ids.some(id=>typeof id!=='string'||!id.length||id.length>256)) return res.status(400).json({success:false,code:'INVALID_PAYLOAD'});
  try { return res.json({records:await getWhatsAppAccountManager().getDeliveryEvidence(accountKey,ids)}); }
  catch {return res.status(503).json({success:false,code:'EVIDENCE_UNAVAILABLE'});}
});

router.post('/:accountKey/send', async (req, res) => {
  const accountKey = parseAccountKey(req, res);
  if (!accountKey) return;
  try {
    const result = await getWhatsAppAccountManager().send(accountKey, req.body || {});
    const httpStatus = result && result.httpStatus
      ? result.httpStatus
      : (result && result.success ? 200 : 409);
    const body = { ...result };
    delete body.httpStatus;
    return res.status(httpStatus).json(body);
  } catch (err) {
    const statusCode = err.status || 500;
    return res.status(statusCode).json({
      success: false,
      error: err.message || 'send_failed',
      code: err.code || 'SEND_FAILED',
    });
  }
});

module.exports = router;
