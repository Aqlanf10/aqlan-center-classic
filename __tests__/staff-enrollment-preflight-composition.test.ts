import {it,expect,vi,beforeEach} from 'vitest';
const hooks=vi.hoisted(()=>({resolve:vi.fn(),target:vi.fn(),driver:vi.fn(),withClient:vi.fn()}));
vi.mock('../scripts/staff-enrollment/railway-instance-resolver.mts',()=>({resolveRailwayServiceInstance:hooks.resolve}));
vi.mock('../scripts/staff-enrollment/native-ssh-driver.mjs',()=>({createNativeSshDriver:hooks.driver}));
vi.mock('../scripts/staff-enrollment/private-transport.mjs',async importOriginal=>{
 const original=await importOriginal<typeof import('../scripts/staff-enrollment/private-transport.mjs')>();
 return {...original,resolvePrivateEnrollmentTarget:hooks.target,withPrivateEnrollmentClient:hooks.withClient};
});
import {runReadOnlyPreflight} from '../scripts/staff-enrollment/read-only-preflight.mts';
import {PRIVATE_ENROLLMENT_POLICY} from '../scripts/staff-enrollment/private-transport.mjs';
const host='synthetic.railway.internal';
function adapter(){return {
 transport:{read:vi.fn()},operator:{userId:'synthetic',workspaceId:'synthetic',operatorDigest:'a'.repeat(64)},
 authenticatedTarget:vi.fn(async()=>({actor:{},app:{DATABASE_URL:`postgres://synthetic:synthetic@${host}/${PRIVATE_ENROLLMENT_POLICY.databaseName}`},db:{DATABASE_URL:`postgres://synthetic:synthetic@${host}/${PRIVATE_ENROLLMENT_POLICY.databaseName}`},expected:{oid:'12345',cluster:'1234567890123456789'}})),
 reviewedSshTrust:vi.fn(async()=>({instanceId:'untrusted',hostname:'untrusted',port:9999,identityFile:'synthetic'}))
};}
beforeEach(()=>{
 vi.clearAllMocks();hooks.target.mockReturnValue({});hooks.driver.mockReturnValue({});
 hooks.resolve.mockResolvedValue({instanceId:'verified',operatorDigest:'a'.repeat(64)});
 hooks.withClient.mockResolvedValue({status:'synthetic-transport'});
});
it('composes trusted target, validated resolver and owned private client without overriding binding',async()=>{
 const a=adapter(); await runReadOnlyPreflight(['preflight'],a);
 expect(hooks.target).toHaveBeenCalledOnce();expect(hooks.withClient).toHaveBeenCalledOnce();
 const config=hooks.driver.mock.calls[0][0];
 const result=await config.resolveAttestation();
 expect(hooks.resolve).toHaveBeenCalledWith(a.transport,a.operator);
 expect(result).toEqual({instanceId:'verified',operatorDigest:'a'.repeat(64),hostname:host,port:5432,identityFile:'synthetic'});
});
it('sanitizes authenticated transport errors before creating driver',async()=>{
 const a=adapter();a.authenticatedTarget.mockRejectedValue(new Error('secret fixture'));
 await expect(runReadOnlyPreflight(['preflight'],a)).rejects.toThrow(/^ENROLLMENT_READ_ONLY_PREFLIGHT_REQUIRED$/);
 expect(hooks.driver).not.toHaveBeenCalled();
});
it('refuses differing logical database URL before creating driver',async()=>{
 const a=adapter();const data=await a.authenticatedTarget();data.app.DATABASE_URL=`postgres://synthetic:synthetic@${host}/wrong`;a.authenticatedTarget.mockResolvedValue(data);
 await expect(runReadOnlyPreflight(['preflight'],a)).rejects.toThrow();expect(hooks.driver).not.toHaveBeenCalled();
});
