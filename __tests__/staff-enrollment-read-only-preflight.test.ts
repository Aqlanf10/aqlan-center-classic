import type { PeerCertificate } from 'node:tls';
import { describe,it,expect,vi } from 'vitest';
import { inspectReadOnlyMetadata,METADATA_SQL,runReadOnlyPreflight } from '../scripts/staff-enrollment/read-only-preflight.mts';
import { PRIVATE_ENROLLMENT_POLICY } from '../scripts/staff-enrollment/private-transport.mjs';
const hostname='synthetic.railway.internal';
const expected={oid:'12345',cluster:'1234567890123456789'};
function fixture(patch:Record<string,unknown>={}) {
 const row={name:PRIVATE_ENROLLMENT_POLICY.databaseName,...expected,version:'180006',read_only:'on',ssl:true,...patch};
 const query=vi.fn(async(_q:{text:string;query_timeout:number})=>({rows:[row]}));
 const stream={authorized:true,encrypted:true,servername:hostname,getPeerCertificate:()=>({subjectaltname:`DNS:${hostname}`} as PeerCertificate)};
 return {query,connection:{stream}};
}
describe('metadata-only operator preflight',()=>{
 it('uses bounded read-only catalog SQL and rolls back; returns only bounded digest',async()=>{
  const c=fixture(); const result=await inspectReadOnlyMetadata(c,expected,hostname);
  expect(result).toEqual({status:'read-only-verified-not-authorizing',identityDigest:expect.stringMatching(/^[a-f0-9]{64}$/),tlsVerified:true});
  expect(c.query.mock.calls.map(([q])=>q.text)).toEqual(['BEGIN READ ONLY',"SET LOCAL statement_timeout = '2s'","SET LOCAL idle_in_transaction_session_timeout = '3s'",METADATA_SQL,'ROLLBACK']);
  expect(c.query.mock.calls.every(([q])=>q.query_timeout===2000)).toBe(true);
 });
 for(const patch of [{name:'wrong'},{oid:'98765'},{cluster:'987654321'},{version:'170001'},{read_only:'off'},{ssl:false}])
  it(`rejects metadata mismatch ${Object.keys(patch)[0]} and rolls back`,async()=>{
   const c=fixture(patch); await expect(inspectReadOnlyMetadata(c,expected,hostname)).rejects.toThrow('ENROLLMENT_READ_ONLY_PREFLIGHT_REQUIRED');
   expect(c.query.mock.calls.at(-1)?.[0].text).toBe('ROLLBACK');
  });
 for(const patch of [{authorized:false},{encrypted:false},{servername:'wrong'},{getPeerCertificate:()=>({subjectaltname:'DNS:wrong'})}])
  it(`rejects TLS mismatch ${Object.keys(patch)[0]} before SQL`,async()=>{
   const c=fixture(); Object.assign(c.connection.stream,patch);
   await expect(inspectReadOnlyMetadata(c,expected,hostname)).rejects.toThrow('ENROLLMENT_READ_ONLY_PREFLIGHT_REQUIRED'); expect(c.query).not.toHaveBeenCalled();
  });
 it('rejects absent independent cluster identity before SQL',async()=>{
  const c=fixture(); await expect(inspectReadOnlyMetadata(c,{...expected,cluster:''},hostname)).rejects.toThrow(); expect(c.query).not.toHaveBeenCalled();
 });
 it('sanitizes denied pg_control_system and rolls back',async()=>{
  const c=fixture(); c.query.mockImplementation(async q=>{if(q.text===METADATA_SQL)throw new Error('secret synthetic diagnostic'); return {rows:[]};});
  await expect(inspectReadOnlyMetadata(c,expected,hostname)).rejects.toThrow(/^ENROLLMENT_READ_ONLY_PREFLIGHT_REQUIRED$/);
  expect(c.query.mock.calls.at(-1)?.[0].text).toBe('ROLLBACK');
 });
 it('fails closed when rollback fails',async()=>{
  const c=fixture(); const original=c.query.getMockImplementation()!;
  c.query.mockImplementation(async q=>{if(q.text==='ROLLBACK')throw new Error('private');return original(q);});
  await expect(inspectReadOnlyMetadata(c,expected,hostname)).rejects.toThrow(/^ENROLLMENT_READ_ONLY_PREFLIGHT_REQUIRED$/);
 });
 it('rejects no runtime and user-selected endpoints',async()=>{
  await expect(runReadOnlyPreflight(['preflight'])).rejects.toThrow('ENROLLMENT_REVIEWED_PRIVATE_ADAPTER_REQUIRED');
  await expect(runReadOnlyPreflight(['preflight','https://synthetic.invalid'])).rejects.toThrow('ENROLLMENT_READ_ONLY_PREFLIGHT_REQUIRED');
 });
});
