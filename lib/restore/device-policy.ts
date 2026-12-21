import path from "node:path";
import { readTrustedDeviceArchiveKeys } from "./device-archive-trust";
import { databaseProjectScope } from "../database-scope";
import { resolveBackupDirectory } from "../backupVolume";
import { restoreClientConfigFor, type RestoreClientTls } from "./client-config";

export const DEVICE_RESTORE_CHUNK_BYTES = 1024 * 1024;
export const DEVICE_RESTORE_MAX_BYTES = 192 * 1024 * 1024;
export const DEVICE_RESTORE_MAX_TAR_BYTES = 384 * 1024 * 1024;

type Env = Record<string, string | undefined>;
export function deviceRestoreConfig(env: Env = process.env) {
  if (env.DEVICE_RESTORE_ENABLED !== "true") return null;
  const classification = env.DATABASE_ENVIRONMENT?.trim().toLowerCase();
  const hosted = Boolean(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_ID || env.RAILWAY_SERVICE_ID || env.RAILWAY_ENVIRONMENT);
  if (hosted) {
    const environmentId = env.RAILWAY_ENVIRONMENT_ID?.trim();
    if (databaseProjectScope(env) !== "correct-project" || !environmentId ||
        environmentId !== env.DEVICE_RESTORE_RAILWAY_ENVIRONMENT_ID?.trim() ||
        (classification && classification !== "staging")) return null;
  } else if (classification !== "test") return null;
  // Only the isolated Classic trial may accept writer-format files without an external signature.
  const portable = hosted ? env.RAILWAY_ENVIRONMENT_NAME === "classic-test" &&
    env.RAILWAY_PROJECT_ID === "2e4d5c88-e954-45b2-b714-b17d497ada4e" &&
    env.RAILWAY_ENVIRONMENT_ID === "aaa30ab0-259a-4799-949c-49aac83f3f32"
    : env.DEVICE_RESTORE_PORTABLE === "true";
  const digest = env.DEVICE_RESTORE_TRUSTED_SHA256 ?? "";
  const bytes = Number(env.DEVICE_RESTORE_TRUSTED_BYTES);
  const hasLegacyPin = env.DEVICE_RESTORE_TRUSTED_SHA256 !== undefined || env.DEVICE_RESTORE_TRUSTED_BYTES !== undefined;
  const validLegacyPin = /^[a-f0-9]{64}$/.test(digest) && Number.isSafeInteger(bytes) &&
    bytes > 0 && bytes <= DEVICE_RESTORE_MAX_BYTES;
  const trustedKeys = readTrustedDeviceArchiveKeys(env.DEVICE_RESTORE_TRUSTED_SIGNING_KEYS);
  if (!trustedKeys || (hasLegacyPin && !validLegacyPin) || (!portable && !validLegacyPin && !trustedKeys.size) ||
      env.DEVICE_RESTORE_PRIVATE_TARGET !== "true") return null;
  try {
    const active = new URL(env.DATABASE_URL ?? "");
    const url = new URL(env.DEVICE_RESTORE_DATABASE_URL ?? "");
    const localTest = !hosted && url.hostname === "127.0.0.1";
    if ((!hosted && !localTest) || !["postgres:", "postgresql:"].includes(url.protocol) || !url.username ||
        !["postgres:", "postgresql:"].includes(active.protocol) || !active.hostname ||
        url.hash || url.search || url.pathname === active.pathname || !/^\/aqlan_restore_[a-z0-9_]{1,40}$/.test(url.pathname) ||
        (!localTest && (!/^[a-z0-9-]+\.railway\.internal$/.test(url.hostname) ||
          active.hostname.toLowerCase() === url.hostname.toLowerCase())) ||
        (localTest && (active.hostname !== "127.0.0.1" || !active.port || !url.port || active.port === url.port))) return null;
    // Do not allow ambient libpq settings to redirect or change this connection.
    if (["PGHOST","PGHOSTADDR","PGPORT","PGDATABASE","PGSERVICE","PGSERVICEFILE","PGOPTIONS",
      "PGSSLMODE","PGSSLROOTCERT","PGSSLCERT","PGSSLKEY"].some((key) => env[key] !== undefined)) return null;
    const privateCa = env.DEVICE_RESTORE_TLS_ROOT_CERT_PEM?.trim();
    // A remote device target has its own trust anchor. Never widen or replace
    // the trust configured for the application database to make this work.
    if (!localTest && (!privateCa || privateCa === env.PGSSL_ROOT_CERT_PEM?.trim())) return null;
    const tls: RestoreClientTls | undefined = localTest ? undefined : { rootCertPem: privateCa! };
    restoreClientConfigFor(url.toString(), tls);
    const root = env.DEVICE_RESTORE_PRIVATE_DIR ?? "";
    const documents = env.DOCUMENTS_DIR ?? "";
    const backup = env.RAILWAY_VOLUME_MOUNT_PATH ?? "";
    if (!path.isAbsolute(root) || root !== path.resolve(root) || root === path.parse(root).root ||
        !path.isAbsolute(documents) || (backup && !path.isAbsolute(backup))) return null;
    const overlaps = (p: string) => root === p || root.startsWith(p + path.sep) || p.startsWith(root + path.sep);
    if (overlaps(path.resolve(documents)) || overlaps(path.join(process.cwd(), "public")) ||
        (backup && (root === path.resolve(backup) || overlaps(resolveBackupDirectory(backup))))) return null;
    return { portable, root, bytes: validLegacyPin ? bytes : 0, digest, trustedKeys, url: url.toString(), ...(tls ? { tls } : {}) };
  } catch {
    return null;
  }
}
