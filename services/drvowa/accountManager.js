'use strict';
const {readReceiverProofPin,validProofNonce,noReceiverProof,sanitizeReceiverProof}=require('./receiverOwnershipProof');

const path = require('path');
const fs = require('fs');
const { createSendQueue } = require('../sendQueue');
const { validateAccountKey } = require('./accountKey');
const { createBaileysProvider } = require('./baileysProvider');
const { createV7WorkerProvider } = require('./v7/v7WorkerProvider');
const { CONNECTION_STATES } = require('./connectionStates');
const { clearLoggedOutAuth } = require('./baileysAuthReset');
const { isValidPairingPhone } = require('./pairingCode');
const {
  purgeAccountAuthDir,
  listAuthDirAccountKeys,
  authDirExists,
  maskAccountKey,
} = require('./accountPurge');
const {
  createManagedAccountRegistry,
  DESIRED_RUNNING,
  DESIRED_STOPPED,
} = require('./managedAccountRegistry');
const {
  isMultiAccountEnabled,
  getManagedAuthBaseDir,
  getSendQueueMax,
} = require('./s2sAuth');
const {
  RUNTIME_ENGINE_V6,
  RUNTIME_ENGINE_V7,
  normalizeRuntimeEngine,
  getManagedAuthBaseDirV7,
} = require('./runtimeEngine');
const {
  attachCompatibilityDiagnostics,
} = require('./compatibilityClassifier');

/**
 * Multi-account WhatsApp runtime manager with selective engine dispatch.
 * BAILEYS_V6 → in-process provider; BAILEYS_V7 → isolated worker process.
 * Invariant: one accountKey → one engine owner (never v6+v7 simultaneously).
 */
function createWhatsAppAccountManager({
  createProvider = createBaileysProvider,
  createV7Provider = createV7WorkerProvider,
  createQueue = createSendQueue,
  enabled = isMultiAccountEnabled,
  authBaseDir = getManagedAuthBaseDir(),
  authBaseDirV7 = getManagedAuthBaseDirV7(),
  sendQueueMax = getSendQueueMax(),
  registry = createManagedAccountRegistry(),
  resetLoggedOutAuth = clearLoggedOutAuth,
  logger = console,
} = {}) {
  /** @type {Map<string, { provider: any, queue: any, runtimeEngine: string }>} */
  const accounts = new Map();
  // Coalesce concurrent start requests for the same account.
  const starts = new Map();
  const recovering = new Set();
  const unlinks = new Map();
  const stops = new Map();
  const purges = new Map();
  function unlinkBusy() { return Object.assign(new Error('Account unlink is in progress'), {code:'ACCOUNT_UNLINK_BUSY',status:409}); }

  function assertEnabled() {
    if (!enabled()) {
      const err = new Error('DRVOWA multi-account runtime is disabled');
      err.code = 'MULTI_ACCOUNT_DISABLED';
      err.status = 503;
      throw err;
    }
  }

  function requireValidKey(accountKey) {
    const validated = validateAccountKey(accountKey);
    if (!validated.ok) {
      const err = new Error(validated.error);
      err.code = 'INVALID_ACCOUNT_KEY';
      err.status = 400;
      throw err;
    }
    return validated.accountKey;
  }

  function persistDesired(accountKey, desiredState, runtimeEngine) {
    try {
      registry.setDesiredState(accountKey, desiredState, { runtimeEngine });
    } catch (err) {
      logger.error('[drvowa-registry] persist_failed', {
        accountKey,
        desiredState,
        code: err && err.code ? err.code : 'REGISTRY_WRITE_FAILED',
      });
    }
  }

  function markLoggedOutStopped(accountKey) {
    const engine = accounts.get(accountKey)?.runtimeEngine
      || registry.getRuntimeEngine?.(accountKey)
      || RUNTIME_ENGINE_V6;
    persistDesired(accountKey, DESIRED_STOPPED, engine);
  }

  function resolveEngine(accountKey, requested) {
    const fromRequest = requested ? normalizeRuntimeEngine(requested) : null;
    const fromRegistry = registry.getRuntimeEngine
      ? registry.getRuntimeEngine(accountKey)
      : RUNTIME_ENGINE_V6;
    return fromRequest || fromRegistry || RUNTIME_ENGINE_V6;
  }

  function getOrCreate(accountKey, runtimeEngine) {
    const key = requireValidKey(accountKey);
    const engine = normalizeRuntimeEngine(runtimeEngine);
    let entry = accounts.get(key);
    if (entry) {
      if (entry.runtimeEngine !== engine) {
        const err = new Error(
          `Account already owned by ${entry.runtimeEngine}; stop before switching to ${engine}`,
        );
        err.code = 'ENGINE_OWNERSHIP_CONFLICT';
        err.status = 409;
        throw err;
      }
      return entry;
    }

    const onLoggedOut = () => {
      markLoggedOutStopped(key);
    };

    const provider = engine === RUNTIME_ENGINE_V7
      ? createV7Provider({
        accountKey: key,
        authBaseDir: authBaseDirV7,
        logger,
        onLoggedOut,
      })
      : createProvider({
        accountKey: key,
        authBaseDir,
        logger,
        printQrToTerminal: false,
        onLoggedOut,
      });

    const queue = createQueue({ concurrency: 1, maxQueued: sendQueueMax });
    entry = { provider, queue, runtimeEngine: engine };
    accounts.set(key, entry);
    return entry;
  }

  async function beginFreshPair(key, engine, provider) {
    await provider.stop();
    const base = engine === RUNTIME_ENGINE_V7 ? authBaseDirV7 : authBaseDir;
    resetLoggedOutAuth(path.join(base, key));
    accounts.delete(key);
    // The previous provider's onLoggedOut hook may have marked the registry
    // STOPPED. Restore RUNNING so a newly paired account survives reboots.
    persistDesired(key, DESIRED_RUNNING, engine);
    const fresh = getOrCreate(key, engine);
    const started = await fresh.provider.start();
    if (started.state === CONNECTION_STATES.LOGGED_OUT) markLoggedOutStopped(key);
    return { ...started, runtimeEngine: engine };
  }

  async function startOnce(accountKey, options = {}) {
    assertEnabled();
    const key = requireValidKey(accountKey);
    const engine = resolveEngine(key, options.runtimeEngine);
    persistDesired(key, DESIRED_RUNNING, engine);

    const existing = accounts.get(key);
    if (existing) {
      if (existing.runtimeEngine !== engine) {
        const err = new Error(
          `Account already owned by ${existing.runtimeEngine}; stop before switching to ${engine}`,
        );
        err.code = 'ENGINE_OWNERSHIP_CONFLICT';
        err.status = 409;
        throw err;
      }
      const status = existing.provider.getStatus();
      if (status.state === CONNECTION_STATES.LOGGED_OUT) {
        // A logged-out session must never be wiped by boot recovery. Re-pair
        // only when explicitly requested through the authenticated connect UI.
        if (!options.rePair) {
          markLoggedOutStopped(key);
          return { ...status, runtimeEngine: engine };
        }
        return beginFreshPair(key, engine, existing.provider);
      } else {
        if (status.state === CONNECTION_STATES.READY || status.ready) {
          return { ...status, runtimeEngine: engine };
        }
        // V7 owns the elapsed-state guard: explicit retry can recover a stale
        // startup, but a fresh startup or valid QR is never recycled.
        if ((status.state === CONNECTION_STATES.STARTING
          || ((status.state === CONNECTION_STATES.CONNECTING
            || status.state === CONNECTION_STATES.QR_REQUIRED)
            && (!options.rePair || status.qrAvailable)))
          && !(engine === RUNTIME_ENGINE_V7 && options.rePair && !status.qrAvailable)) {
          return { ...status, runtimeEngine: engine };
        }
        // An explicit retry of a stale CONNECTING or QR_REQUIRED-without-QR
        // state must also attempt a new socket. Never cycle a valid QR token.
        // DISCONNECTED must restart instead of acknowledging stale HTTP 200.
        const started = await existing.provider.start({ retry: options.rePair === true });
        if (started.state === CONNECTION_STATES.LOGGED_OUT) {
          if (options.rePair) return beginFreshPair(key, engine, existing.provider);
          markLoggedOutStopped(key);
        }
        return { ...started, runtimeEngine: engine };
      }
    }

    const entry = getOrCreate(key, engine);
    const started = await entry.provider.start();
    if (started.state === CONNECTION_STATES.LOGGED_OUT) {
      if (options.rePair) return beginFreshPair(key, engine, entry.provider);
      markLoggedOutStopped(key);
    }
    return { ...started, runtimeEngine: engine };
  }

  // Supervisor only: recover an explicitly RUNNING account; no rePair, no
  // auth reset, no engine switch, no action while user or send owns lifecycle.
  async function recoverConnection(accountKey) {
    const key=requireValidKey(accountKey);
    if(!enabled() || registry.getDesiredState?.(key)!==DESIRED_RUNNING ||
       starts.has(key)||stops.has(key)||unlinks.has(key)||purges.has(key)) return false;
    const entry=accounts.get(key);
    if(entry) {
      const status=entry.provider.getStatus();
      if(status.recoveryEligible!==true || status.state===CONNECTION_STATES.LOGGED_OUT || status.qrAvailable) return false;
      const stats=entry.queue.getStats?.();
      if(stats?.active||stats?.queued) return false;
    }
    const engine=entry?.runtimeEngine||registry.getRuntimeEngine?.(key)||RUNTIME_ENGINE_V6;
    const attempt=Promise.resolve().then(async()=>{
      if(registry.getDesiredState?.(key)!==DESIRED_RUNNING) return false;
      const target=entry||getOrCreate(key,engine);
      if(target.provider.getStatus().state===CONNECTION_STATES.LOGGED_OUT) {
        markLoggedOutStopped(key);return false;
      }
      const result=await target.provider.start({retry:true,automatic:true});
      if(result.state===CONNECTION_STATES.LOGGED_OUT) markLoggedOutStopped(key);
      return true;
    });
    starts.set(key,attempt);
    recovering.add(key);
    try{return await attempt;}finally{recovering.delete(key);if(starts.get(key)===attempt)starts.delete(key);}
  }

  async function start(accountKey, options = {}) {
    const key = requireValidKey(accountKey);
    if (unlinks.has(key) || stops.has(key) || purges.has(key)) throw unlinkBusy();
    if (recovering.has(key)) throw Object.assign(new Error('Automatic connection recovery in progress'),{code:'ACCOUNT_RECOVERY_BUSY',status:409});
    if (starts.has(key)) return starts.get(key);
    const attempt = startOnce(key, options);
    starts.set(key, attempt);
    try {
      return await attempt;
    } finally {
      if (starts.get(key) === attempt) starts.delete(key);
    }
  }

  async function stop(accountKey) {
    assertEnabled();
    const key = requireValidKey(accountKey);
    if (unlinks.has(key) || starts.has(key) || purges.has(key)) throw unlinkBusy();
    if (stops.has(key)) return stops.get(key);
    const attempt=stopOnce(key);
    stops.set(key,attempt);
    try{return await attempt;}finally{if(stops.get(key)===attempt)stops.delete(key);}
  }

  async function stopOnce(key) {
    const engine = accounts.get(key)?.runtimeEngine
      || (registry.getRuntimeEngine ? registry.getRuntimeEngine(key) : RUNTIME_ENGINE_V6);
    persistDesired(key, DESIRED_STOPPED, engine);

    const entry = accounts.get(key);
    if (!entry) {
      return {
        accountKey: key,
        runtimeEngine: engine,
        state: CONNECTION_STATES.STOPPED,
        ready: false,
        qrAvailable: false,
        lastConnectedAt: null,
        lastDisconnectAt: null,
        lastDisconnectCode: null,
        lastErrorCode: null,
        reconnectAttempts: 0,
      };
    }
    const status = await entry.provider.stop();
    accounts.delete(key);
    return { ...status, runtimeEngine: entry.runtimeEngine };
  }

  // Explicit customer unlink is distinct from operational stop/recovery.
  // Never erase active credentials: require successful provider logout (or
  // verified LOGGED_OUT), stopped worker and released ownership first.
  async function unlink(accountKey) {
    assertEnabled();
    const key = requireValidKey(accountKey);
    if (unlinks.has(key)) return unlinks.get(key);
    if (starts.has(key) || stops.has(key) || purges.has(key)) throw unlinkBusy();
    const entry=accounts.get(key);
    if (!entry) throw Object.assign(new Error('No live session to unlink; reconnect or remove the linked device in WhatsApp'),{code:'UNLINK_SESSION_UNAVAILABLE',status:409});
    const attempt=Promise.resolve().then(async()=>{
      const current=entry.provider.getStatus();
      if (current.state!==CONNECTION_STATES.LOGGED_OUT && (current.state!==CONNECTION_STATES.READY || typeof entry.provider.logout!=='function')) {
        throw Object.assign(new Error('Session is not ready for verified logout'),{code:'UNLINK_SESSION_UNAVAILABLE',status:409});
      }
      const stats=entry.queue.getStats?.();
      if(stats && (stats.active||stats.queued)) throw Object.assign(new Error('Messages are still being sent'),{code:'UNLINK_SEND_BUSY',status:409});
      // Do not acknowledge unlink if durable stopped intent cannot be written.
      registry.setDesiredState(key,DESIRED_STOPPED,{runtimeEngine:entry.runtimeEngine});
      if(current.state!==CONNECTION_STATES.LOGGED_OUT) await entry.provider.logout();
      const stopped=await entry.provider.stop();
      if(stopped?.state!==CONNECTION_STATES.STOPPED || stopped.ready) throw Object.assign(new Error('Worker has not stopped'),{code:'WORKER_STOP_PENDING',status:409});
      const base=entry.runtimeEngine===RUNTIME_ENGINE_V7?authBaseDirV7:authBaseDir;
      const dir=path.join(base,key);
      if(entry.runtimeEngine===RUNTIME_ENGINE_V7 && fs.existsSync(path.join(dir,'.owner.lock'))) throw Object.assign(new Error('Worker still owns auth'),{code:'WORKER_STOP_PENDING',status:409});
      resetLoggedOutAuth(dir);
      accounts.delete(key);
      return {...stopped, runtimeEngine:entry.runtimeEngine, ready:false, qrAvailable:false, lastErrorCode:null};
    });
    unlinks.set(key,attempt);
    try{return await attempt;}finally{if(unlinks.get(key)===attempt)unlinks.delete(key);}
  }

  function status(accountKey) {
    assertEnabled();
    const key = requireValidKey(accountKey);
    const entry = accounts.get(key);
    const engine = entry?.runtimeEngine
      || (registry.getRuntimeEngine ? registry.getRuntimeEngine(key) : RUNTIME_ENGINE_V6);
    if (!entry) {
      const base = engine === RUNTIME_ENGINE_V7 ? authBaseDirV7 : authBaseDir;
      return attachCompatibilityDiagnostics({
        accountKey: key,
        runtimeEngine: engine,
        state: CONNECTION_STATES.STOPPED,
        ready: false,
        qrAvailable: false,
        lastConnectedAt: null,
        lastDisconnectAt: null,
        lastDisconnectCode: null,
        lastErrorCode: null,
        reconnectAttempts: 0,
        authDir: path.join(base, key),
      });
    }
    return attachCompatibilityDiagnostics({
      ...entry.provider.getStatus(),
      runtimeEngine: entry.runtimeEngine,
    });
  }

  /** Existing exact pinned account, never start/pair/recover or inspect auth files. */
  async function receiverOwnershipProof(pin,nonce){
    assertEnabled();
    const configured=readReceiverProofPin();
    if(!configured||!pin||configured.accountKey!==pin.accountKey||configured.expectedE164!==pin.expectedE164||!validProofNonce(nonce))return noReceiverProof(nonce);
    const key=configured.accountKey,entry=accounts.get(key);
    const current=()=>{
      if(!entry||accounts.get(key)!==entry||starts.has(key)||recovering.has(key)||unlinks.has(key)||stops.has(key)||purges.has(key))return false;
      const pinNow=readReceiverProofPin();
      if(!pinNow||pinNow.accountKey!==configured.accountKey||pinNow.expectedE164!==configured.expectedE164)return false;
      const status=entry.provider.getStatus();
      return status?.state===CONNECTION_STATES.READY&&status?.ready===true&&status.accountKey===key;
    };
    try{
      if(!current()||typeof entry.provider.receiverOwnershipProof!=='function')return noReceiverProof(nonce);
      const result=await entry.provider.receiverOwnershipProof(configured.expectedE164,nonce);
      return current()?sanitizeReceiverProof(result,nonce):noReceiverProof(nonce);
    }catch(_){return noReceiverProof(nonce);}
  }

  function normalizePairingSnapshot(snapshot) {
    const state = snapshot && typeof snapshot.state === 'string' ? snapshot.state : 'failed';
    const result = { state };
    if ((state === 'code_ready' || state === 'awaiting_code')
      && typeof snapshot.pairingCode === 'string') {
      result.pairingCode = snapshot.pairingCode;
      if (typeof snapshot.expiresAt === 'string') result.expiresAt = snapshot.expiresAt;
    }
    if (state === 'failed' && typeof snapshot.errorCode === 'string') {
      result.errorCode = snapshot.errorCode;
    }
    return result;
  }

  /**
   * Start a phone-number pairing generation for the account (or return
   * the in-flight generation for the same number). Returns immediately
   * with { state, pairingCode?, expiresAt?, errorCode? }; the code is
   * requested automatically at the first QR of the fresh socket
   * generation. Poll getPairingCodeStatus() for code_ready/connected.
   */
  async function startPairingCode(accountKey, phoneNumber) {
    assertEnabled();
    const key = requireValidKey(accountKey);
    if (!isValidPairingPhone(phoneNumber)) {
      throw Object.assign(new Error('Invalid pairing phone'), { code: 'INVALID_PAIRING_PHONE', status: 400 });
    }
    if (unlinks.has(key) || stops.has(key) || purges.has(key) || recovering.has(key)) throw unlinkBusy();
    if (starts.has(key)) {
      try { await starts.get(key); } catch { /* pairing proceeds on current state */ }
    }
    if (purges.has(key)) throw unlinkBusy();
    const engine = resolveEngine(key);
    const entry = getOrCreate(key, engine);
    if (typeof entry.provider.startPairing !== 'function') {
      throw Object.assign(new Error('Pairing not ready'), { code: 'PAIRING_NOT_READY', status: 409 });
    }
    // Pairing expresses intent to run; survive reboots once connected.
    persistDesired(key, DESIRED_RUNNING, engine);
    const snapshot = await entry.provider.startPairing(phoneNumber);
    return normalizePairingSnapshot(snapshot);
  }

  async function getPairingCodeStatus(accountKey) {
    assertEnabled();
    const key = requireValidKey(accountKey);
    const entry = accounts.get(key);
    if (!entry || purges.has(key) || typeof entry.provider.getPairingStatus !== 'function') {
      return { state: 'idle' };
    }
    return normalizePairingSnapshot(await entry.provider.getPairingStatus());
  }

  function qr(accountKey) {
    assertEnabled();
    const key = requireValidKey(accountKey);
    const entry = accounts.get(key);
    if (!entry) {
      return { accountKey: key, qr: null, qrAvailable: false };
    }
    if (typeof entry.provider.refreshQr === 'function') {
      // sync path for API — use cached getQr; async refresh is best-effort
      entry.provider.refreshQr().catch(() => {});
    }
    const value = entry.provider.getQr();
    return {
      accountKey: key,
      qr: value || null,
      qrAvailable: Boolean(value),
    };
  }

  async function getDeliveryEvidence(accountKey, ids) {
    assertEnabled();
    const entry=accounts.get(requireValidKey(accountKey));
    return typeof entry?.provider.getDeliveryEvidence==='function' ? entry.provider.getDeliveryEvidence(ids) : [];
  }

  async function send(accountKey, payload) {
    assertEnabled();
    const key = requireValidKey(accountKey);
    const entry = accounts.get(key);
    if (!entry) {
      return {
        success: false,
        status: 'failed',
        error: 'Account runtime is not started',
        code: 'NOT_STARTED',
        httpStatus: 409,
      };
    }

    if (unlinks.has(key)||stops.has(key)||purges.has(key)||recovering.has(key)) return {success:false,status:'failed',code:'NOT_READY',httpStatus:409};
    const current = entry.provider.getStatus();
    if (current.state === CONNECTION_STATES.LOGGED_OUT) {
      markLoggedOutStopped(key);
      return {
        success: false,
        status: 'failed',
        error: 'Account is logged out',
        code: 'LOGGED_OUT',
        httpStatus: 409,
      };
    }
    if (current.state !== CONNECTION_STATES.READY) {
      return {
        success: false,
        status: 'failed',
        error: `Account is not READY (state=${current.state})`,
        code: 'NOT_READY',
        httpStatus: 409,
      };
    }

    const phone = payload && payload.phone;
    const message = payload && payload.message;
    const idempotencyKey = payload && payload.idempotencyKey;
    if (!phone || !message) {
      return {
        success: false,
        status: 'failed',
        error: 'phone and message are required',
        code: 'INVALID_PAYLOAD',
        httpStatus: 400,
      };
    }

    try {
      return await entry.queue.enqueue(() => unlinks.has(key) || stops.has(key) || purges.has(key) || recovering.has(key) || accounts.get(key)!==entry ? {success:false,status:'failed',code:'NOT_READY',httpStatus:409} : entry.provider.send(phone, message, {idempotencyKey}));
    } catch (err) {
      if (err && err.code === 'QUEUE_FULL') {
        return {
          success: false,
          status: 'failed',
          error: 'Send queue is full',
          code: 'QUEUE_FULL',
          httpStatus: 429,
        };
      }
      throw err;
    }
  }

  /**
   * Permanent account purge for workspace deletion: stop the live session
   * (either engine), erase BOTH engine auth/state directories so a stale
   * V6/V7 pair can never compete again, and remove the registry entry so
   * boot recovery cannot resurrect it. Idempotent: purging an unknown
   * account succeeds with existed=false. Partial failures are reported in
   * `failures`, never swallowed; the registry is pinned STOPPED first so a
   * failed purge still cannot restart on reboot, and a retry can finish it.
   */
  async function purge(accountKey) {
    assertEnabled();
    const key = requireValidKey(accountKey);
    if (purges.has(key)) return purges.get(key);
    const attempt = Promise.resolve().then(async () => {
      // Let any in-flight lifecycle operation settle before tearing down.
      for (const pending of [starts.get(key), stops.get(key), unlinks.get(key)]) {
        if (pending) { try { await pending; } catch (_) { /* settled */ } }
      }
      const failures = [];
      const entry = accounts.get(key) || null;
      const registryEntry = typeof registry.listEntries === 'function'
        ? registry.listEntries().find((e) => e.accountKey === key) || null
        : null;
      const authBefore = {
        v6: authDirExists(authBaseDir, key),
        v7: authDirExists(authBaseDirV7, key),
      };
      const existed = Boolean(entry || registryEntry || authBefore.v6 || authBefore.v7);
      const queueStats = entry?.queue.getStats?.() || null;

      // Pin STOPPED before touching credentials: even if a later step fails,
      // reboot recovery must not bring this account back.
      if (registryEntry || entry) {
        try {
          registry.setDesiredState(key, DESIRED_STOPPED, {
            runtimeEngine: entry?.runtimeEngine || registryEntry?.runtimeEngine,
          });
        } catch (_) {
          failures.push({ stage: 'registry_stop', code: 'REGISTRY_WRITE_FAILED' });
        }
      }

      let loggedOut = false;
      let stopped = !entry;
      if (entry) {
        const current = entry.provider.getStatus();
        if (current.state === CONNECTION_STATES.READY
          && typeof entry.provider.logout === 'function') {
          try {
            await entry.provider.logout();
            loggedOut = true;
          } catch (_) {
            failures.push({ stage: 'logout', code: 'LOGOUT_FAILED' });
          }
        } else if (current.state === CONNECTION_STATES.LOGGED_OUT) {
          loggedOut = true;
        }
        try {
          const status = await entry.provider.stop();
          stopped = !status || status.state === CONNECTION_STATES.STOPPED || !status.ready;
          if (!stopped) failures.push({ stage: 'stop', code: 'WORKER_STOP_PENDING' });
        } catch (_) {
          failures.push({ stage: 'stop', code: 'STOP_FAILED' });
        }
        accounts.delete(key);
      }

      const authDirs = {
        v6: purgeAccountAuthDir(authBaseDir, key),
        v7: purgeAccountAuthDir(authBaseDirV7, key),
      };
      for (const [engine, result] of Object.entries(authDirs)) {
        if (result.errorCode) failures.push({ stage: `auth_dir_${engine}`, code: result.errorCode });
      }

      let registryRemoved = false;
      if (typeof registry.remove === 'function') {
        try {
          registryRemoved = registry.remove(key);
        } catch (_) {
          failures.push({ stage: 'registry_remove', code: 'REGISTRY_WRITE_FAILED' });
        }
      } else if (registryEntry) {
        failures.push({ stage: 'registry_remove', code: 'REGISTRY_REMOVE_UNSUPPORTED' });
      }

      const result = {
        accountKey: key,
        existed,
        complete: failures.length === 0,
        stopped,
        loggedOut,
        queuedSendsDropped: queueStats ? queueStats.queued : 0,
        registryRemoved,
        authDirs,
        failures,
      };
      logger.info('[drvowa-purge] complete', {
        accountKey: maskAccountKey(key),
        existed,
        complete: result.complete,
        failures: failures.map((f) => f.code),
      });
      return result;
    });
    purges.set(key, attempt);
    try { return await attempt; } finally { if (purges.get(key) === attempt) purges.delete(key); }
  }

  /**
   * Safe session inventory for orphan review: registry + live + auth-dir
   * accounts merged, keys masked, no paths/phones/credentials. The runtime
   * cannot know which keys still have an app workspace; the admin compares
   * this list against app accounts and purges orphans explicitly.
   */
  function listSessions() {
    assertEnabled();
    const byKey = new Map();
    const ensure = (key) => {
      if (!byKey.has(key)) {
        byKey.set(key, {
          accountKeyMasked: maskAccountKey(key),
          state: CONNECTION_STATES.STOPPED,
          runtimeEngine: null,
          desiredState: null,
          lastActivityAt: null,
          live: false,
          inRegistry: false,
          authPresent: { v6: false, v7: false },
        });
      }
      return byKey.get(key);
    };
    if (typeof registry.listEntries === 'function') {
      for (const e of registry.listEntries()) {
        const row = ensure(e.accountKey);
        row.inRegistry = true;
        row.desiredState = e.desiredState;
        row.runtimeEngine = e.runtimeEngine;
        row.lastActivityAt = e.updatedAt;
      }
    }
    for (const key of listAuthDirAccountKeys(authBaseDir)) ensure(key).authPresent.v6 = true;
    for (const key of listAuthDirAccountKeys(authBaseDirV7)) ensure(key).authPresent.v7 = true;
    for (const [key, entry] of accounts.entries()) {
      const row = ensure(key);
      const status = entry.provider.getStatus();
      row.live = true;
      row.state = status.state;
      row.runtimeEngine = entry.runtimeEngine;
      row.lastActivityAt = status.lastConnectedAt || status.lastDisconnectAt || row.lastActivityAt;
    }
    return [...byKey.values()];
  }

  function listAccountKeys() {
    return [...accounts.keys()];
  }

  function getAuthDir(accountKey) {
    const key = requireValidKey(accountKey);
    const entry = accounts.get(key);
    const engine = entry?.runtimeEngine
      || (registry.getRuntimeEngine ? registry.getRuntimeEngine(key) : RUNTIME_ENGINE_V6);
    const base = engine === RUNTIME_ENGINE_V7 ? authBaseDirV7 : authBaseDir;
    return path.join(base, key);
  }

  async function stopAll() {
    const keys = [...accounts.keys()];
    for (const key of keys) {
      const entry = accounts.get(key);
      if (!entry) continue;
      try {
        await entry.provider.stop();
      } catch (_) {
        // ignore
      }
      accounts.delete(key);
    }
  }

  return {
    start,
    recoverConnection,
    stop,
    unlink,
    purge,
    listSessions,
    status,
    receiverOwnershipProof,
    qr,
    startPairingCode,
    getPairingCodeStatus,
    getDeliveryEvidence,
    send,
    listAccountKeys,
    getAuthDir,
    stopAll,
    registry,
    _accounts: accounts,
  };
}

module.exports = {
  createWhatsAppAccountManager,
  DESIRED_RUNNING,
  DESIRED_STOPPED,
  RUNTIME_ENGINE_V6,
  RUNTIME_ENGINE_V7,
};
