/** Private administrative transport, wired only through a trusted injected CLI adapter.
 * Target provenance and the production SSH driver require independent review.
 * The driver is trusted operator code, never a URL or configuration from a user.
 */
import { Client } from 'pg';
import { checkServerIdentity } from 'node:tls';
import { ENROLLMENT_TARGET, enrollmentDigest } from './approval.mjs';
export const PRIVATE_ENROLLMENT_POLICY = Object.freeze({
  serviceId: '9c707851-4f2a-4cd9-9af9-b34f7564f582',
  databaseServiceId: 'aee07f68-84ac-4939-8301-1a2fe4da635f',
  databaseName: 'aqlan_center_trial_reset',
});
const targets = new WeakMap();
const refuse = () => { throw new Error('ENROLLMENT_PRIVATE_TARGET_REQUIRED'); };

/** Called only with fresh authenticated control-plane responses by a future
 * reviewed operator adapter. It cannot authorize enrollment or mint owner proof.
 * Configuration anchors do not prove a live connection or authorize commit.
 */
export function resolvePrivateEnrollmentTarget(input, actor, app, db) {
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  if (input.projectId !== ENROLLMENT_TARGET.projectId || input.environmentId !== ENROLLMENT_TARGET.environmentId
    || input.serviceId !== PRIVATE_ENROLLMENT_POLICY.serviceId || input.databaseServiceId !== PRIVATE_ENROLLMENT_POLICY.databaseServiceId
    || !uuid.test(input.serviceId) || !uuid.test(input.databaseServiceId) || input.serviceId === input.databaseServiceId
    || typeof actor.email !== 'string' || !actor.email.includes('@') || !Array.isArray(actor.workspaces)) refuse();
  for (const [vars, id] of [[app, input.serviceId], [db, input.databaseServiceId]]) {
    if (vars.RAILWAY_PROJECT_ID !== ENROLLMENT_TARGET.projectId
      || vars.RAILWAY_ENVIRONMENT_ID !== ENROLLMENT_TARGET.environmentId || vars.RAILWAY_SERVICE_ID !== id) refuse();
  }
  if (app.AQLAN_TRIAL_RAILWAY_PROJECT_ID !== ENROLLMENT_TARGET.projectId
    || app.AQLAN_TRIAL_DATABASE_NAME !== PRIVATE_ENROLLMENT_POLICY.databaseName) refuse();
  let application, internal;
  try { application = new URL(app.DATABASE_URL); internal = new URL(db.DATABASE_URL); } catch { refuse(); }
  for (const url of [application, internal]) {
    // No URI options can redirect the connection or override our TLS policy.
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.username || !url.password
      || url.search || url.hash || !/^[-a-z0-9]+\.railway\.internal$/.test(url.hostname)) refuse();
  }
  if (application.hostname !== internal.hostname || application.port !== internal.port
    || application.username !== internal.username || application.password !== internal.password
    || internal.hostname !== db.RAILWAY_PRIVATE_DOMAIN) refuse();
  const port = Number(internal.port || 5432);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) refuse();
  const ca = app.PGSSL_ROOT_CERT_PEM?.trim();
  if (!ca?.startsWith('-----BEGIN CERTIFICATE-----') || !ca.endsWith('-----END CERTIFICATE-----')) refuse();
  const operatorDigest = enrollmentDigest({ email: actor.email, workspaces: actor.workspaces.map(w => w.id).sort() });
  if (input.railwayOperatorDigest && input.railwayOperatorDigest !== operatorDigest) refuse();
  const handle = Object.freeze({});
  targets.set(handle, Object.freeze({ hostname: internal.hostname, port,
    user: decodeURIComponent(internal.username), password: decodeURIComponent(internal.password),
    database: PRIVATE_ENROLLMENT_POLICY.databaseName, ca, operatorDigest }));
  return handle;
}

/** Own the complete transport/client lifetime, including failed opens and TLS
 * errors. No local endpoint can be supplied in a mapping/plan. An authenticated
 * SSH driver must derive its service instance separately; none is installed here.
 */
export async function withPrivateEnrollmentClient(handle, driver, operation) {
  const target = targets.get(handle);
  if (!target || typeof driver?.open !== 'function' || typeof driver?.close !== 'function'
    || typeof operation !== 'function') refuse();
  let client, connectionFailed = false;
  try {
    const endpoint = await driver.open(Object.freeze({ hostname: target.hostname, port: target.port }));
    if (endpoint?.host !== '127.0.0.1' || !Number.isSafeInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535
      || endpoint.upstreamHost !== target.hostname || endpoint.upstreamPort !== target.port) refuse();
    client = new Client({ host: endpoint.host, port: endpoint.port, user: target.user, password: target.password,
      database: target.database, connectionTimeoutMillis: 5000,
      ssl: { ca: target.ca, rejectUnauthorized: true, servername: target.hostname,
        checkServerIdentity: (name, certificate) => name === target.hostname
          ? checkServerIdentity(target.hostname, certificate) : new Error('ENROLLMENT_PRIVATE_TLS_NAME') } });
    let rejectConnection;
    const connectionLost = new Promise((_, reject) => { rejectConnection = reject; });
    // pg can emit an idle-client error as well as rejecting an in-flight query.
    // Keep a listener until teardown; neither path may crash the operator process.
    connectionLost.catch(() => {});
    client.on('error', () => {
      connectionFailed = true;
      rejectConnection(new Error('ENROLLMENT_PRIVATE_CONNECTION_LOST'));
    });
    await client.connect();
    const { rows: [identity] } = await client.query('SELECT current_database() AS name');
    if (identity.name !== target.database) refuse();
    return await Promise.race([Promise.resolve().then(() => operation(client, Object.freeze({ operatorDigest: target.operatorDigest }))), connectionLost]);
  } catch (error) {
    if (['ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'SELF_SIGNED_CERT_IN_CHAIN',
      'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED'].includes(error?.code)
      || error?.message === 'ENROLLMENT_PRIVATE_TLS_NAME')
      throw new Error('ENROLLMENT_PRIVATE_TLS_REQUIRED');
    // Never leak driver diagnostics, connection credentials or SQL row contents.
    throw new Error('ENROLLMENT_PRIVATE_TRANSPORT_FAILED');
  } finally {
    let cleanupFailed = false;
    try { if (client) await client.end(); } catch { cleanupFailed = true; }
    try { await driver.close(); } catch { cleanupFailed = true; }
    if (cleanupFailed) throw new Error('ENROLLMENT_PRIVATE_TRANSPORT_CLOSE_FAILED');
    if (connectionFailed) throw new Error('ENROLLMENT_PRIVATE_TRANSPORT_FAILED');
  }
}
