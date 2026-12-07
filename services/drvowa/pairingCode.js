'use strict';

// New sessions must present a supported browser for phone-number pairing.
// Preserve the existing browser description for already registered V7 sessions.
function selectV7Browser(Browsers, registered) {
  return Browsers.ubuntu(registered === false ? 'Chrome' : 'DRVOWA-Baileys-V7');
}

function pairingError(code, status = 409) {
  return Object.assign(new Error('WhatsApp pairing code unavailable'), { code, status });
}

function createPairingCodeRequester({ getSocket, isPairing, now = Date.now, onDiagnostic = () => {} }) {
  let attempt = null;
  function diagnostic(stage, detail = {}) {
    // Fixed event names, booleans and numeric status only. Never log raw errors,
    // credentials, phone numbers, account keys, QR payloads or pairing codes.
    try { onDiagnostic({ stage, ...detail }); } catch { /* logging must not affect pairing */ }
  }
  return async function requestPairingCode(phoneNumber) {
    if (typeof phoneNumber !== 'string' || !/^[1-9]\d{6,14}$/.test(phoneNumber)) {
      diagnostic('invalid_phone');
      throw pairingError('INVALID_PAIRING_PHONE', 400);
    }
    const current = getSocket();
    const available = () => current && current === getSocket() && isPairing()
      && current.authState?.creds?.registered === false;
    if (!available()) {
      diagnostic('not_ready', { socketPresent: Boolean(current), registered: current?.authState?.creds?.registered === true });
      throw pairingError('PAIRING_NOT_READY');
    }
    // A retired socket's cooldown must not block a new pairing generation.
    if (attempt?.socket !== current) attempt = { socket: current, pending: false, nextAllowed: 0 };
    const active = attempt;
    if (active.pending || now() < active.nextAllowed) {
      diagnostic('rate_limited');
      throw pairingError('PAIRING_RATE_LIMITED', 429);
    }
    active.pending = true;
    active.nextAllowed = now() + 30_000;
    const startedAt = now();
    diagnostic('native_request_started');
    try {
      let code;
      try { code = await current.requestPairingCode(phoneNumber); }
      catch (error) {
        const status = error?.output?.statusCode ?? error?.statusCode;
        diagnostic('native_request_failed', { upstreamStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null });
        throw pairingError('PAIRING_CODE_FAILED', 502);
      }
      if (!available()) {
        diagnostic('socket_replaced_or_closed');
        throw pairingError('PAIRING_NOT_READY');
      }
      if (typeof code !== 'string' || !/^[A-Z0-9]{8}$/i.test(code)) {
        diagnostic('invalid_native_response');
        throw pairingError('PAIRING_CODE_FAILED', 502);
      }
      active.nextAllowed = now() + 120_000;
      diagnostic('code_generated', { elapsedMs: Math.max(0, now() - startedAt) });
      return code;
    } finally { active.pending = false; }
  };
}
module.exports = { createPairingCodeRequester, pairingError, selectV7Browser };
