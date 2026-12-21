import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { restoreClientConfigFor } from "./client-config";
import { DEVICE_RESTORE_CHUNK_BYTES, DEVICE_RESTORE_MAX_BYTES, DEVICE_RESTORE_MAX_TAR_BYTES, type deviceRestoreConfig } from "./device-policy";
import { MAX_SIGNED_RESTORE_PROOF_BYTES, verifyDeviceArchiveProof, type DeviceArchiveProof } from "./device-archive-trust";
import { authorizeSelection, isClassicTrial, recoveryTargetKey } from "./selection.mjs";
import { stagedRestore } from "./staging";

type Config = Omit<NonNullable<ReturnType<typeof deviceRestoreConfig>>, "portable"> & { portable?: boolean };
type State = {
  phase: "uploading" | "restoring" | "complete" | "failed";
  id: string;
  actorId: number;
  archiveSha256: string;
  proof?: DeviceArchiveProof;
  portableBytes?: number;
  targetKey?: string;
  patients?: number;
  invoices?: number;
  eligible?: boolean;
  approved?: boolean;
  approvedAt?: string;
  selection?: string;
  updatedAt: string;
  documentsVerified?: number;
  tablesCount?: number;
  reason?: string;
};

export class DeviceRestoreError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function privateRestoreRoot(config: Pick<Config, "root">) {
  const root = await realpath(config.root);
  const info = await lstat(root);
  if (root !== config.root || !info.isDirectory() || (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid())) {
    throw new DeviceRestoreError(503, "مجلد الاستعادة الخاص غير مهيأ.");
  }
  return root;
}

function files(root: string) {
  return { state: path.join(root, "state.json"), archive: path.join(root, "incoming.tar.gz"), lock: path.join(root, "lock") };
}
async function existsOrNull<T>(work: () => Promise<T>): Promise<T | null> {
  try { return await work(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
async function readState(root: string) {
  const value = await existsOrNull(() => readFile(files(root).state, "utf8"));
  return value === null ? null : JSON.parse(value) as State;
}
async function save(root: string, state: State) {
  const temp = path.join(root, `state-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
    await rename(temp, files(root).state);
  } finally {
    await existsOrNull(() => unlink(temp));
  }
}
async function underLock<T>(root: string, work: () => Promise<T>) {
  const { lock } = files(root);
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new DeviceRestoreError(409, "عملية أخرى قيد التنفيذ.");
    throw error;
  }
  try { return await work(); }
  finally { await rmdir(lock); }
}
const now = () => new Date().toISOString();

function targetKey(config: Config) {
  return recoveryTargetKey(config.url, config.tls?.rootCertPem);
}
function authorizedArchive(config: Config, state: State) {
  if (state.portableBytes !== undefined) {
    return config.portable && state.targetKey === targetKey(config) && !state.proof &&
      Number.isSafeInteger(state.portableBytes) && state.portableBytes > 0 && state.portableBytes <= DEVICE_RESTORE_MAX_BYTES &&
      /^[a-f0-9]{64}$/.test(state.archiveSha256) ? { bytes: state.portableBytes, digest: state.archiveSha256 } : null;
  }
  if (state.proof) {
    const signed = verifyDeviceArchiveProof(state.proof, config.trustedKeys, DEVICE_RESTORE_MAX_BYTES);
    return signed && state.archiveSha256 === signed.digest ? signed : null;
  }
  if (config.bytes && state.archiveSha256 === config.digest) return { bytes: config.bytes, digest: config.digest };
  return null;
}
function selectArchive(config: Config, size: number, proofText?: unknown, fileDigest?: unknown) {
  if (!Number.isSafeInteger(size) || size < 1 || size > DEVICE_RESTORE_MAX_BYTES) {
    throw new DeviceRestoreError(422, "حجم ملف النسخة غير صالح أو يتجاوز الحد المسموح.");
  }
  if (fileDigest !== undefined) {
    if (!config.portable || proofText !== undefined || typeof fileDigest !== "string" || !/^[a-f0-9]{64}$/.test(fileDigest)) {
      throw new DeviceRestoreError(422, "بيانات الملف غير صالحة.");
    }
    return { bytes: size, digest: fileDigest, portable: true } as const;
  }
  if (proofText !== undefined) {
    if (typeof proofText !== "string" || Buffer.byteLength(proofText, "utf8") > MAX_SIGNED_RESTORE_PROOF_BYTES) {
      throw new DeviceRestoreError(422, "ملف اعتماد النسخة غير صالح.");
    }
    let raw: unknown;
    try { raw = JSON.parse(proofText); } catch { throw new DeviceRestoreError(422, "ملف اعتماد النسخة غير صالح."); }
    const selected = verifyDeviceArchiveProof(raw, config.trustedKeys, DEVICE_RESTORE_MAX_BYTES);
    if (!selected || proofText.trim() !== JSON.stringify(selected.proof) || selected.bytes !== size) {
      throw new DeviceRestoreError(422, "تعذر اعتماد الملف: تحقّق من توقيع النسخة وحجمها ومصدرها.");
    }
    return selected;
  }
  if (!config.bytes || size !== config.bytes) {
    throw new DeviceRestoreError(422, "أرفق ملف الاعتماد الموقّع للنسخة، أو اختر النسخة القديمة المعتمدة مسبقًا.");
  }
  return { bytes: config.bytes, digest: config.digest };
}

export async function deviceRestoreStatus(config: Config, actorId: number) {
  const root = await privateRestoreRoot(config);
  const state = await readState(root);
  if (!state || state.actorId !== actorId) return { phase: "idle" as const };
  if (config.portable && !state.approved && (state.phase === "failed" ||
      (state.phase === "complete" && (!state.targetKey || state.targetKey !== targetKey(config))))) {
    try {
      await assertReadyDeviceRestoreTarget(config);
      return { phase: "idle" as const };
    } catch (error) {
      if (state.phase === "failed" && error instanceof DeviceRestoreError) {
        // Never let a stale failure hide the file picker. Start rechecks before accepting bytes.
        return { phase: "failed" as const, reason: error.message, id: state.id };
      }
    }
  }
  const archive = authorizedArchive(config, state);
  if (!archive) return { phase: "idle" as const };
  return {
    phase: state.phase, id: state.id, bytes: archive.bytes,
    received: state.phase === "uploading" ? (await existsOrNull(() => stat(files(root).archive)))?.size ?? 0 : archive.bytes,
    portableUpload: Boolean(state.portableBytes), patients: state.patients, invoices: state.invoices,
    eligible: state.eligible, approved: state.approved,
    documentsVerified: state.documentsVerified, tablesCount: state.tablesCount, reason: state.reason,
  };
}

// Check only the existing isolated target; never drop, switch, or repurpose it.
async function assertReadyDeviceRestoreTarget(config: Config) {
  type TargetReadiness = { occupied: boolean; elevated: boolean; canBuildSchema: boolean };
  let client: Client | undefined;
  let target: TargetReadiness | undefined;
  try {
    client = new Client({
      ...restoreClientConfigFor(config.url, config.tls),
      connectionTimeoutMillis: 5000,
      query_timeout: 5000,
    });
    await client.connect();
    const result = await client.query<TargetReadiness>(`
      SELECT EXISTS (
        SELECT 1 FROM pg_namespace n WHERE n.nspname NOT IN ('public','information_schema')
          AND n.nspname !~ '^pg_'
        UNION ALL
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
        UNION ALL
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
                ) AS occupied, (SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls
        OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = pg_roles.oid)
        FROM pg_roles WHERE rolname=current_user) AS elevated,
        EXISTS (SELECT 1 FROM pg_namespace p
          WHERE p.nspname = 'public'
            AND has_schema_privilege(current_user, p.oid, 'USAGE')
            AND has_schema_privilege(current_user, p.oid, 'CREATE')) AS "canBuildSchema"`);
    target = result.rows[0];
  } catch {
    // Do not expose endpoint, connection details, role names or server errors.
    throw new DeviceRestoreError(503, "تعذّر التحقق من قاعدة الاستعادة المعزولة. راجع إعداد الاتصال مع مشغّل البيئة.");
  } finally {
    await client?.end().catch(() => {});
  }
  if (typeof target?.occupied !== "boolean" || typeof target.elevated !== "boolean" ||
      typeof target.canBuildSchema !== "boolean") {
    throw new DeviceRestoreError(503, "تعذّر التحقق من جاهزية قاعدة الاستعادة المعزولة.");
  }
  if (target.occupied) {
    throw new DeviceRestoreError(409, "قاعدة الاستعادة المعزولة ليست فارغة. يلزم تجهيز هدف فارغ آخر.");
  }
  if (target.elevated) {
    throw new DeviceRestoreError(409, "حساب الاستعادة غير محدود الصلاحيات. يلزم حساب مخصص محدود.");
  }
  // Migrations build the application schema in public before backup rows are replayed.
  if (!target.canBuildSchema) {
    throw new DeviceRestoreError(409, "حساب الاستعادة لا يستطيع إنشاء مخطط البرنامج في القاعدة المعزولة.");
  }
}

export async function startDeviceRestore(config: Config, actorId: number, size: number, proofText?: unknown, fileDigest?: unknown) {
  const selected = selectArchive(config, size, proofText, fileDigest);
  const root = await privateRestoreRoot(config);
  return underLock(root, async () => {
    let current = await readState(root);
    if (current && !current.approved && (current.phase === "complete" || current.phase === "failed") &&
        "portable" in selected && current.actorId === actorId && !process.env.DEVICE_RESTORE_ACTIVE_ID &&
        (current.phase === "failed" || !current.targetKey || current.targetKey !== targetKey(config))) {
      await assertReadyDeviceRestoreTarget(config);
      await rename(files(root).state, path.join(root, "previous-" + randomUUID() + ".json"));
      current = null;
    }
    if (current?.phase === "restoring" || current?.phase === "complete" || current?.phase === "failed") {
      throw new DeviceRestoreError(409, "هدف الاستعادة مستخدم. يلزم هدف معزول فارغ للبروفة التالية.");
    }
    if (current && (current.actorId !== actorId || Boolean(current.portableBytes) !== ("portable" in selected) ||
      (current.portableBytes !== undefined && current.portableBytes !== size) || current.archiveSha256 !== selected.digest ||
      !authorizedArchive(config, current) ||
      JSON.stringify(current.proof) !== JSON.stringify("proof" in selected ? selected.proof : undefined))) {
      throw new DeviceRestoreError(409, "ألغِ الرفع السابق للبدء بملف مختلف، أو راجع مشغّل البيئة.");
    }
    // Reject unreadiness before the browser can send the first archive chunk.
    await assertReadyDeviceRestoreTarget(config);
    if (!current) {
      // Never adopt untracked upload bytes left by a stopped worker.
      await existsOrNull(() => unlink(files(root).archive));
      await save(root, { phase: "uploading", id: randomUUID(), actorId, archiveSha256: selected.digest, updatedAt: now(),
        ...("portable" in selected ? { portableBytes: size, targetKey: targetKey(config) } : {}),
        ...("proof" in selected ? { proof: selected.proof } : {}) });
    }
    return deviceRestoreStatus(config, actorId);
  });
}

async function uploadState(config: Config, root: string, actorId: number, id: string) {
  const state = await readState(root);
  if (state?.phase !== "uploading" || state.id !== id || state.actorId !== actorId) {
    throw new DeviceRestoreError(409, "طلب الرفع لم يعد صالحًا. حدّث الصفحة.");
  }
  const selected = authorizedArchive(config, state);
  if (!selected) throw new DeviceRestoreError(409, "انتهى اعتماد طلب الرفع.");
  return { state, selected };
}

export async function sendDeviceRestoreChunk(config: Config, actorId: number, id: string, offset: number, bytes: Buffer) {
  const root = await privateRestoreRoot(config);
  return underLock(root, async () => {
    const { selected } = await uploadState(config, root, actorId, id);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset % DEVICE_RESTORE_CHUNK_BYTES !== 0 ||
        offset >= selected.bytes || bytes.length !== Math.min(DEVICE_RESTORE_CHUNK_BYTES, selected.bytes - offset)) {
      throw new DeviceRestoreError(400, "جزء الرفع غير مكتمل أو في غير موضعه.");
    }
    const f = await open(files(root).archive, "a", 0o600);
    try {
      const size = (await f.stat()).size;
      if (size !== offset) throw new DeviceRestoreError(409, "تغيّر موضع الرفع. أعد اختيار الملف لاستئنافه.");
      try { await f.writeFile(bytes); }
      catch (error) { await f.truncate(offset); throw error; }
    } finally { await f.close(); }
    return { received: offset + bytes.length };
  });
}

export async function cancelDeviceRestoreUpload(config: Config, actorId: number, id: string) {
  const root = await privateRestoreRoot(config);
  return underLock(root, async () => {
    await uploadState(config, root, actorId, id);
    await existsOrNull(() => unlink(files(root).archive));
    await existsOrNull(() => unlink(files(root).state));
    return { phase: "idle" as const };
  });
}

export async function runDeviceRestore(config: Config, actorId: number, id: string, reassertOwner: () => Promise<void>) {
  const root = await privateRestoreRoot(config);
  return underLock(root, async () => {
    const { state: current, selected } = await uploadState(config, root, actorId, id);
    const { archive } = files(root);
    if ((await existsOrNull(() => stat(archive)))?.size !== selected.bytes) {
      throw new DeviceRestoreError(409, "لم يكتمل رفع النسخة.");
    }
    const hash = createHash("sha256");
    for await (const block of createReadStream(archive)) hash.update(block);
    // Internal manifest hashes are not an authorization to execute backup SQL.
    if (hash.digest("hex") !== selected.digest) {
      await unlink(archive);
      throw new DeviceRestoreError(422, "البصمة لا تطابق النسخة المعتمدة. لم تُلمس قاعدة الاستعادة.");
    }
    await reassertOwner();
    const stagingDir = path.join(root, `documents-${current.id}`);
    await save(root, { ...current, phase: "restoring", updatedAt: now() });
    try {
      // Check again immediately before importing; conditions may have changed during upload.
      await assertReadyDeviceRestoreTarget(config);
      await mkdir(stagingDir, { mode: 0o700 });
      await chmod(stagingDir, 0o700);
      const result = await stagedRestore({
        portable: Boolean(current.portableBytes),
        archivePath: archive, maxTarBytes: DEVICE_RESTORE_MAX_TAR_BYTES,
        targetUrl: config.url, targetTls: config.tls, stagingDir, allowNonEmptyTarget: false,
      });
      if (!result.ok) throw new DeviceRestoreError(422, result.validationErrors.length
        ? "فشل التحقق من بنية النسخة أو بصمات مرفقاتها."
        : "تعذّرت الاستعادة إلى الهدف المعزول. لم تُبدَّل قاعدة البرنامج.");
      const summary = current.portableBytes ? await recoverySummary(config) : {};
      await save(root, { ...current, phase: "complete", updatedAt: now(), ...summary,
        eligible: Boolean(current.portableBytes && !result.restoreHold && result.verification.criticalProbeOk &&
          result.verification.migrationConsistent && isClassicTrial(process.env) &&
          process.env.DEVICE_RESTORE_FORCE_ORIGINAL !== "true" && process.env.RAILWAY_VOLUME_MOUNT_PATH &&
          root.startsWith(process.env.RAILWAY_VOLUME_MOUNT_PATH + "/")),
        documentsVerified: result.documentsVerified, tablesCount: result.verification.tablesCount });
    } catch (error) {
      if (current.portableBytes && await assertReadyDeviceRestoreTarget(config).then(() => true, () => false)) {
        // A rejected file must not consume the empty destination or block the next selection.
        await existsOrNull(() => rmdir(stagingDir)).catch(() => {});
        await unlink(files(root).state);
        throw new DeviceRestoreError(422, "تعذّر فحص النسخة أو توافق بياناتها. اختر نسخة كاملة أخرى. لم تتغيّر قاعدة العمل.");
      }
      await save(root, { ...current, phase: "failed", updatedAt: now(), reason: error instanceof DeviceRestoreError
        ? error.message : "تعذّرت الاستعادة إلى الهدف المعزول. لم تُبدَّل قاعدة البرنامج." });
    } finally {
      await existsOrNull(() => unlink(archive));
    }
    return deviceRestoreStatus(config, actorId);
  });
}

async function recoverySummary(config: Config) {
  const client = new Client(restoreClientConfigFor(config.url, config.tls));
  try {
    await client.connect();
    const { rows: [row] } = await client.query(
      "SELECT (SELECT count(*)::int FROM patients) AS patients, (SELECT count(*)::int FROM invoices) AS invoices");
    if (!row) throw new DeviceRestoreError(409, "تعذّر التحقق من أعداد السجلات.");
    return { patients: row.patients, invoices: row.invoices };
  } finally { await client.end().catch(() => {}); }
}

export interface RecoveryOwner {
  id: number; username: string; password_hash: string; permissions: string | null;
}

// Only a separate, explicit decision after the isolated load can arm startup.
// Never transfer an archived password, grant or owner binding to the live login.
export async function approveDeviceSelection(config: Config, actorId: number, id: string,
  recheck: () => Promise<RecoveryOwner>) {
  const root = await privateRestoreRoot(config);
  return underLock(root, async () => {
    const state = await readState(root);
    if (!state || !state.eligible || !state.portableBytes || state.phase !== "complete" || state.approved ||
        state.actorId !== actorId || state.id !== id || !authorizedArchive(config, state) ||
        process.env.DEVICE_RESTORE_ACTIVE_ID || process.env.DEVICE_RESTORE_FORCE_ORIGINAL === "true") {
      throw new DeviceRestoreError(409, "هذه النسخة غير جاهزة للتفعيل.");
    }
    const selected = authorizeSelection(process.env, { ...state, approvedAt: now() });
    const owner = await recheck();
    if (owner.id !== actorId) throw new DeviceRestoreError(403, "تغيّرت جلسة المالك.");
    const client = new Client(restoreClientConfigFor(config.url, config.tls));
    try {
      await client.connect();
      await client.query("BEGIN");
      await client.query("LOCK TABLE users, staff_owner_bindings IN EXCLUSIVE MODE");
      const { rows: [check] } = await client.query(
        "SELECT (SELECT count(*)::int FROM patients) AS patients, (SELECT count(*)::int FROM invoices) AS invoices, " +
        "EXISTS (SELECT 1 FROM users WHERE is_active AND id<>$1) AS extra, " +
        "EXISTS (SELECT 1 FROM staff_owner_bindings WHERE owner_user_id<>$1) AS conflict", [owner.id]);
      if (!check || check.extra || check.conflict || check.patients !== state.patients || check.invoices !== state.invoices) {
        throw new DeviceRestoreError(409, "تغيّر الهدف منذ الفحص. لم يُفعّل.");
      }
      const user = await client.query(
        "UPDATE users SET password_hash=$1, role='admin', is_active=TRUE, permissions=$2 " +
        "WHERE id=$3 AND username=$4 RETURNING id", [owner.password_hash, owner.permissions, owner.id, owner.username]);
      if (user.rowCount !== 1) throw new DeviceRestoreError(409,
        "لم يتطابق حساب المالك في النسخة مع حساب كلاسك. يلزم ربط الهوية قبل التفعيل.");
      await client.query("INSERT INTO staff_owner_bindings(singleton_id,owner_user_id,verified_by) VALUES (1,$1,'verified:classic-recovery') ON CONFLICT (singleton_id) DO NOTHING", [owner.id]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { await client.end().catch(() => {}); }
    await save(root, selected);
    return deviceRestoreStatus(config, actorId);
  });
}

export async function activeDeviceSelection(actorId: number) {
  const id = process.env.DEVICE_RESTORE_ACTIVE_ID;
  if (!id || !isClassicTrial(process.env)) return null;
  const root = await privateRestoreRoot({ root: process.env.DEVICE_RESTORE_PRIVATE_DIR! });
  const state = await readState(root);
  if (!state || state.id !== id || state.actorId !== actorId || state.phase !== "complete") {
    throw new DeviceRestoreError(409, "تعذّر مطابقة النسخة النشطة.");
  }
  return { available: true, phase: "active", id, patients: state.patients,
    invoices: state.invoices, documentsVerified: state.documentsVerified, rollbackPending: !state.approved };
}

export async function revertDeviceSelection(actorId: number, id: string, recheck: () => Promise<RecoveryOwner>) {
  if (!isClassicTrial(process.env)) throw new DeviceRestoreError(403, "الرجوع مخصص لكلاسك التجريبي.");
  const root = await privateRestoreRoot({ root: process.env.DEVICE_RESTORE_PRIVATE_DIR! });
  return underLock(root, async () => {
    const state = await readState(root);
    if (!state || !state.approved || state.phase !== "complete" || state.actorId !== actorId || state.id !== id ||
      (process.env.DEVICE_RESTORE_ACTIVE_ID && id !== process.env.DEVICE_RESTORE_ACTIVE_ID)) {
      throw new DeviceRestoreError(409, "لم يعد طلب الرجوع صالحًا.");
    }
    if ((await recheck()).id !== actorId) throw new DeviceRestoreError(403, "تغيّرت جلسة المالك.");
    await save(root, { ...state, approved: false, selection: undefined, updatedAt: now() });
    return { rollbackPending: Boolean(process.env.DEVICE_RESTORE_ACTIVE_ID) };
  });
}
