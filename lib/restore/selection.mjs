import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

// A single-replica, offline switch only. No request changes a running pool.
// The launcher obtains endpoints from Railway, never from the uploaded file.
export function isClassicTrial(env) {
  return env.RAILWAY_PROJECT_ID === "2e4d5c88-e954-45b2-b714-b17d497ada4e" &&
    env.RAILWAY_ENVIRONMENT_ID === "aaa30ab0-259a-4799-949c-49aac83f3f32" &&
    env.RAILWAY_SERVICE_ID === "97fafe21-529e-48dd-baa5-b3e5a876362a" &&
    env.RAILWAY_ENVIRONMENT_NAME === "classic-test" &&
    env.AQLAN_TRIAL_RAILWAY_PROJECT_ID === env.RAILWAY_PROJECT_ID &&
    env.DEVICE_RESTORE_RAILWAY_ENVIRONMENT_ID === env.RAILWAY_ENVIRONMENT_ID &&
    env.DEVICE_RESTORE_ENABLED === "true" && env.DEVICE_RESTORE_PRIVATE_TARGET === "true" &&
    (!env.DATABASE_ENVIRONMENT || env.DATABASE_ENVIRONMENT === "staging");
}
export function recoveryTargetKey(url, ca) {
  return createHash("sha256").update(url).update(ca ?? "").digest("hex");
}
function signature(env, state) {
  if (!isClassicTrial(env) || !env.SESSION_SECRET || env.SESSION_SECRET.length < 32 ||
      !env.DATABASE_URL || !env.DOCUMENTS_DIR || !env.DEVICE_RESTORE_PRIVATE_DIR ||
      !env.DEVICE_RESTORE_TLS_ROOT_CERT_PEM || !env.DEVICE_RESTORE_DATABASE_URL ||
      !state || state.phase !== "complete" || !state.eligible || !state.portableBytes ||
      !Number.isSafeInteger(state.actorId) || state.actorId <= 0 ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(state.id) ||
      state.targetKey !== recoveryTargetKey(new URL(env.DEVICE_RESTORE_DATABASE_URL).toString(), env.DEVICE_RESTORE_TLS_ROOT_CERT_PEM.trim())) {
    throw Error("Recovery selection unavailable");
  }
  return createHmac("sha256", env.SESSION_SECRET).update(JSON.stringify([
    "classic-recovery-1", state.id, state.actorId, state.targetKey, state.archiveSha256,
    env.RAILWAY_ENVIRONMENT_ID, env.DEVICE_RESTORE_PRIVATE_DIR, env.DOCUMENTS_DIR, env.DATABASE_URL,
    env.AQLAN_TRIAL_DATABASE_NAME, env.CLINIC_OWNER_USER_ID, state.approvedAt,
  ])).digest("hex");
}
export function authorizeSelection(env, state) {
  return { ...state, approved: true, selection: signature(env, state) };
}
export async function selectedEnvironment(env) {
  if (!isClassicTrial(env) || !env.DEVICE_RESTORE_PRIVATE_DIR || env.DEVICE_RESTORE_FORCE_ORIGINAL === "true") return null;
  const root = env.DEVICE_RESTORE_PRIVATE_DIR;
  let state;
  try { state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!state.approved) return null;
  const docs = path.join(root, "documents-" + state.id);
  const target = new URL(env.DEVICE_RESTORE_DATABASE_URL);
  const expected = signature(env, state);
  if (!/^[a-f0-9]{64}$/.test(state.selection) ||
      !timingSafeEqual(Buffer.from(expected), Buffer.from(state.selection)) ||
      !/^\/aqlan_restore_[a-z0-9_]{1,40}$/.test(target.pathname) ||
      !/^postgres(ql)?:$/.test(target.protocol) || target.search || target.hash ||
      !/^[a-z0-9-]+\.railway\.internal$/.test(target.hostname) ||
      target.hostname === new URL(env.DATABASE_URL).hostname ||
      !env.RAILWAY_VOLUME_MOUNT_PATH || !root.startsWith(env.RAILWAY_VOLUME_MOUNT_PATH + "/") ||
      root === env.DOCUMENTS_DIR || docs === env.DOCUMENTS_DIR) throw Error("Invalid recovery selection");
  for (const dir of [root, docs]) {
    const stat = await lstat(dir);
    if (await realpath(dir) !== dir || !stat.isDirectory() || (stat.mode & 0o077) ||
        (process.getuid && stat.uid !== process.getuid())) throw Error("Recovery directory unavailable");
  }
  return {
    DATABASE_URL: target.toString(), AQLAN_TRIAL_DATABASE_NAME: target.pathname.slice(1),
    DOCUMENTS_DIR: docs, PGSSL_ROOT_CERT_PEM: env.DEVICE_RESTORE_TLS_ROOT_CERT_PEM,
    CLINIC_OWNER_USER_ID: String(state.actorId), DEVICE_RESTORE_ACTIVE_ID: state.id,
    SESSION_SECRET: createHmac("sha256", env.SESSION_SECRET).update("classic-active:" + state.id).digest("hex"),
  };
}
