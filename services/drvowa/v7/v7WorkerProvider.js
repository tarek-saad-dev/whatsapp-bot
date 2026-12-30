'use strict';
const {noReceiverProof,sanitizeReceiverProof,validExpectedE164,validProofNonce}=require('../receiverOwnershipProof');

const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const { CONNECTION_STATES } = require('../connectionStates');
const { createOutboundIdempotencyStore } = require('../outboundIdempotencyStore');
const { sendManagedWithIdempotency } = require('../managedOutboundSend');
const { createOutboundNumberSafety } = require('../outboundNumberSafety');
const { createOutboundObservationSpool } = require('../outboundObservationSpool');
const { createManagedOutboundObserver } = require('../managedOutboundObserver');
const {
  createDrvowaOutboundObservationWorker,
} = require('../drvowaOutboundObservationWorker');
const { getManagedAuthBaseDirV7 } = require('../runtimeEngine');

const WORKER_ENTRY = path.resolve(
  __dirname,
  '../../../packages/baileys-v7-worker/src/worker.js',
);

/**
 * Exclusive authDir lock — one process owner per v7 auth directory.
 * Stale locks (dead pid) are reclaimed.
 */
function acquireAuthLock(authDir) {
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(authDir, '.owner.lock');

  function tryCreate() {
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        return null;
      }
      throw err;
    }
    const payload = JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
    });
    fs.writeFileSync(fd, payload, 'utf8');
    return {
      lockPath,
      release() {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
        try {
          fs.unlinkSync(lockPath);
        } catch {
          /* ignore */
        }
      },
    };
  }

  let lock = tryCreate();
  if (lock) return lock;

  // Reclaim stale lock if owner pid is dead
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    const ownerPid = Number(parsed && parsed.pid);
    if (Number.isInteger(ownerPid) && ownerPid > 0) {
      try {
        process.kill(ownerPid, 0);
        // still alive
      } catch (err) {
        if(err?.code!=='ESRCH') throw err;
        try {
          fs.unlinkSync(lockPath);
        } catch {
          /* ignore */
        }
        lock = tryCreate();
        if (lock) return lock;
      }
    }
  } catch {
    /* ignore */
  }

  const e = new Error('V7 authDir already has an active owner');
  e.code = 'AUTH_OWNERSHIP_CONFLICT';
  e.status = 409;
  throw e;
}

/**
 * CJS supervisor bridge: forks isolated ESM Baileys v7 worker per account.
 */
function createV7WorkerProvider({
  accountKey,
  authBaseDir = getManagedAuthBaseDirV7(),
  logger = console,
  onLoggedOut = null,
  workerEntry = WORKER_ENTRY,
  forkFn = fork,
} = {}) {
  const authDir = path.join(authBaseDir, accountKey);
  const idempotencyFile = path.join(authDir, 'outbound-idempotency.json');
  const outboundObsSpoolFile = path.join(authDir, 'outbound-observation-spool.json');
  const idempotencyStore = createOutboundIdempotencyStore({ filePath: idempotencyFile });
  const outboundObservationSpool = createOutboundObservationSpool({
    spoolFile: outboundObsSpoolFile,
  });
  const outboundObservationWorker = createDrvowaOutboundObservationWorker({
    accountKey,
    spool: outboundObservationSpool,
    logger,
  });
  const outboundObservedPoster = createManagedOutboundObserver({
    accountKey,
    idempotencyStore,
    observationSpool: outboundObservationSpool,
    observationWorker: outboundObservationWorker,
    logger,
  });
  const numberSafety = createOutboundNumberSafety({ accountKey, logger });

  let child = null;
  let lock = null;
  let lastStatus = {
    accountKey,
    runtimeEngine: 'BAILEYS_V7',
    baileysVersion: '7.0.0-rc14',
    state: CONNECTION_STATES.STOPPED,
    ready: false,
    qrAvailable: false,
    lastConnectedAt: null,
    lastDisconnectAt: null,
    lastDisconnectCode: null,
    lastErrorCode: null,
    reconnectAttempts: 0,
    authDir,
    cryptoHealth: {
      plaintextInboundCount: 0,
      decryptFailureCount: 0,
      messageAbsentFromNodeCount: 0,
      lastPlaintextInboundAt: null,
      lastDecryptFailureAt: null,
      cryptoHealth: 'UNKNOWN',
    },
  };
  let lastQr = null;
  let lastPairing = null;
  let stateSince = Date.now();
  let lastHeartbeat = Date.now();
  let intentionalStop = false;
  let qrGeneration = 0;
  function applyStatus(status) {
    if(!status || typeof status!=='object')return;
    lastHeartbeat=Date.now();
    if (status.state !== lastStatus.state || status.qrAvailable !== lastStatus.qrAvailable) {
      if (status.state !== lastStatus.state) stateSince = Date.now();
      lastQr = null;
      qrGeneration++;
    }
    lastStatus = { ...lastStatus, ...status, authDir };
  }
  let requestSeq = 0;
  /** @type {Map<number, { resolve: Function, reject: Function, timer: NodeJS.Timeout }>} */
  const pending = new Map();

  function nextRequestId() {
    requestSeq += 1;
    return requestSeq;
  }

  function sendIpc(message, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      if (!child || !child.connected) {
        reject(Object.assign(new Error('V7 worker not running'), { code: 'NOT_STARTED' }));
        return;
      }
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(Object.assign(new Error('V7 worker IPC timeout'), { code: 'IPC_TIMEOUT' }));
      }, timeoutMs);
      pending.set(requestId, { resolve, reject, timer });
      try { child.send({ ...message, requestId },err=>{if(err&&pending.has(requestId)){clearTimeout(timer);pending.delete(requestId);reject(Object.assign(new Error('Worker IPC send failed'),{code:'IPC_UNAVAILABLE'}));}}); }
      catch(err){clearTimeout(timer);pending.delete(requestId);reject(err);}
    });
  }

  function handleOutboundObserved(observation) {
    if (!observation || typeof observation !== 'object') return;
    const providerMessageId = String(observation.providerMessageId || '').trim();
    if (!providerMessageId) return;
    outboundObservedPoster.observe({
      providerMessageId,
      phone: observation.phone != null ? String(observation.phone) : null,
      text: observation.text != null ? String(observation.text) : null,
      occurredAt: observation.occurredAt || new Date().toISOString(),
    }).catch((err) => {
      logger.warn?.('[v7-outbound] observe_error', {
        accountKey,
        code: err && err.code ? err.code : 'OBSERVE_FAILED',
      });
    });
  }

  function handleChildMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'status' && msg.status) {
      applyStatus(msg.status);
      if (lastStatus.state === CONNECTION_STATES.LOGGED_OUT && typeof onLoggedOut === 'function') {
        try {
          onLoggedOut();
        } catch {
          /* ignore */
        }
      }
      return;
    }
    if (msg.type === 'outboundObserved') {
      handleOutboundObserved(msg.observation);
      return;
    }
    if (msg.type === 'reply') {
      const entry = pending.get(msg.requestId);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.requestId);
      if (msg.ok === false) {
        entry.reject(Object.assign(new Error(msg.error || 'worker_error'), {
          code: msg.code || 'WORKER_ERROR',
        }));
        return;
      }
      entry.resolve(msg);
    }
  }

  function spawnWorker() {
    if (child) {
      throw Object.assign(new Error('V7 worker already running'), { code: 'ALREADY_STARTED' });
    }
    intentionalStop=false;
    lastPairing=null;
    lastHeartbeat=Date.now();
    lock = acquireAuthLock(authDir);
    child = forkFn(workerEntry, [], {
      cwd: path.dirname(path.dirname(workerEntry)),
      env: {
        ...process.env,
        V7_ACCOUNT_KEY: accountKey,
        V7_AUTH_DIR: authDir,
        V7_S2S_ENABLED: 'true',
      },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    child.on('message', handleChildMessage);
    child.on('error',err=>{logger.warn?.('[v7-worker] process_error',{accountKey,code:err?.code||'WORKER_ERROR'});});
    child.stdout?.on('data', (buf) => {
      logger.info?.('[v7-worker-stdout]', String(buf).trim().slice(0, 300));
    });
    child.stderr?.on('data', (buf) => {
      logger.error?.('[v7-worker-stderr]', String(buf).trim().slice(0, 300));
    });
    child.on('exit', (code, signal) => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(Object.assign(new Error('V7 worker exited'), { code: 'WORKER_EXIT' }));
      }
      pending.clear();
      child = null;
      lastQr = null; qrGeneration++;
      if (lastPairing && ['starting', 'code_ready', 'awaiting_code'].includes(lastPairing.state)) {
        lastPairing = { state: 'failed', errorCode: intentionalStop ? 'PAIRING_STOPPED' : 'WORKER_EXIT' };
      }
      if (lock) {
        lock.release();
        lock = null;
      }
      if (lastStatus.state !== CONNECTION_STATES.LOGGED_OUT) {
        const terminal=[401,403,411,440,500].includes(lastStatus.lastDisconnectCode)&&lastStatus.state!=='READY';
        applyStatus({state:intentionalStop?'STOPPED':'ERROR',ready:false,qrAvailable:false,lastErrorCode:intentionalStop?null:terminal?'OPERATOR_REVIEW':'WORKER_EXIT'});
      }
      logger.warn?.('[v7-worker] exited', { accountKey, code, signal });
    });
  }

  function recoveryEligible() {
    if(intentionalStop || lastStatus.state==='LOGGED_OUT' || lastStatus.qrAvailable) return false;
    if([401,403,411,440,500].includes(lastStatus.lastDisconnectCode)&&lastStatus.state!=='READY')return false;
    if(lastStatus.socketRecovery?.action==='OPERATOR_REVIEW' && lastStatus.lastErrorCode!=='RECONNECT_FAILED')return false;
    if(!child)return ['WORKER_EXIT','START_FAILED','EAGAIN','ENOMEM'].includes(lastStatus.lastErrorCode);
    if(Date.now()-lastHeartbeat>=60_000)return true;
    if(lastStatus.ready)return false;
    if(lastStatus.socketRecovery?.action==='RETRY_EXHAUSTED'||['RECONNECT_FAILED','IPC_TIMEOUT','IPC_UNAVAILABLE','START_FAILED'].includes(lastStatus.lastErrorCode))return true;
    return ['STARTING','CONNECTING','QR_REQUIRED'].includes(lastStatus.state)&&Date.now()-stateSince>=120_000;
  }

  async function start({ retry = false, automatic = false } = {}) {
    // Explicit user retry may restart a failed worker, but never clear its
    // credentials or cycle a healthy socket / live QR. Wait for actual exit.
    const stalled = [CONNECTION_STATES.STARTING, CONNECTION_STATES.CONNECTING, CONNECTION_STATES.QR_REQUIRED].includes(lastStatus.state)
      && !lastStatus.qrAvailable && Date.now() - stateSince >= 90_000;
    if (automatic && !recoveryEligible() && child) return getStatus();
    if (retry && child && ((automatic && recoveryEligible()) || (!automatic && !lastStatus.ready && (stalled || [CONNECTION_STATES.ERROR, CONNECTION_STATES.DISCONNECTED].includes(lastStatus.state))))) {
      await stop();
      if (child || lock) throw Object.assign(new Error('Previous WhatsApp worker has not exited'), { code: 'WORKER_STOP_PENDING', status: 409 });
    }
    if (child && child.connected) {
      const reply = await sendIpc({ type: 'getStatus' });
      applyStatus(reply.status);
      outboundObservationWorker.start();
      return getStatus();
    }
    if (child || lock) throw Object.assign(new Error('Previous WhatsApp worker has not exited'), { code: 'WORKER_STOP_PENDING', status: 409 });
    applyStatus({ state: CONNECTION_STATES.STARTING, ready: false, qrAvailable: false, lastErrorCode: null });
    stateSince=Date.now(); lastQr=null; qrGeneration++;
    try { spawnWorker(); } catch (err) {
      if (!child && lock) { lock.release(); lock = null; }
      lastStatus = { ...lastStatus, state: CONNECTION_STATES.ERROR, ready: false, lastErrorCode: err.code || 'START_FAILED' };
      throw err;
    }
    // Wait briefly for first status
    await new Promise((r) => setTimeout(r, 500));
    try {
      const reply = await sendIpc({ type: 'getStatus' }, 20_000);
      applyStatus(reply.status);
    } catch (err) {
      lastStatus = {
        ...lastStatus,
        state: CONNECTION_STATES.ERROR,
        lastErrorCode: err.code || 'START_FAILED',
      };
    }
    outboundObservationWorker.start();
    return getStatus();
  }

  async function logout() {
    if (!child?.connected || !lastStatus.ready) throw Object.assign(new Error('Session not ready'),{code:'UNLINK_SESSION_UNAVAILABLE',status:409});
    const reply=await sendIpc({type:'logout'},20_000);
    if(reply.status?.state!==CONNECTION_STATES.LOGGED_OUT) throw Object.assign(new Error('Logout not confirmed'),{code:'UNLINK_FAILED'});
    applyStatus(reply.status);
  }

  async function stop() {
    intentionalStop=true;
    outboundObservationWorker.stop();
    if (!child) {
      lastPairing = null;
      lastStatus = {
        ...lastStatus,
        state: CONNECTION_STATES.STOPPED,
        ready: false,
        qrAvailable: false,
      };
      return getStatus();
    }
    try {
      await sendIpc({ type: 'stop' }, 10_000);
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
    // Wait for exit
    await new Promise((resolve) => {
      if (!child) {
        resolve();
        return;
      }
      const t = setTimeout(() => {
        try {
          child?.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        resolve();
      }, 5_000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    if (child || lock) throw Object.assign(new Error('Previous WhatsApp worker has not exited'),{code:'WORKER_STOP_PENDING',status:409});
    lastPairing = null;
    lastStatus = {
      ...lastStatus,
      state: CONNECTION_STATES.STOPPED,
      ready: false,
      qrAvailable: false,
    };
    return getStatus();
  }

  function getStatus() {
    const outboundObs = outboundObservationWorker.getStatus();
    const heartbeatLost=Boolean(child)&&!intentionalStop&&Date.now()-lastHeartbeat>=60_000;
    return {
      ...lastStatus,
      ...(heartbeatLost && lastStatus.state==='READY'?{state:'ERROR',ready:false,lastErrorCode:'WORKER_HEARTBEAT_STALE'}:{}),
      recoveryEligible: recoveryEligible(),
      authDir,
      runtimeEngine: 'BAILEYS_V7',
      incidentMonitor: child && child.connected ? (lastStatus.incidentMonitor ?? null) : null,
      peerCryptoHealth: lastStatus.ready ? (lastStatus.peerCryptoHealth ?? null) : null,
      deliveryEvidence: lastStatus.ready ? (lastStatus.deliveryEvidence ?? null) : {
        status: 'NOT_CONNECTED', lastLivePlaintextAt: null, lastOutboundDeliveryAckAt: null, pendingReceiptCount: 0,
      },
      outboundObservation: {
        running: Boolean(outboundObs.running),
        deliveryEnabled: Boolean(outboundObs.deliveryEnabled),
        pending: outboundObs.pending ?? 0,
        unresolved: outboundObs.unresolved ?? 0,
        failed: outboundObs.failed ?? 0,
        delivered: outboundObs.delivered ?? 0,
        lastDeliveryAt: outboundObs.lastDeliveryAt || null,
        lastErrorCode: outboundObs.lastErrorCode || null,
      },
    };
  }

  async function receiverOwnershipProof(expectedE164,nonce) {
    const current=child,connectedAt=lastStatus.lastConnectedAt;
    const currentReady=()=>Boolean(current&&child===current&&current.connected&&!intentionalStop&&lastStatus.ready&&
      connectedAt&&lastStatus.lastConnectedAt===connectedAt&&Date.now()-lastHeartbeat<60_000);
    if(!validExpectedE164(expectedE164)||!validProofNonce(nonce)||!currentReady())return noReceiverProof(nonce);
    try {
      const result=await sendIpc({type:'receiverOwnershipProof',accountKey,expectedE164,nonce},3000);
      return currentReady()?sanitizeReceiverProof(result?.proof,nonce):noReceiverProof(nonce);
    } catch (_) { return noReceiverProof(nonce); }
  }

  function getQr() {
    return child?.connected && lastStatus.state === CONNECTION_STATES.QR_REQUIRED && lastStatus.qrAvailable ? lastQr : null;
  }

  /**
   * Start/reuse a phone-number pairing generation in the worker. Returns
   * the generation snapshot immediately; the worker prepares a fresh
   * socket and requests the code automatically at its first QR event.
   */
  async function startPairing(phoneNumber) {
    if (!child) await start();
    if (!child?.connected) return { state: 'failed', errorCode: 'WORKER_UNAVAILABLE' };
    try {
      const reply = await sendIpc({ type: 'beginPairing', phoneNumber });
      lastPairing = reply.pairing || { state: 'failed', errorCode: 'WORKER_UNAVAILABLE' };
      return lastPairing;
    } catch (err) {
      if (err?.code === 'INVALID_PAIRING_PHONE') throw err;
      lastPairing = { state: 'failed', errorCode: 'WORKER_UNAVAILABLE' };
      return lastPairing;
    }
  }

  async function getPairingStatus() {
    if (!child?.connected) return lastPairing || { state: 'idle' };
    try {
      const reply = await sendIpc({ type: 'getPairingStatus' });
      lastPairing = reply.pairing || lastPairing || { state: 'idle' };
      return lastPairing;
    } catch {
      if (lastPairing && ['starting', 'code_ready', 'awaiting_code'].includes(lastPairing.state)) {
        lastPairing = { state: 'failed', errorCode: 'WORKER_UNAVAILABLE' };
      }
      return lastPairing || { state: 'idle' };
    }
  }

  async function refreshQr() {
    if (!child?.connected || lastStatus.state !== CONNECTION_STATES.QR_REQUIRED || !lastStatus.qrAvailable) return { accountKey, qr: null, qrAvailable: false };
    const owner = child; const generation = qrGeneration;
    const reply = await sendIpc({ type: 'getQr' });
    if (owner !== child || generation !== qrGeneration || lastStatus.state !== CONNECTION_STATES.QR_REQUIRED || !lastStatus.qrAvailable) return { accountKey, qr: null, qrAvailable: false };
    lastQr = reply.qr?.qr || null;
    return { accountKey, qr: lastQr, qrAvailable: Boolean(lastQr) };
  }

  async function getDeliveryEvidence(ids) {
    if (!child?.connected) return [];
    const reply=await sendIpc({type:'getDeliveryEvidence',ids},3000);
    return Array.isArray(reply.records)?reply.records:[];
  }

  async function send(phone, message, { idempotencyKey } = {}) {
    const state = getStatus().state;
    if (state === CONNECTION_STATES.LOGGED_OUT) {
      return {
        success: false,
        status: 'failed',
        error: 'Account is logged out',
        code: 'LOGGED_OUT',
        idempotencyKey: idempotencyKey || undefined,
      };
    }
    if (state !== CONNECTION_STATES.READY) {
      return {
        success: false,
        status: 'failed',
        error: `Account is not READY (state=${state})`,
        code: 'NOT_READY',
        idempotencyKey: idempotencyKey || undefined,
      };
    }
    return sendManagedWithIdempotency({
      accountKey,
      phone,
      message,
      idempotencyKey,
      store: idempotencyStore,
      numberSafety,
      logger,
      // Fail-safe: queue DRVOWA_API observation even if Baileys does not echo fromMe.
      observeApiOutbound: (payload) => outboundObservedPoster.observe(payload),
      sendFn: async (p, m) => {
        const reply = await sendIpc({
          type: 'send',
          phone: p,
          message: m,
          idempotencyKey,
        }, 60_000);
        const result = reply.result || {};
        const messageId = result.messageId || result.providerMessageId || null;
        return {
          ...result,
          messageId,
          providerMessageId: result.providerMessageId || messageId,
          success: result.success === true || Boolean(messageId),
        };
      },
    });
  }

  return {
    accountKey,
    authDir,
    runtimeEngine: 'BAILEYS_V7',
    start,
    stop,
    logout,
    getStatus,
    receiverOwnershipProof,
    getQr,
    refreshQr,
    startPairing,
    getPairingStatus,
    getDeliveryEvidence,
    send,
    // test hooks
    _outboundObservedPoster: outboundObservedPoster,
    _outboundObservationSpool: outboundObservationSpool,
    _handleOutboundObserved: handleOutboundObserved,
  };
}

module.exports = {
  createV7WorkerProvider,
  acquireAuthLock,
  WORKER_ENTRY,
};
