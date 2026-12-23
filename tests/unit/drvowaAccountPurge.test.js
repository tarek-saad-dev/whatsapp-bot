import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { createWhatsAppAccountManager } = require('../../services/drvowa/accountManager');
const { createManagedAccountRegistry } = require('../../services/drvowa/managedAccountRegistry');
const { purgeAccountAuthDir } = require('../../services/drvowa/accountPurge');
const { CONNECTION_STATES } = require('../../services/drvowa/connectionStates');

function fakeProviderFactory({ logoutFails = false } = {}) {
  return function createProvider({ accountKey, authBaseDir }) {
    const authDir = path.join(authBaseDir, accountKey);
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, 'creds.json'), '{}');
    fs.writeFileSync(path.join(authDir, 'inbox-spool.json'), '[]');
    let state = CONNECTION_STATES.STOPPED;
    return {
      accountKey,
      authDir,
      async start() { state = CONNECTION_STATES.READY; return this.getStatus(); },
      async stop() { state = CONNECTION_STATES.STOPPED; return this.getStatus(); },
      async logout() {
        if (logoutFails) throw new Error('logout boom');
        state = CONNECTION_STATES.LOGGED_OUT;
      },
      getStatus() {
        return {
          accountKey,
          state,
          ready: state === CONNECTION_STATES.READY,
          qrAvailable: false,
          lastConnectedAt: null,
          lastDisconnectAt: null,
          lastDisconnectCode: null,
          lastErrorCode: null,
          reconnectAttempts: 0,
          authDir,
        };
      },
      getQr() { return null; },
      async send() { return { success: true }; },
    };
  };
}

describe('DRVOWA runtime account purge', () => {
  let tmpDir;
  let v6Dir;
  let v7Dir;
  let registry;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drvowa-purge-'));
    v6Dir = path.join(tmpDir, 'v6');
    v7Dir = path.join(tmpDir, 'v7');
    fs.mkdirSync(v6Dir, { recursive: true });
    fs.mkdirSync(v7Dir, { recursive: true });
    registry = createManagedAccountRegistry({ filePath: path.join(tmpDir, 'registry.json') });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeManager(overrides = {}) {
    return createWhatsAppAccountManager({
      enabled: () => true,
      authBaseDir: v6Dir,
      authBaseDirV7: v7Dir,
      registry,
      createProvider: fakeProviderFactory(overrides),
      createV7Provider: fakeProviderFactory(overrides),
      logger: { info() {}, warn() {}, error() {} },
    });
  }

  function seedAuth(base, key) {
    const dir = path.join(base, key);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'creds.json'), '{}');
    fs.writeFileSync(path.join(dir, 'session-1.json'), '{}');
    return dir;
  }

  it('purges live session, both engine auth dirs, and registry entry only for that account', async () => {
    const manager = makeManager();
    await manager.start('cut-salon');
    await manager.start('other-acc');
    // Stale competing V7 session for the same account.
    seedAuth(v7Dir, 'cut-salon');
    expect(registry.listEntries().map((e) => e.accountKey).sort())
      .toEqual(['cut-salon', 'other-acc']);

    const result = await manager.purge('cut-salon');

    expect(result).toMatchObject({
      existed: true,
      complete: true,
      stopped: true,
      loggedOut: true,
      registryRemoved: true,
      failures: [],
    });
    expect(result.authDirs.v6.removed).toBe(true);
    expect(result.authDirs.v7.removed).toBe(true);
    expect(fs.existsSync(path.join(v6Dir, 'cut-salon'))).toBe(false);
    expect(fs.existsSync(path.join(v7Dir, 'cut-salon'))).toBe(false);
    expect(manager.listAccountKeys()).toEqual(['other-acc']);
    expect(registry.listEntries().map((e) => e.accountKey)).toEqual(['other-acc']);
    expect(fs.existsSync(path.join(v6Dir, 'other-acc', 'creds.json'))).toBe(true);
  });

  it('is idempotent: purging an unknown or already-purged account succeeds as not found', async () => {
    const manager = makeManager();
    const first = await manager.purge('never-existed');
    expect(first).toMatchObject({ existed: false, complete: true, failures: [] });

    await manager.start('gone-soon');
    await manager.purge('gone-soon');
    const second = await manager.purge('gone-soon');
    expect(second).toMatchObject({ existed: false, complete: true, failures: [] });
  });

  it('rejects malicious account keys and never deletes outside the auth base', async () => {
    const manager = makeManager();
    const outside = path.join(tmpDir, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'keep.json'), '{}');

    await expect(manager.purge('../outside')).rejects.toMatchObject({ code: 'INVALID_ACCOUNT_KEY' });
    await expect(manager.purge('a/b')).rejects.toMatchObject({ code: 'INVALID_ACCOUNT_KEY' });
    expect(purgeAccountAuthDir(v6Dir, '..%2foutside').errorCode).toBe('INVALID_ACCOUNT_KEY');
    expect(fs.existsSync(path.join(outside, 'keep.json'))).toBe(true);
  });

  it('refuses a symlinked auth dir instead of following it', async () => {
    const real = seedAuth(tmpDir, 'real-target');
    fs.symlinkSync(real, path.join(v6Dir, 'linked-acc'), 'dir');
    const result = purgeAccountAuthDir(v6Dir, 'linked-acc');
    expect(result).toMatchObject({ existed: true, removed: false, errorCode: 'UNSAFE_AUTH_DIR' });
    expect(fs.existsSync(path.join(real, 'creds.json'))).toBe(true);
  });

  it('reports partial failure when a V7 owner lock is held, pins registry STOPPED, retry completes', async () => {
    const manager = makeManager();
    seedAuth(v6Dir, 'orphan-acc');
    const v7 = seedAuth(v7Dir, 'orphan-acc');
    fs.writeFileSync(path.join(v7, '.owner.lock'), 'held');
    registry.setDesiredState('orphan-acc', 'RUNNING', { runtimeEngine: 'BAILEYS_V7' });

    const result = await manager.purge('orphan-acc');
    expect(result.complete).toBe(false);
    expect(result.failures).toContainEqual({ stage: 'auth_dir_v7', code: 'AUTH_DIR_OWNED' });
    expect(result.authDirs.v6.removed).toBe(true);
    expect(fs.existsSync(v7)).toBe(true);
    // Registry entry was removed, so boot recovery cannot resurrect it.
    expect(registry.listEntries()).toEqual([]);

    fs.unlinkSync(path.join(v7, '.owner.lock'));
    const retry = await manager.purge('orphan-acc');
    expect(retry).toMatchObject({ existed: true, complete: true, failures: [] });
    expect(fs.existsSync(v7)).toBe(false);
  });

  it('surfaces logout failure but still stops and purges', async () => {
    const manager = makeManager({ logoutFails: true });
    await manager.start('flaky-acc');
    const result = await manager.purge('flaky-acc');
    expect(result.complete).toBe(false);
    expect(result.failures).toContainEqual({ stage: 'logout', code: 'LOGOUT_FAILED' });
    expect(result.stopped).toBe(true);
    expect(fs.existsSync(path.join(v6Dir, 'flaky-acc'))).toBe(false);
    expect(registry.listEntries()).toEqual([]);
  });

  it('listSessions merges registry, live, and orphan auth dirs with masked keys', async () => {
    const manager = makeManager();
    await manager.start('live-account');
    seedAuth(v7Dir, 'orphan-session');
    registry.setDesiredState('stopped-account', 'STOPPED', { runtimeEngine: 'BAILEYS_V6' });

    const sessions = manager.listSessions();
    expect(sessions).toHaveLength(3);
    const serialized = JSON.stringify(sessions);
    expect(serialized).not.toContain('live-account');
    expect(serialized).not.toContain(tmpDir);
    const orphan = sessions.find((s) => s.authPresent.v7 && !s.inRegistry);
    expect(orphan).toMatchObject({ live: false, state: CONNECTION_STATES.STOPPED });
    const live = sessions.find((s) => s.live);
    expect(live).toMatchObject({ state: CONNECTION_STATES.READY, inRegistry: true });
  });
});
