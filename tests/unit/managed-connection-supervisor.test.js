import {describe,it,expect,vi} from 'vitest';
import {createRequire} from 'module';
const require=createRequire(import.meta.url);
const {createManagedConnectionSupervisor}=require('../../services/drvowa/managedConnectionSupervisor');
describe('managed connection supervisor',()=>{
 it('recovers only eligible RUNNING accounts, with backoff and no retries on QR or logout',async()=>{
  let now=0;const statuses={good:{ready:true},qr:{state:'QR_REQUIRED',qrAvailable:true},bad:{state:'ERROR',recoveryEligible:true},logged:{state:'LOGGED_OUT'},terminal:{state:'ERROR',recoveryEligible:false}};
  const manager={status:key=>statuses[key],recoverConnection:vi.fn(async()=>true)};
  const registry={listRunningEntries:()=>Object.keys(statuses).map(accountKey=>({accountKey}))};
  const s=createManagedConnectionSupervisor({manager,registry,now:()=>now,logger:{info(){},warn(){}}});
  await s.tick();await s.tick();expect(manager.recoverConnection.mock.calls).toEqual([['bad']]);
  now=120000;await s.tick();expect(manager.recoverConnection).toHaveBeenCalledTimes(2);
  statuses.bad={ready:true};now=999999;await s.tick();expect(manager.recoverConnection).toHaveBeenCalledTimes(2);
  s.stop();statuses.bad={state:'ERROR',recoveryEligible:true};await s.tick();expect(manager.recoverConnection).toHaveBeenCalledTimes(2);
 });
});
