'use strict';

import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { createBaileysTransport } = require('../../services/transport/baileys/baileysTransport');

const PHONE = '12025550123';
const dirs = [];

function makeTransport({ registered = false, fetchVersion } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pairing-transport-'));
  dirs.push(dir);
  const sockets = [];
  const configs = [];
  const auth = { registered };
  const transport = createBaileysTransport({
    authDir: path.join(dir, 'auth'),
    lidMapFile: path.join(dir, 'lid.json'),
    quarantineFile: path.join(dir, 'quarantine.json'),
    spool: { getStats: () => ({}), listRecent: () => [] },
    deliveryWorker: { start() {}, stop() {}, getStatus: () => ({}) },
    outboundObservedPoster: {},
    logger: { info() {}, warn() {}, error() {} },
    printQrToTerminal: false,
    useAuthState: async () => ({
      state: { creds: { registered: auth.registered } },
      saveCreds: async () => {},
    }),
    fetchVersion: fetchVersion || (async () => ({ version: [2, 3000, 1] })),
    makeSocket: (config) => {
      configs.push(config);
      const socket = {
        ev: new EventEmitter(),
        authState: { creds: { registered: auth.registered } },
        requestPairingCode: vi.fn(async () => 'AB12CD34'),
        end: vi.fn(async () => {}),
        logout: vi.fn(async () => {}),
        sendMessage: vi.fn(async () => ({ key: { id: 'x' } })),
      };
      sockets.push(socket);
      return socket;
    },
  });
  return { transport, sockets, configs, auth };
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('V6 transport phone pairing generations', () => {
  it('begin returns starting immediately, first QR auto-requests once, status delivers the code', async () => {
    const { transport, sockets, configs } = makeTransport();
    const snapshot = transport.beginPairing(PHONE);
    expect(snapshot).toEqual({ state: 'starting' });
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    expect(configs[0].browser).toBeUndefined();
    expect(configs[0].syncFullHistory).toBe(false);
    expect(configs[0].markOnlineOnConnect).toBe(false);

    sockets[0].ev.emit('connection.update', { qr: 'qr-1' });
    await vi.waitFor(() => expect(transport.getPairingStatus().state).toBe('code_ready'));
    expect(sockets[0].requestPairingCode).toHaveBeenCalledTimes(1);
    expect(sockets[0].requestPairingCode).toHaveBeenCalledWith(PHONE);

    const delivered = transport.getPairingStatus();
    expect(delivered.state).toBe('awaiting_code');
    expect(delivered.pairingCode).toBe('AB12CD34');
    expect(typeof delivered.expiresAt).toBe('string');

    // QR rotation never re-requests within the generation.
    sockets[0].ev.emit('connection.update', { qr: 'qr-2' });
    await new Promise((r) => setImmediate(r));
    expect(sockets[0].requestPairingCode).toHaveBeenCalledTimes(1);
    await transport.stop();
  });

  it('515 during setup reconnects transparently without re-requesting, then connected', async () => {
    const { transport, sockets, auth } = makeTransport();
    transport.beginPairing(PHONE);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0].ev.emit('connection.update', { qr: 'qr-1' });
    await vi.waitFor(() => expect(transport.getPairingStatus().pairingCode).toBe('AB12CD34'));

    auth.registered = true;
    sockets[0].ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 515 } } },
    });
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(transport.getPairingStatus().pairingCode).toBe('AB12CD34');

    sockets[1].ev.emit('connection.update', { qr: 'qr-after-515' });
    await new Promise((r) => setImmediate(r));
    expect(sockets[1].requestPairingCode).not.toHaveBeenCalled();

    sockets[1].ev.emit('connection.update', { connection: 'open' });
    expect(transport.getPairingStatus()).toEqual({ state: 'connected' });
    await transport.stop();
  });

  it('parallel begins for the same phone create one socket and one native request', async () => {
    const { transport, sockets } = makeTransport();
    const results = [
      transport.beginPairing(PHONE),
      transport.beginPairing(PHONE),
      transport.beginPairing(PHONE),
    ];
    expect(results.every((r) => r.state === 'starting')).toBe(true);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    await new Promise((r) => setImmediate(r));
    expect(sockets).toHaveLength(1);
    sockets[0].ev.emit('connection.update', { qr: 'qr-1' });
    await vi.waitFor(() => expect(transport.getPairingStatus().pairingCode).toBe('AB12CD34'));
    expect(sockets[0].requestPairingCode).toHaveBeenCalledTimes(1);
    await transport.stop();
  });

  it('registered ready session returns connected without recycling the socket', async () => {
    const { transport, sockets } = makeTransport({ registered: true });
    await transport.start();
    sockets[0].ev.emit('connection.update', { connection: 'open' });
    expect(transport.beginPairing(PHONE)).toEqual({ state: 'connected' });
    await new Promise((r) => setImmediate(r));
    expect(sockets).toHaveLength(1);
    expect(sockets[0].requestPairingCode).not.toHaveBeenCalled();
    await transport.stop();
  });

  it('registered offline session fails ALREADY_REGISTERED without disturbing its socket', async () => {
    const { transport, sockets } = makeTransport({ registered: true });
    await transport.start();
    expect(transport.beginPairing(PHONE)).toEqual({ state: 'failed', errorCode: 'ALREADY_REGISTERED' });
    await new Promise((r) => setImmediate(r));
    expect(sockets).toHaveLength(1);
    expect(sockets[0].requestPairingCode).not.toHaveBeenCalled();
    await transport.stop();
  });

  it('terminal disconnect during setup fails the generation with a safe errorCode', async () => {
    const { transport, sockets } = makeTransport();
    transport.beginPairing(PHONE);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0].ev.emit('connection.update', { qr: 'qr-1' });
    await vi.waitFor(() => expect(transport.getPairingStatus().pairingCode).toBe('AB12CD34'));
    sockets[0].ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 440 } } },
    });
    expect(transport.getPairingStatus()).toEqual({ state: 'failed', errorCode: 'PAIRING_DISCONNECTED' });
    await transport.stop();
  });

  it('version fetch failure falls back to the bundled version instead of blocking pairing', async () => {
    const { transport, sockets, configs } = makeTransport({
      fetchVersion: async () => { throw new Error('network down'); },
    });
    expect(transport.beginPairing(PHONE)).toEqual({ state: 'starting' });
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    expect(configs[0].version).toBeUndefined();
    sockets[0].ev.emit('connection.update', { qr: 'qr-1' });
    await vi.waitFor(() => expect(transport.getPairingStatus().pairingCode).toBe('AB12CD34'));
    await transport.stop();
  });

  it('invalid phone is rejected and status is idle before any generation', async () => {
    const { transport } = makeTransport();
    expect(transport.getPairingStatus()).toEqual({ state: 'idle' });
    expect(() => transport.beginPairing('+12025550123')).toThrowError(
      expect.objectContaining({ code: 'INVALID_PAIRING_PHONE' }),
    );
    await transport.stop();
  });
});


describe('V6 receiver proof on synthetic live socket only',()=>{
 it('observes current open PN identity and never reads stored creds or sends',async()=>{
  const {transport,sockets}=makeTransport({registered:true});const nonce='N'.repeat(43);
  await transport.start(); const socket=sockets[0];socket.user={id:'12025550123:1@s.whatsapp.net'};socket.ws={isOpen:true,readyState:1};
  expect(transport.receiverOwnershipProof('+12025550123',nonce).matched).toBe(false);
  socket.ev.emit('connection.update',{connection:'open'});
  expect(transport.receiverOwnershipProof('+12025550123',nonce)).toEqual({matched:true,observedAtMs:expect.any(Number),nonce});
  socket.user.id='12025550123@lid';expect(transport.receiverOwnershipProof('+12025550123',nonce).matched).toBe(false);
  delete socket.user;socket.authState.creds.me={id:'12025550123@s.whatsapp.net'};
  expect(transport.receiverOwnershipProof('+12025550123',nonce).matched).toBe(false);
  expect(socket.sendMessage).not.toHaveBeenCalled();expect(socket.requestPairingCode).not.toHaveBeenCalled();
  await transport.stop();expect(transport.receiverOwnershipProof('+12025550123',nonce).matched).toBe(false);
 });
});
