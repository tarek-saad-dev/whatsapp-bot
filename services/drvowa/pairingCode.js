'use strict';

// Never retain the returned code or phone in our state/logs. One request per
// account worker/transport at a time; never touch registered credentials.
function pairingError(code, status = 409) {
  return Object.assign(new Error('WhatsApp pairing code unavailable'), { code, status });
}
function createPairingCodeRequester({ getSocket, isPairing, now = Date.now }) {
  let pending = false;
  let nextAllowed = 0;
  return async function requestPairingCode(phoneNumber) {
    if (typeof phoneNumber !== 'string' || !/^[1-9]\d{6,14}$/.test(phoneNumber))
      throw pairingError('INVALID_PAIRING_PHONE', 400);
    const current = getSocket();
    const available = () => current && current === getSocket() && isPairing()
      && current.authState?.creds?.registered === false;
    if (!available()) throw pairingError('PAIRING_NOT_READY');
    if (pending || now() < nextAllowed) throw pairingError('PAIRING_RATE_LIMITED', 429);
    pending = true;
    nextAllowed = now() + 30_000;
    try {
      let code;
      try { code = await current.requestPairingCode(phoneNumber); }
      catch { throw pairingError('PAIRING_CODE_FAILED', 502); }
      if (!available()) throw pairingError('PAIRING_NOT_READY');
      if (typeof code !== 'string' || !/^[A-Z0-9]{8}$/i.test(code))
        throw pairingError('PAIRING_CODE_FAILED', 502);
      // Keep the same pairing attempt stable during the browser display window.
      nextAllowed = now() + 120_000;
      return code;
    } finally { pending = false; }
  };
}
module.exports = { createPairingCodeRequester, pairingError };
