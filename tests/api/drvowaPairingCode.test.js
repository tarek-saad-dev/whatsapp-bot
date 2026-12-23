'use strict';

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const TOKEN = 'pairing-api-test-token';

describe('DRVOWA pairing-code generation API', () => {
  let app;
  let resetManager;
  let tmpDir;
  let pairing;

  beforeEach(() => {
    vi.resetModules();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drvowa-pairing-api-'));
    process.env.DRVOWA_MULTI_ACCOUNT_ENABLED = 'true';
    process.env.DRVOWA_RUNTIME_TOKEN = TOKEN;
    process.env.DRVOWA_MANAGED_REGISTRY_FILE = path.join(tmpDir, 'runtime-registry.json');

    ({ app } = require('../../server.js'));
    const drvowa = require('../../services/drvowa');
    resetManager = drvowa._resetWhatsAppAccountManagerForTests;
    const { createWhatsAppAccountManager } = require('../../services/drvowa/accountManager');
    const registry = drvowa.createManagedAccountRegistry({
      filePath: process.env.DRVOWA_MANAGED_REGISTRY_FILE,
    });

    pairing = { snapshot: { state: 'idle' }, beginCalls: [] };
    resetManager(createWhatsAppAccountManager({
      enabled: () => true,
      authBaseDir: path.join(tmpDir, 'accounts'),
      registry,
      createProvider: ({ accountKey, authBaseDir }) => ({
        accountKey,
        authDir: path.join(authBaseDir, accountKey),
        async start() { return this.getStatus(); },
        async stop() { return { ...this.getStatus(), state: 'STOPPED', ready: false }; },
        getStatus() {
          return {
            accountKey, state: 'QR_REQUIRED', ready: false, qrAvailable: true,
            lastConnectedAt: null, lastDisconnectAt: null, lastDisconnectCode: null,
            lastErrorCode: null, reconnectAttempts: 0,
          };
        },
        getQr() { return null; },
        async send() { return { success: true }; },
        startPairing(phoneNumber) {
          pairing.beginCalls.push(phoneNumber);
          if (pairing.snapshot.state === 'idle') pairing.snapshot = { state: 'starting' };
          return { ...pairing.snapshot, internalSecret: 'must-not-leak' };
        },
        getPairingStatus() {
          return { ...pairing.snapshot, internalSecret: 'must-not-leak' };
        },
      }),
    }));
  }, 30_000);

  afterEach(() => {
    resetManager(null);
    delete process.env.DRVOWA_MULTI_ACCOUNT_ENABLED;
    delete process.env.DRVOWA_RUNTIME_TOKEN;
    delete process.env.DRVOWA_MANAGED_REGISTRY_FILE;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const auth = (req) => req.set('Authorization', `Bearer ${TOKEN}`);

  it('GET returns idle before any generation and requires S2S auth', async () => {
    const unauthenticated = await request(app).get('/api/accounts/wa_pair/pairing-code');
    expect(unauthenticated.status).toBe(401);
    const res = await auth(request(app).get('/api/accounts/wa_pair/pairing-code'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, state: 'idle' });
    expect(res.headers['cache-control']).toContain('no-store');
  });

  it('POST validates the phone number', async () => {
    const res = await auth(request(app).post('/api/accounts/wa_pair/pairing-code'))
      .send({ phoneNumber: '+12025550123' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, code: 'INVALID_PAIRING_PHONE' });
    expect(pairing.beginCalls).toHaveLength(0);
  });

  it('POST starts a generation and returns immediately; GET delivers the code', async () => {
    const started = await auth(request(app).post('/api/accounts/wa_pair/pairing-code'))
      .send({ phoneNumber: '12025550123' });
    expect(started.status).toBe(200);
    expect(started.body).toEqual({ success: true, state: 'starting' });
    expect(pairing.beginCalls).toEqual(['12025550123']);

    pairing.snapshot = {
      state: 'code_ready',
      pairingCode: 'AB12CD34',
      expiresAt: '2026-12-23T00:02:00.000Z',
    };
    const ready = await auth(request(app).get('/api/accounts/wa_pair/pairing-code'));
    expect(ready.body).toEqual({
      success: true,
      state: 'code_ready',
      pairingCode: 'AB12CD34',
      expiresAt: '2026-12-23T00:02:00.000Z',
    });

    pairing.snapshot = { state: 'awaiting_code', pairingCode: 'AB12CD34', expiresAt: '2026-12-23T00:02:00.000Z' };
    const awaiting = await auth(request(app).get('/api/accounts/wa_pair/pairing-code'));
    expect(awaiting.body.state).toBe('awaiting_code');
    expect(awaiting.body.pairingCode).toBe('AB12CD34');

    pairing.snapshot = { state: 'connected' };
    const connected = await auth(request(app).get('/api/accounts/wa_pair/pairing-code'));
    expect(connected.body).toEqual({ success: true, state: 'connected' });
  });

  it('failed generations surface a safe errorCode and never internal fields', async () => {
    pairing.snapshot = { state: 'failed', errorCode: 'PAIRING_DISCONNECTED', pairingCode: 'AB12CD34' };
    const res = await auth(request(app).post('/api/accounts/wa_pair/pairing-code'))
      .send({ phoneNumber: '12025550123' });
    expect(res.body).toEqual({ success: true, state: 'failed', errorCode: 'PAIRING_DISCONNECTED' });
  });
});
