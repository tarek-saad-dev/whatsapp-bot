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

test('selects a supported browser only for unregistered V7 sessions', () => {
  const Browsers = { ubuntu: name => ['Ubuntu', name, '22.04'] };
  assert.equal(pairing.selectV7Browser(Browsers, false)[1], 'Chrome');
  assert.equal(pairing.selectV7Browser(Browsers, true)[1], 'DRVOWA-Baileys-V7');
  assert.equal(pairing.selectV7Browser(Browsers, undefined)[1], 'DRVOWA-Baileys-V7');
});
test('new socket generation is not blocked by the previous generation cooldown', async () => {
  const make = () => ({ authState: { creds: { registered: false } }, requestPairingCode: async () => 'AB12CD34' });
  let socket = make();
  const request = pairing.createPairingCodeRequester({ getSocket: () => socket, isPairing: () => true, now: () => 1 });
  await request('12025550123');
  await assert.rejects(request('12025550123'), { code: 'PAIRING_RATE_LIMITED' });
  socket = make();
  assert.equal(await request('12025550123'), 'AB12CD34');
});
test('diagnostics disclose only safe status metadata and never native error content', async () => {
  const events = [];
  const socket = { authState: { creds: { registered: false } }, requestPairingCode: async () => { throw Object.assign(new Error('private credential AB12CD34 12025550123'), { output: { statusCode: 428 } }); } };
  const request = pairing.createPairingCodeRequester({ getSocket: () => socket, isPairing: () => true, onDiagnostic: event => events.push(event) });
  await assert.rejects(request('12025550123'), { code: 'PAIRING_CODE_FAILED' });
  assert.deepEqual(events, [{ stage: 'native_request_started' }, { stage: 'native_request_failed', upstreamStatus: 428 }]);
});
