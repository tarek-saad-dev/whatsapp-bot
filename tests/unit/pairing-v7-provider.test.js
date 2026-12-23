'use strict';

import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const { createV7WorkerProvider } = require('../../services/drvowa/v7/v7WorkerProvider');

describe('V7 provider pairing generations', () => {
  it('starts the worker on demand, begins a generation and polls its status', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v7-pairing-test-'));
    const child = new EventEmitter();
    child.connected = true;
    let pairing = { state: 'idle' };
    const seen = [];
    child.send = vi.fn((msg) => {
      seen.push(msg.type);
      queueMicrotask(() => {
        if (msg.type === 'getStatus') {
          child.emit('message', { type: 'reply', requestId: msg.requestId, ok: true, status: { state: 'CONNECTING', ready: false, qrAvailable: false } });
        } else if (msg.type === 'beginPairing') {
          pairing = { state: 'starting' };
          child.emit('message', { type: 'reply', requestId: msg.requestId, ok: true, pairing });
        } else if (msg.type === 'getPairingStatus') {
          child.emit('message', { type: 'reply', requestId: msg.requestId, ok: true, pairing });
        } else if (msg.type === 'stop') {
          child.emit('message', { type: 'reply', requestId: msg.requestId, ok: true });
          child.connected = false;
          child.emit('exit', 0, null);
        }
      });
    });
    const provider = createV7WorkerProvider({
      accountKey: 'wa_pairing_test',
      authBaseDir: dir,
      forkFn: () => child,
      logger: { info() {}, warn() {}, error() {} },
    });
    try {
      expect(await provider.getPairingStatus()).toEqual({ state: 'idle' });
      expect(await provider.startPairing('12025550123')).toEqual({ state: 'starting' });
      pairing = { state: 'code_ready', pairingCode: 'AB12CD34', expiresAt: '2026-12-23T00:02:00.000Z' };
      expect(await provider.getPairingStatus()).toEqual(pairing);
      expect(seen).toContain('beginPairing');
      expect(seen).toContain('getPairingStatus');

      // Worker death mid-generation is reported as a failed generation.
      pairing = { state: 'awaiting_code', pairingCode: 'AB12CD34', expiresAt: '2026-12-23T00:02:00.000Z' };
      await provider.getPairingStatus();
      child.connected = false;
      child.emit('exit', 1, null);
      expect(await provider.getPairingStatus()).toEqual({ state: 'failed', errorCode: 'WORKER_EXIT' });
    } finally {
      await provider.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
