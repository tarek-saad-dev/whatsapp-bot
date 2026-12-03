import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createWhatsAppAccountManager } = require('../../services/drvowa/accountManager');
const { clearLoggedOutAuth } = require('../../services/drvowa/baileysAuthReset');

function setup(createProvider, resetLoggedOutAuth = vi.fn()) {
  const registry = {
    setDesiredState: vi.fn(),
    getRuntimeEngine: () => 'BAILEYS_V6',
  };
  return {
    manager: createWhatsAppAccountManager({
      createProvider,
      createV7Provider: createProvider,
      createQueue: () => ({ enqueue: vi.fn() }),
      enabled: () => true,
      authBaseDir: '/tmp/managed-accounts',
      authBaseDirV7: '/tmp/managed-v7',
      registry,
      resetLoggedOutAuth,
      logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
    }),
    registry,
    resetLoggedOutAuth,
  };
}

describe('managed account reconnection', () => {
  it('actually restarts a DISCONNECTED socket when Connect is pressed', async () => {
    const provider = {
      getStatus: () => ({ state: 'DISCONNECTED', ready: false, qrAvailable: false }),
      start: vi.fn(async () => ({ state: 'DISCONNECTED', ready: false, qrAvailable: false })),
      stop: vi.fn(),
    };
    const { manager } = setup(() => provider);
    await manager.start('salon-1');
    await manager.start('salon-1', { rePair: true });
    expect(provider.start).toHaveBeenCalledTimes(2);
  });

  it('passes explicit retry to the failed V7 provider without clearing credentials', async () => {
    const provider = {
      getStatus: () => ({ state: 'ERROR', ready: false, qrAvailable: false }),
      start: vi.fn(async () => ({ state: 'ERROR', ready: false })),
      stop: vi.fn(),
    };
    const { manager, resetLoggedOutAuth } = setup(() => provider);
    await manager.start('salon-v7', { runtimeEngine: 'BAILEYS_V7' });
    await manager.start('salon-v7', { runtimeEngine: 'BAILEYS_V7', rePair: true });
    expect(provider.start).toHaveBeenLastCalledWith({retry:true});
    expect(resetLoggedOutAuth).not.toHaveBeenCalled();
  });

  it('forwards explicit V7 retry for STARTING without QR to provider elapsed-state guard', async () => {
    const provider = {getStatus: () => ({state:'STARTING',ready:false,qrAvailable:false}),start:vi.fn(async()=>({state:'STARTING',ready:false})),stop:vi.fn()};
    const {manager,resetLoggedOutAuth}=setup(()=>provider);
    await manager.start('salon-stale', {runtimeEngine:'BAILEYS_V7'});
    await manager.start('salon-stale', {runtimeEngine:'BAILEYS_V7',rePair:true});
    expect(provider.start).toHaveBeenLastCalledWith({retry:true});
    expect(resetLoggedOutAuth).not.toHaveBeenCalled();
  });

  it('requires an explicit re-pair before clearing verified logged-out auth', async () => {
    const old = {
      getStatus: () => ({ state: 'LOGGED_OUT', ready: false }),
      start: vi.fn(async () => ({ state: 'LOGGED_OUT', ready: false })),
      stop: vi.fn(async () => ({ state: 'STOPPED', ready: false })),
    };
    const fresh = {
      getStatus: () => ({ state: 'QR_REQUIRED', ready: false, qrAvailable: true }),
      start: vi.fn(async () => ({ state: 'QR_REQUIRED', ready: false, qrAvailable: true })),
      stop: vi.fn(),
    };
    const createProvider = vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(fresh);
    const { manager, resetLoggedOutAuth } = setup(createProvider);
    expect((await manager.start('salon-2')).state).toBe('LOGGED_OUT');
    expect((await manager.start('salon-2')).state).toBe('LOGGED_OUT');
    expect(resetLoggedOutAuth).not.toHaveBeenCalled();
    expect((await manager.start('salon-2', { rePair: true })).state).toBe('QR_REQUIRED');
    expect(old.stop).toHaveBeenCalledTimes(1);
    expect(resetLoggedOutAuth).toHaveBeenCalledWith('/tmp/managed-accounts/salon-2');
    expect(fresh.start).toHaveBeenCalledTimes(1);
  });

  it('repairs a logged-out session detected on the initial start after reboot', async () => {
    const old = {
      getStatus: () => ({ state: 'STOPPED', ready: false }),
      start: vi.fn(async () => ({ state: 'LOGGED_OUT', ready: false })),
      stop: vi.fn(),
    };
    const fresh = {
      getStatus: () => ({ state: 'QR_REQUIRED', ready: false }),
      start: vi.fn(async () => ({ state: 'QR_REQUIRED', ready: false })),
      stop: vi.fn(),
    };
    const { manager, registry, resetLoggedOutAuth } = setup(vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(fresh));
    expect((await manager.start('salon-3', { rePair: true })).state).toBe('QR_REQUIRED');
    expect(resetLoggedOutAuth).toHaveBeenCalledTimes(1);
    // The old provider's logout hook may have set STOPPED just before reset.
    expect(registry.setDesiredState).toHaveBeenLastCalledWith(
      'salon-3', 'RUNNING', { runtimeEngine: 'BAILEYS_V6' },
    );
  });

  it('coalesces overlapping start requests per account', async () => {
    let completeStart;
    const provider = {
      getStatus: () => ({ state: 'STARTING', ready: false }),
      start: vi.fn(() => new Promise((resolve) => { completeStart = resolve; })),
      stop: vi.fn(),
    };
    const { manager } = setup(() => provider);
    const first = manager.start('salon-4');
    const second = manager.start('salon-4');
    completeStart({ state: 'QR_REQUIRED', ready: false });
    await Promise.all([first, second]);
    expect(provider.start).toHaveBeenCalledTimes(1);
  });

  it('explicit unlink logs out and stops before resetting only that account; next connect creates fresh QR',async()=>{
    const order=[];
    const old={getStatus:()=>({state:'READY',ready:true}),start:vi.fn(async()=>({state:'READY',ready:true})),logout:vi.fn(async()=>{order.push('logout')}),stop:vi.fn(async()=>{order.push('stop');return {state:'STOPPED',ready:false}})};
    const fresh={getStatus:()=>({state:'QR_REQUIRED',ready:false}),start:vi.fn(async()=>({state:'QR_REQUIRED',ready:false,qrAvailable:true}))};
    const reset=vi.fn(()=>order.push('reset'));
    const {manager}=setup(vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(fresh),reset);
    await manager.start('salon-unlink');
    expect((await manager.unlink('salon-unlink')).state).toBe('STOPPED');
    expect(order).toEqual(['logout','stop','reset']);
    expect(reset).toHaveBeenCalledWith('/tmp/managed-accounts/salon-unlink');
    expect((await manager.start('salon-unlink',{rePair:true})).state).toBe('QR_REQUIRED');
  });
  it('never resets credentials on logout failure or ordinary operational stop',async()=>{
    const provider={getStatus:()=>({state:'READY',ready:true}),start:vi.fn(async()=>({state:'READY',ready:true})),logout:vi.fn(async()=>{throw Error('logout failed')}),stop:vi.fn(async()=>({state:'STOPPED',ready:false}))};
    const {manager,resetLoggedOutAuth}=setup(()=>provider);
    await manager.start('salon-unlink-failure');
    await expect(manager.unlink('salon-unlink-failure')).rejects.toThrow('logout failed');
    expect(resetLoggedOutAuth).not.toHaveBeenCalled();
    await manager.stop('salon-unlink-failure');
    expect(resetLoggedOutAuth).not.toHaveBeenCalled();
  });

  it('automatic recovery is fenced by desired state, QR, and logout; never clears auth',async()=>{
    let state='ERROR',desired='RUNNING',recoverEligible=true;
    const provider={getStatus:()=>({state,ready:state==='READY',qrAvailable:state==='QR_REQUIRED',recoveryEligible:recoverEligible}),start:vi.fn(async()=>({state,ready:false})),stop:vi.fn()};
    const registry={getDesiredState:()=>desired,getRuntimeEngine:()=> 'BAILEYS_V7',setDesiredState:vi.fn()};
    const reset=vi.fn();
    const manager=createWhatsAppAccountManager({enabled:()=>true,registry,createV7Provider:()=>provider,resetLoggedOutAuth:reset,createQueue:()=>({getStats:()=>({active:0,queued:0})})});
    await manager.start('wa_recover',{runtimeEngine:'BAILEYS_V7'});
    expect(await manager.recoverConnection('wa_recover')).toBe(true);
    expect(provider.start).toHaveBeenLastCalledWith({retry:true,automatic:true});
    desired='STOPPED';expect(await manager.recoverConnection('wa_recover')).toBe(false);
    desired='RUNNING';state='QR_REQUIRED';expect(await manager.recoverConnection('wa_recover')).toBe(false);
    state='LOGGED_OUT';expect(await manager.recoverConnection('wa_recover')).toBe(false);
    state='ERROR';recoverEligible=false;expect(await manager.recoverConnection('wa_recover')).toBe(false);
    expect(reset).not.toHaveBeenCalled();
  });

  it('keeps inbox, labels, and idempotency files while cleaning Baileys auth only', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drvo-reauth-'));
    try {
      for (const name of [
        'creds.json', 'session-123.json', 'app-state-sync-key-42.json',
        'inbox-spool.json', 'outbound-idempotency.json', 'lid-phone-map.json',
      ]) fs.writeFileSync(path.join(dir, name), '{}');
      expect(clearLoggedOutAuth(dir)).toBe(3);
      for (const name of ['creds.json', 'session-123.json', 'app-state-sync-key-42.json']) {
        expect(fs.existsSync(path.join(dir, name))).toBe(false);
      }
      for (const name of ['inbox-spool.json', 'outbound-idempotency.json', 'lid-phone-map.json']) {
        expect(fs.existsSync(path.join(dir, name))).toBe(true);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
