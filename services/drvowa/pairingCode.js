'use strict';

/**
 * Phone-number pairing generations.
 *
 * Pattern follows the proven reference implementation: when a pairing
 * generation starts, the transport prepares a fresh socket generation and,
 * at the FIRST QR event with unregistered creds, calls
 * socket.requestPairingCode(phone) automatically exactly once. The code is
 * kept in memory with its state and approximate expiry and delivered via
 * the POST/GET pairing-code API; callers never request a code against an
 * already-rotating QR socket (the old manual flow raced QR rotation and
 * was additionally blocked by 30s/120s cooldowns).
 *
 * States: idle (no generation) -> starting (socket preparing / native
 * request in flight) -> code_ready (code generated, not yet delivered to
 * the API caller) -> awaiting_code (code delivered, waiting for the user
 * to enter it on the phone) -> connected | expired | failed.
 *
 * Expiry assumption: WhatsApp does not publish a pairing-code TTL. Codes
 * are short-lived in practice; we advertise a conservative 2 minutes from
 * generation (expiresAt). After that the generation is 'expired' and a new
 * POST starts a fresh generation. A generation that produces no code
 * within 90s also expires. Both values need live verification with a test
 * number.
 *
 * Protection kept (replacing the old cooldowns): one active generation per
 * account (same-phone POSTs reuse it, concurrent generation starts are
 * serialized by the transports), one native request per generation, and a
 * short 5s floor between a failed generation and the next one.
 *
 * Never log pairing codes, phone numbers, QR payloads or raw errors.
 * Diagnostics carry fixed stage names and safe numeric metadata only.
 */

const PAIRING_CODE_TTL_MS = 120_000;
const PAIRING_STARTING_TIMEOUT_MS = 90_000;
const PAIRING_FAILED_RETRY_FLOOR_MS = 5_000;
const PAIRING_MAX_RESTARTS = 3;
const ACTIVE_STATES = new Set(['starting', 'code_ready', 'awaiting_code']);

function isValidPairingPhone(phoneNumber) {
  return typeof phoneNumber === 'string' && /^[1-9]\d{6,14}$/.test(phoneNumber);
}

function pairingError(code, status = 409) {
  return Object.assign(new Error('WhatsApp pairing code unavailable'), { code, status });
}

/**
 * Browser selection for the V7 worker.
 *
 * Phone-pairing generations present the Baileys library default browser
 * (no override), matching the reference implementation (Baileys 7.2.4,
 * whose default is Browsers.macOS('Chrome') — the same default as the
 * V7 worker's 7.0.0-rc14). The V6 transport likewise passes no override
 * (6.7.22 default: Browsers.ubuntu('Chrome')). Registered V7 sessions
 * keep their existing description so live sessions are never disturbed;
 * unregistered QR-only sockets keep the previous ubuntu('Chrome').
 * Returns undefined for pairing generations: callers must omit the
 * `browser` option entirely so the library default applies.
 */
function selectV7Browser(Browsers, registered, { pairingGeneration = false } = {}) {
  if (pairingGeneration) return undefined;
  return Browsers.ubuntu(registered === false ? 'Chrome' : 'DRVOWA-Baileys-V7');
}

function createPairingSession({
  now = Date.now,
  codeTtlMs = PAIRING_CODE_TTL_MS,
  startingTimeoutMs = PAIRING_STARTING_TIMEOUT_MS,
  failedRetryFloorMs = PAIRING_FAILED_RETRY_FLOOR_MS,
  maxRestarts = PAIRING_MAX_RESTARTS,
  onDiagnostic = () => {},
} = {}) {
  let generation = null;
  let sequence = 0;

  function diagnostic(stage, detail = {}) {
    try { onDiagnostic({ stage, ...detail }); } catch { /* logging must not affect pairing */ }
  }

  function refresh() {
    if (!generation) return;
    const at = now();
    if ((generation.state === 'code_ready' || generation.state === 'awaiting_code')
      && at >= generation.expiresAtMs) {
      generation.state = 'expired';
      generation.code = null;
      diagnostic('generation_expired', { reason: 'code_ttl' });
    } else if (generation.state === 'starting'
      && at - generation.startedAtMs >= startingTimeoutMs) {
      generation.state = 'expired';
      diagnostic('generation_expired', { reason: 'starting_timeout' });
    }
  }

  function snapshot({ deliver = false } = {}) {
    refresh();
    if (!generation) return { state: 'idle' };
    const result = { state: generation.state };
    if ((generation.state === 'code_ready' || generation.state === 'awaiting_code')
      && generation.code) {
      result.pairingCode = generation.code;
      result.expiresAt = new Date(generation.expiresAtMs).toISOString();
      // First delivery to an API caller moves code_ready -> awaiting_code;
      // this response still reports code_ready.
      if (deliver && generation.state === 'code_ready') generation.state = 'awaiting_code';
    }
    if (generation.state === 'failed' && generation.errorCode) {
      result.errorCode = generation.errorCode;
    }
    return result;
  }

  function fail(errorCode, detail = {}) {
    if (!generation) return;
    generation.state = 'failed';
    generation.errorCode = errorCode;
    generation.code = null;
    generation.failedAtMs = now();
    diagnostic('generation_failed', { errorCode, ...detail });
  }

  function newGeneration(phoneNumber, state) {
    sequence += 1;
    generation = {
      id: sequence,
      phoneNumber,
      state,
      code: null,
      expiresAtMs: null,
      startedAtMs: now(),
      requested: false,
      restartPending: false,
      restarts: 0,
      errorCode: null,
      failedAtMs: null,
    };
    return generation;
  }

  /**
   * Begin (or reuse) a pairing generation for a phone number.
   * Returns { action: 'new' | 'reuse' | 'blocked', generation, snapshot }.
   * 'new' means the transport must prepare a fresh socket generation;
   * 'reuse' returns the in-flight/connected generation for the same phone
   * (or the connected generation for any phone); 'blocked' is the short
   * floor after a failed generation and returns the failed snapshot.
   */
  function begin(phoneNumber, { accountConnected = false } = {}) {
    if (!isValidPairingPhone(phoneNumber)) {
      diagnostic('invalid_phone');
      throw pairingError('INVALID_PAIRING_PHONE', 400);
    }
    refresh();
    // A connected generation is only reused while the account is actually
    // connected; after a later disconnect/logout it is stale and a new
    // generation may start (the transport then applies its own checks).
    if (generation && generation.state === 'connected' && accountConnected) {
      return { action: 'reuse', generation: generation.id, snapshot: snapshot({ deliver: true }) };
    }
    if (generation && generation.phoneNumber === phoneNumber
      && ACTIVE_STATES.has(generation.state)) {
      return { action: 'reuse', generation: generation.id, snapshot: snapshot({ deliver: true }) };
    }
    if (generation && generation.state === 'failed'
      && now() - generation.failedAtMs < failedRetryFloorMs) {
      diagnostic('failed_retry_floor');
      return { action: 'blocked', generation: generation.id, snapshot: snapshot({ deliver: true }) };
    }
    const started = newGeneration(phoneNumber, 'starting');
    diagnostic('generation_started');
    return { action: 'new', generation: started.id, snapshot: snapshot({ deliver: true }) };
  }

  /** Record an already-connected account without starting a generation. */
  function noteConnected(phoneNumber) {
    refresh();
    if (generation && ACTIVE_STATES.has(generation.state)) {
      generation.state = 'connected';
      generation.code = null;
      generation.expiresAtMs = null;
      generation.errorCode = null;
    } else if (!generation || generation.state !== 'connected') {
      newGeneration(isValidPairingPhone(phoneNumber) ? phoneNumber : null, 'connected');
    }
    return snapshot({ deliver: true });
  }

  /** Fail the active generation (socket preparation / known-bad state). */
  function markFailed(errorCode) {
    refresh();
    if (generation && ACTIVE_STATES.has(generation.state)) fail(errorCode);
    return snapshot({ deliver: true });
  }

  /**
   * First QR event of a socket generation: request the pairing code
   * automatically, once per generation, only for unregistered creds.
   * Later QR rotations are ignored.
   */
  async function onQr({ socket, registered } = {}) {
    refresh();
    if (!generation || generation.state !== 'starting' || generation.requested) return false;
    if (registered) {
      fail('ALREADY_REGISTERED');
      return false;
    }
    if (!socket || typeof socket.requestPairingCode !== 'function') {
      fail('PAIRING_CODE_FAILED');
      return false;
    }
    const current = generation;
    current.requested = true;
    const startedAt = now();
    diagnostic('native_request_started');
    let code;
    try {
      code = await socket.requestPairingCode(current.phoneNumber);
    } catch (error) {
      if (generation !== current) return true;
      if (current.restartPending && current.state === 'starting') {
        // 515 closed the socket mid-request; the transparent reconnect's
        // first QR retries the request within the same generation.
        current.requested = false;
        current.restartPending = false;
        diagnostic('native_request_restart_retry');
        return true;
      }
      const status = error?.output?.statusCode ?? error?.statusCode;
      diagnostic('native_request_failed', {
        upstreamStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      });
      if (current.state === 'starting') fail('PAIRING_CODE_FAILED');
      return true;
    }
    if (generation !== current || current.state !== 'starting') return true;
    if (typeof code !== 'string' || !/^[A-Z0-9]{8}$/i.test(code)) {
      diagnostic('invalid_native_response');
      fail('PAIRING_CODE_FAILED');
      return true;
    }
    current.code = code;
    current.expiresAtMs = now() + codeTtlMs;
    current.state = 'code_ready';
    current.restartPending = false;
    diagnostic('code_generated', { elapsedMs: Math.max(0, now() - startedAt) });
    return true;
  }

  function onOpen() {
    refresh();
    if (!generation) return;
    if (ACTIVE_STATES.has(generation.state)
      || (generation.state === 'failed' && generation.errorCode === 'ALREADY_REGISTERED')) {
      generation.state = 'connected';
      generation.code = null;
      generation.expiresAtMs = null;
      generation.errorCode = null;
      generation.restartPending = false;
      diagnostic('generation_connected');
    }
  }

  /**
   * Socket close during setup. 515 (restartRequired, expected right after
   * successful pairing) reconnects transparently inside the same
   * generation without losing the code or re-requesting it. Any other
   * close is terminal for the generation.
   * Returns { reconnect } for the transport.
   */
  function onClose(statusCode) {
    refresh();
    if (generation && generation.state === 'connected' && statusCode === 401) {
      generation = null;
      return { reconnect: false };
    }
    if (!generation || !ACTIVE_STATES.has(generation.state)) return { reconnect: false };
    if (statusCode === 515 && generation.restarts < maxRestarts) {
      generation.restarts += 1;
      generation.restartPending = true;
      diagnostic('restart_reconnect', { restarts: generation.restarts });
      return { reconnect: true };
    }
    fail(statusCode === 401 ? 'LOGGED_OUT' : 'PAIRING_DISCONNECTED', {
      disconnectCode: Number.isInteger(statusCode) ? statusCode : null,
    });
    return { reconnect: false };
  }

  function isActive() {
    refresh();
    return Boolean(generation && ACTIVE_STATES.has(generation.state));
  }

  function generationId() {
    return generation ? generation.id : null;
  }

  function reset() {
    generation = null;
  }

  return {
    begin,
    noteConnected,
    markFailed,
    onQr,
    onOpen,
    onClose,
    isActive,
    generationId,
    reset,
    snapshot,
  };
}

module.exports = {
  createPairingSession,
  isValidPairingPhone,
  pairingError,
  selectV7Browser,
  PAIRING_CODE_TTL_MS,
  PAIRING_STARTING_TIMEOUT_MS,
  PAIRING_FAILED_RETRY_FLOOR_MS,
};
