import test from 'node:test';
import assert from 'node:assert/strict';
import pairing from '../../../services/drvowa/pairingCode.js';

const PHONE = '12025550123';
const OTHER_PHONE = '442071234567';

function setup(options = {}) {
  let time = 1_000_000;
  const events = [];
  const session = pairing.createPairingSession({
    now: () => time,
    onDiagnostic: event => events.push(event),
    ...options,
  });
  return {
    session,
    events,
    advance: ms => { time += ms; },
    now: () => time,
  };
}

function fakeSocket(code = 'AB12CD34') {
  const socket = {
    calls: 0,
    authState: { creds: { registered: false } },
    requestPairingCode: async () => { socket.calls++; return code; },
  };
  return socket;
}

test('begin starts a generation and returns starting immediately; invalid phone rejected', () => {
  const f = setup();
  assert.deepEqual(f.session.snapshot(), { state: 'idle' });
  assert.throws(() => f.session.begin('+12025550123'), { code: 'INVALID_PAIRING_PHONE' });
  const result = f.session.begin(PHONE);
  assert.equal(result.action, 'new');
  assert.deepEqual(result.snapshot, { state: 'starting' });
});

test('requests the code automatically at first QR, once per generation across QR rotations', async () => {
  const f = setup();
  f.session.begin(PHONE);
  const socket = fakeSocket();
  await f.session.onQr({ socket, registered: false });
  await f.session.onQr({ socket, registered: false });
  await f.session.onQr({ socket, registered: false });
  assert.equal(socket.calls, 1);
  const ready = f.session.snapshot({ deliver: true });
  assert.equal(ready.state, 'code_ready');
  assert.equal(ready.pairingCode, 'AB12CD34');
  assert.equal(ready.expiresAt, new Date(f.now() + pairing.PAIRING_CODE_TTL_MS).toISOString());
  // After delivery the generation is awaiting entry; code still served.
  const awaiting = f.session.snapshot({ deliver: true });
  assert.equal(awaiting.state, 'awaiting_code');
  assert.equal(awaiting.pairingCode, 'AB12CD34');
});

test('never requests a code for a registered session', async () => {
  const f = setup();
  f.session.begin(PHONE);
  const socket = fakeSocket();
  assert.equal(await f.session.onQr({ socket, registered: true }), false);
  assert.equal(socket.calls, 0);
  assert.deepEqual(f.session.snapshot(), { state: 'failed', errorCode: 'ALREADY_REGISTERED' });
});

test('same-phone begin reuses the generation; different phone supersedes it', async () => {
  const f = setup();
  const first = f.session.begin(PHONE);
  const again = f.session.begin(PHONE);
  assert.equal(again.action, 'reuse');
  assert.equal(again.generation, first.generation);
  const socket = fakeSocket();
  await f.session.onQr({ socket, registered: false });
  const reused = f.session.begin(PHONE);
  assert.equal(reused.action, 'reuse');
  assert.equal(reused.snapshot.pairingCode, 'AB12CD34');
  const superseded = f.session.begin(OTHER_PHONE);
  assert.equal(superseded.action, 'new');
  assert.notEqual(superseded.generation, first.generation);
  assert.deepEqual(superseded.snapshot, { state: 'starting' });
});

test('515 during setup reconnects within the generation without re-requesting the code', async () => {
  const f = setup();
  f.session.begin(PHONE);
  const socket = fakeSocket();
  await f.session.onQr({ socket, registered: false });
  assert.deepEqual(f.session.onClose(515), { reconnect: true });
  // Reconnected socket emits QR (creds now registered): no second request.
  const nextSocket = fakeSocket('ZZ99YY88');
  await f.session.onQr({ socket: nextSocket, registered: true });
  assert.equal(nextSocket.calls, 0);
  assert.equal(f.session.snapshot().pairingCode, 'AB12CD34');
  f.session.onOpen();
  assert.deepEqual(f.session.snapshot(), { state: 'connected' });
});

test('515 closing the socket mid-request retries the request on the next QR', async () => {
  const f = setup();
  f.session.begin(PHONE);
  let rejectRequest;
  const dyingSocket = {
    requestPairingCode: () => new Promise((_, reject) => { rejectRequest = reject; }),
  };
  const pending = f.session.onQr({ socket: dyingSocket, registered: false });
  assert.deepEqual(f.session.onClose(515), { reconnect: true });
  rejectRequest(Object.assign(new Error('closed'), { output: { statusCode: 515 } }));
  await pending;
  assert.deepEqual(f.session.snapshot(), { state: 'starting' });
  const socket = fakeSocket();
  await f.session.onQr({ socket, registered: false });
  assert.equal(socket.calls, 1);
  assert.equal(f.session.snapshot().state, 'code_ready');
});

test('terminal disconnect fails the generation with a safe errorCode', async () => {
  const f = setup();
  f.session.begin(PHONE);
  const socket = fakeSocket();
  await f.session.onQr({ socket, registered: false });
  assert.deepEqual(f.session.onClose(440), { reconnect: false });
  assert.deepEqual(f.session.snapshot(), { state: 'failed', errorCode: 'PAIRING_DISCONNECTED' });

  const g = setup();
  g.session.begin(PHONE);
  assert.deepEqual(g.session.onClose(401), { reconnect: false });
  assert.deepEqual(g.session.snapshot(), { state: 'failed', errorCode: 'LOGGED_OUT' });
});

test('expired code allows a fresh generation on the next begin', async () => {
  const f = setup();
  f.session.begin(PHONE);
  const socket = fakeSocket();
  await f.session.onQr({ socket, registered: false });
  f.advance(pairing.PAIRING_CODE_TTL_MS);
  assert.deepEqual(f.session.snapshot(), { state: 'expired' });
  const next = f.session.begin(PHONE);
  assert.equal(next.action, 'new');
  const nextSocket = fakeSocket('CD34EF56');
  await f.session.onQr({ socket: nextSocket, registered: false });
  assert.equal(f.session.snapshot().pairingCode, 'CD34EF56');
});

test('generation with no code expires after the starting timeout', () => {
  const f = setup();
  f.session.begin(PHONE);
  f.advance(pairing.PAIRING_STARTING_TIMEOUT_MS);
  assert.deepEqual(f.session.snapshot(), { state: 'expired' });
  assert.equal(f.session.begin(PHONE).action, 'new');
});

test('failed generation enforces only a short retry floor', async () => {
  const f = setup();
  f.session.begin(PHONE);
  const socket = fakeSocket();
  socket.requestPairingCode = async () => { throw Object.assign(new Error('secret detail'), { output: { statusCode: 428 } }); };
  await f.session.onQr({ socket, registered: false });
  assert.deepEqual(f.session.snapshot(), { state: 'failed', errorCode: 'PAIRING_CODE_FAILED' });
  const blocked = f.session.begin(PHONE);
  assert.equal(blocked.action, 'blocked');
  assert.equal(blocked.snapshot.state, 'failed');
  f.advance(pairing.PAIRING_FAILED_RETRY_FLOOR_MS);
  assert.equal(f.session.begin(PHONE).action, 'new');
});

test('connected generation is reused only while the account is connected', async () => {
  const f = setup();
  f.session.begin(PHONE);
  const socket = fakeSocket();
  await f.session.onQr({ socket, registered: false });
  f.session.onOpen();
  assert.equal(f.session.begin(OTHER_PHONE, { accountConnected: true }).action, 'reuse');
  assert.equal(f.session.begin(OTHER_PHONE, { accountConnected: false }).action, 'new');
});

test('diagnostics never contain the phone, code or raw error content', async () => {
  const f = setup();
  f.session.begin(PHONE);
  const socket = fakeSocket();
  socket.requestPairingCode = async () => {
    throw Object.assign(new Error(`private AB12CD34 ${PHONE}`), { output: { statusCode: 428 } });
  };
  await f.session.onQr({ socket, registered: false });
  const serialized = JSON.stringify(f.events);
  assert.ok(!serialized.includes(PHONE));
  assert.ok(!serialized.includes('AB12CD34'));
  assert.ok(f.events.some(event => event.stage === 'native_request_failed' && event.upstreamStatus === 428));
});

test('selectV7Browser: default for pairing generations, preserved otherwise', () => {
  const Browsers = { ubuntu: name => ['Ubuntu', name, '22.04'] };
  assert.equal(pairing.selectV7Browser(Browsers, false, { pairingGeneration: true }), undefined);
  assert.equal(pairing.selectV7Browser(Browsers, true, { pairingGeneration: true }), undefined);
  assert.equal(pairing.selectV7Browser(Browsers, false)[1], 'Chrome');
  assert.equal(pairing.selectV7Browser(Browsers, true)[1], 'DRVOWA-Baileys-V7');
  assert.equal(pairing.selectV7Browser(Browsers, undefined)[1], 'DRVOWA-Baileys-V7');
});
