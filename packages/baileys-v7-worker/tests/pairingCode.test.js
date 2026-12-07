import test from 'node:test';
import assert from 'node:assert/strict';
import pairing from '../../../services/drvowa/pairingCode.js';

function setup() {
  let calls = 0, time = 0, ready = true;
  let socket = { authState: { creds: { registered: false } }, requestPairingCode: async () => { calls++; return 'AB12CD34'; } };
  const request = pairing.createPairingCodeRequester({ getSocket: () => socket, isPairing: () => ready, now: () => time });
  return { request, socket, calls: () => calls, advance: () => { time += 120_000; }, replace: () => { socket = null; }, unready: () => { ready = false; } };
}
test('requires valid international phone and an unregistered pairing socket', async () => {
  const f = setup();
  await assert.rejects(f.request('+201234567890'), { code: 'INVALID_PAIRING_PHONE' });
  f.socket.authState.creds.registered = true;
  await assert.rejects(f.request('201234567890'), { code: 'PAIRING_NOT_READY' });
  assert.equal(f.calls(), 0);
});
test('returns native code, suppresses repeat requests, allows retry after cooldown', async () => {
  const f = setup();
  assert.equal(await f.request('201234567890'), 'AB12CD34');
  await assert.rejects(f.request('201234567890'), { code: 'PAIRING_RATE_LIMITED' });
  f.advance();
  assert.equal(await f.request('201234567890'), 'AB12CD34');
  assert.equal(f.calls(), 2);
});
test('rejects stale socket results and sanitizes upstream errors', async () => {
  const f = setup();
  f.socket.requestPairingCode = async () => { f.replace(); return 'AB12CD34'; };
  await assert.rejects(f.request('201234567890'), { code: 'PAIRING_NOT_READY' });
  const g = setup();
  g.socket.requestPairingCode = async () => { throw new Error('secret detail'); };
  await assert.rejects(g.request('201234567890'), { code: 'PAIRING_CODE_FAILED', message: 'WhatsApp pairing code unavailable' });
});
