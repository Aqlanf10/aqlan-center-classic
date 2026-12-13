import { ENROLLMENT_TARGET, enrollmentDigest } from './approval.mjs';

/** Only the CLI adapter calls this with fresh, authenticated Railway responses.
 * Never logs or returns connection material to a browser or audit record. */
export function resolveEnrollmentTargetVariables(input, actor, app, db) {
  const fail = () => { throw new Error('ENROLLMENT_AUTHENTICATED_TARGET_UNAVAILABLE'); };
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  if (!uuid.test(input.serviceId) || !uuid.test(input.databaseServiceId) || input.serviceId === input.databaseServiceId) fail();
  if (typeof actor.email !== 'string' || !actor.email.includes('@') || !Array.isArray(actor.workspaces)) fail();
  for (const [vars, service] of [[app, input.serviceId], [db, input.databaseServiceId]]) {
    if (vars.RAILWAY_PROJECT_ID !== ENROLLMENT_TARGET.projectId
      || vars.RAILWAY_ENVIRONMENT_ID !== ENROLLMENT_TARGET.environmentId || vars.RAILWAY_SERVICE_ID !== service) fail();
  }
  if (app.AQLAN_TRIAL_RAILWAY_PROJECT_ID !== ENROLLMENT_TARGET.projectId
    || app.AQLAN_TRIAL_DATABASE_NAME !== 'aqlan_center_trial') fail();
  let application, internal, publicUrl;
  try { application = new URL(app.DATABASE_URL); internal = new URL(db.DATABASE_URL); publicUrl = new URL(db.DATABASE_PUBLIC_URL); }
  catch { fail(); }
  for (const url of [application, internal, publicUrl]) {
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.username || !url.password
      || [...url.searchParams.keys()].some(k => ['host','hostaddr','service','user','password','dbname','port'].includes(k))) fail();
  }
  if (application.hostname !== internal.hostname || application.port !== internal.port
    || application.username !== internal.username || application.password !== internal.password
    || publicUrl.username !== internal.username || publicUrl.password !== internal.password) fail();
  publicUrl.pathname = '/aqlan_center_trial';
  // Reuse the application's established CA, with full certificate validation.
  // URL options must not replace this explicit node-postgres TLS configuration.
  const ca = app.PGSSL_ROOT_CERT_PEM?.trim();
  if (!ca?.startsWith('-----BEGIN CERTIFICATE-----') || !ca.endsWith('-----END CERTIFICATE-----')) fail();
  for (const url of [application, internal, publicUrl]) {
    if (['disable','no-verify'].includes(url.searchParams.get('sslmode'))) fail();
  }
  for (const key of [...publicUrl.searchParams.keys()]) {
    if (['sslmode','ssl','sslrootcert','sslcert','sslkey','sslcrl','uselibpqcompat'].includes(key.toLowerCase())) publicUrl.searchParams.delete(key);
  }
  const operatorDigest = enrollmentDigest({ email:actor.email,workspaces:actor.workspaces.map(w=>w.id).sort() });
  if (input.railwayOperatorDigest && input.railwayOperatorDigest !== operatorDigest) fail();
  return { connectionString:publicUrl.toString(), ssl:{ca:[`${ca}\n`],rejectUnauthorized:true}, operatorDigest };
}
