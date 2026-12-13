/** Trusted operator composition only. No credential loader, public route or activation. */
import { pathToFileURL } from 'node:url';
import { checkServerIdentity } from 'node:tls';
import { ENROLLMENT_TARGET, enrollmentDigest } from './approval.mjs';
import { PRIVATE_ENROLLMENT_POLICY, resolvePrivateEnrollmentTarget, withPrivateEnrollmentClient } from './private-transport.mjs';
import { resolveRailwayServiceInstance, type RailwayReadTransport, type ReviewedOperator } from './railway-instance-resolver.mts';
import { createNativeSshDriver } from './native-ssh-driver.mjs';

const fail = (): never => { throw new Error('ENROLLMENT_READ_ONLY_PREFLIGHT_REQUIRED'); };
export const METADATA_SQL = `SELECT pg_catalog.current_database() AS name,
 (SELECT oid::text FROM pg_catalog.pg_database WHERE datname=pg_catalog.current_database()) AS oid,
 (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS cluster,
 pg_catalog.current_setting('server_version_num') AS version,
 pg_catalog.current_setting('transaction_read_only') AS read_only,
 (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_catalog.pg_backend_pid()) AS ssl`;
interface MetadataClient {
 query(options: { text: string; query_timeout: number }): Promise<{ rows: Record<string, unknown>[] }>;
 connection?: { stream?: { authorized?: boolean; encrypted?: boolean; servername?: string;
 getPeerCertificate?: () => Parameters<typeof checkServerIdentity>[1] } };
}
interface ExpectedIdentity { oid: string; cluster: string }
/** expected is independently reviewed operator evidence, never learned from this connection.
 * Only catalog/control metadata, within a read-only transaction; no staff tables. */
export async function inspectReadOnlyMetadata(client: MetadataClient, expected: ExpectedIdentity, hostname: string) {
 let begun=false;
 try {
  if (!/^[1-9][0-9]{0,9}$/.test(expected?.oid) || !/^[1-9][0-9]{0,19}$/.test(expected?.cluster)
   || !/^[-a-z0-9]+\.railway\.internal$/.test(hostname)) fail();
  const stream=client.connection?.stream;
  if (!stream?.encrypted || stream.authorized!==true || stream.servername!==hostname
   || typeof stream.getPeerCertificate!=='function' || checkServerIdentity(hostname,stream.getPeerCertificate())) fail();
  const query=(text:string)=>client.query({text,query_timeout:2000});
  await query('BEGIN READ ONLY'); begun=true;
  await query("SET LOCAL statement_timeout = '2s'");
  await query("SET LOCAL idle_in_transaction_session_timeout = '3s'");
  const {rows}=await query(METADATA_SQL);
  const row=rows[0];
  if(rows.length!==1 || row.name!==PRIVATE_ENROLLMENT_POLICY.databaseName || row.oid!==expected.oid
   || row.cluster!==expected.cluster || typeof row.version!=='string' || !/^18[0-9]{4}$/.test(row.version)
   || row.read_only!=='on' || row.ssl!==true) fail();
  // Return no inventory, credentials, identifiers or query output. This is not issuance authority.
  return Object.freeze({status:'read-only-verified-not-authorizing',identityDigest:enrollmentDigest({name:row.name,oid:row.oid,cluster:row.cluster}),tlsVerified:true});
 } catch { fail(); }
 finally {
  if(begun) { try { await client.query({text:'ROLLBACK',query_timeout:2000}); } catch { fail(); } }
 }
}
interface OperatorAdapter {
 transport: RailwayReadTransport;
 operator: Readonly<ReviewedOperator>;
 authenticatedTarget(): Promise<{ actor: object; app: Record<string,string>; db: Record<string,string>; expected: ExpectedIdentity }>;
 reviewedSshTrust(): Promise<Record<string, unknown>>;
}
/** adapter is reviewed local CODE, never a CLI flag, environment module, JSON receipt or URL. */
export async function runReadOnlyPreflight(argv: string[], adapter?: OperatorAdapter) {
 if(argv.length!==1 || argv[0]!=='preflight') fail();
 if(!adapter || typeof adapter.authenticatedTarget!=='function' || typeof adapter.reviewedSshTrust!=='function')
  throw new Error('ENROLLMENT_REVIEWED_PRIVATE_ADAPTER_REQUIRED');
 try {
  const input={...ENROLLMENT_TARGET,...PRIVATE_ENROLLMENT_POLICY,railwayOperatorDigest:adapter.operator.operatorDigest};
  const {actor,app,db,expected}=await adapter.authenticatedTarget();
  const handle=resolvePrivateEnrollmentTarget(input,actor,app,db);
  const upstream=new URL(db.DATABASE_URL);
  if (decodeURIComponent(upstream.pathname)!=='/'+PRIVATE_ENROLLMENT_POLICY.databaseName
   || decodeURIComponent(new URL(app.DATABASE_URL).pathname)!=='/'+PRIVATE_ENROLLMENT_POLICY.databaseName) fail();
  const hostname=upstream.hostname, port=Number(upstream.port||5432);
  const identity=Object.freeze({...expected});
  const driver=createNativeSshDriver({operatorDigest:adapter.operator.operatorDigest,resolveAttestation:async()=>{
   const trust=await adapter.reviewedSshTrust();
   const binding=await resolveRailwayServiceInstance(adapter.transport,adapter.operator);
   // Fixed binding wins over trust-file metadata; no arbitrary instance or upstream.
   return {...trust,...binding,hostname,port};
  }});
  return await withPrivateEnrollmentClient(handle,driver,(client:MetadataClient)=>inspectReadOnlyMetadata(client,identity,hostname));
 } catch { fail(); }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
 runReadOnlyPreflight(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result))).catch(()=>{
  console.error('ENROLLMENT_REVIEWED_READ_ONLY_RUNTIME_REQUIRED'); process.exitCode=1;
 });
