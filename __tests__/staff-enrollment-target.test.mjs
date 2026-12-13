import { expect, it } from 'vitest';
import { resolveEnrollmentTargetVariables } from '../scripts/staff-enrollment/target.mjs';
import { ENROLLMENT_TARGET } from '../scripts/staff-enrollment/approval.mjs';
function fixture() {
  const input={serviceId:'00000000-0000-4000-8000-000000000001',databaseServiceId:'00000000-0000-4000-8000-000000000002'};
  const common={RAILWAY_PROJECT_ID:ENROLLMENT_TARGET.projectId,RAILWAY_ENVIRONMENT_ID:ENROLLMENT_TARGET.environmentId};
  const actor={email:'synthetic@example.invalid',workspaces:[{id:'synthetic-workspace'}]};
  const db={...common,RAILWAY_SERVICE_ID:input.databaseServiceId,DATABASE_URL:'postgresql://synthetic:fixture@db.internal:5432/railway',DATABASE_PUBLIC_URL:'postgresql://synthetic:fixture@proxy.example.invalid:54321/railway'};
  const app={...common,RAILWAY_SERVICE_ID:input.serviceId,AQLAN_TRIAL_RAILWAY_PROJECT_ID:ENROLLMENT_TARGET.projectId,AQLAN_TRIAL_DATABASE_NAME:'aqlan_center_trial',DATABASE_URL:db.DATABASE_URL,PGSSL_ROOT_CERT_PEM:'-----BEGIN CERTIFICATE-----\nsynthetic-parser-fixture-only\n-----END CERTIFICATE-----'};
  return {input,actor,app,db};
}
it('resolves only the independently fetched matching trial database',()=>{
  const f=fixture(); const result=resolveEnrollmentTargetVariables(f.input,f.actor,f.app,f.db);
  expect(new URL(result.connectionString).pathname).toBe('/aqlan_center_trial');
  expect(result.operatorDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(result.ssl.rejectUnauthorized).toBe(true);
});
for (const [name,change] of [
  ['wrong environment',f=>{f.db.RAILWAY_ENVIRONMENT_ID='different';}],
  ['wrong project',f=>{f.app.RAILWAY_PROJECT_ID='different';}],
  ['wrong service',f=>{f.db.RAILWAY_SERVICE_ID=f.input.serviceId;}],
  ['live database name',f=>{f.app.AQLAN_TRIAL_DATABASE_NAME='aqlan_center_production';}],
  ['different internal host',f=>{f.app.DATABASE_URL=f.app.DATABASE_URL.replace('db.internal','other.internal');}],
  ['different credential',f=>{f.db.DATABASE_PUBLIC_URL=f.db.DATABASE_PUBLIC_URL.replace(':fixture@',':different@');}],
  ['connection redirection',f=>{f.db.DATABASE_PUBLIC_URL+='?host=elsewhere';}],
  ['changed operator',f=>{f.input.railwayOperatorDigest='a'.repeat(64);}],
  ['missing trusted CA',f=>{delete f.app.PGSSL_ROOT_CERT_PEM;}],
  ['TLS downgrade',f=>{f.db.DATABASE_PUBLIC_URL+='?sslmode=disable';}],
]) it(`refuses ${name}`,()=>{const f=fixture();change(f);expect(()=>resolveEnrollmentTargetVariables(f.input,f.actor,f.app,f.db)).toThrow('AUTHENTICATED_TARGET_UNAVAILABLE');});
