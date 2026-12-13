import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { restoreClientConfigFor } from "./client-config";
import { DEVICE_RESTORE_CHUNK_BYTES, DEVICE_RESTORE_MAX_TAR_BYTES, type deviceRestoreConfig } from "./device-policy";
import { stagedRestore } from "./staging";

type Config = NonNullable<ReturnType<typeof deviceRestoreConfig>>;
type State = {
  phase: "uploading" | "restoring" | "complete" | "failed";
  id: string;
  actorId: number;
  archiveSha256: string;
  updatedAt: string;
  documentsVerified?: number;
  tablesCount?: number;
  reason?: string;
};

export class DeviceRestoreError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function privateRestoreRoot(config: Config) {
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

export async function deviceRestoreStatus(config: Config, actorId: number) {
  const root = await privateRestoreRoot(config);
  const state = await readState(root);
  if (!state || state.actorId !== actorId || state.archiveSha256 !== config.digest) return { phase: "idle" as const };
  return {
    phase: state.phase, id: state.id,
    received: state.phase === "uploading" ? (await existsOrNull(() => stat(files(root).archive)))?.size ?? 0 : config.bytes,
    documentsVerified: state.documentsVerified, tablesCount: state.tablesCount, reason: state.reason,
  };
}

export async function startDeviceRestore(config: Config, actorId: number, size: number) {
  if (size !== config.bytes) throw new DeviceRestoreError(422, "حجم الملف لا يطابق النسخة المعتمدة لهذه البروفة.");
  const root = await privateRestoreRoot(config);
  return underLock(root, async () => {
    const current = await readState(root);
    if (current?.phase === "restoring" || current?.phase === "complete" || current?.phase === "failed") {
      throw new DeviceRestoreError(409, "هدف الاستعادة مستخدم. يلزم هدف معزول فارغ للبروفة التالية.");
    }
    if (current && (current.actorId !== actorId || current.archiveSha256 !== config.digest)) {
      throw new DeviceRestoreError(409, "هناك رفع سابق يحتاج تنظيفًا من مشغّل البيئة.");
    }
    if (!current) {
      // Never adopt untracked upload bytes left by a stopped worker.
      await existsOrNull(() => unlink(files(root).archive));
      await save(root, { phase: "uploading", id: randomUUID(), actorId, archiveSha256: config.digest, updatedAt: now() });
    }
    return deviceRestoreStatus(config, actorId);
  });
}

async function uploadState(config: Config, root: string, actorId: number, id: string) {
  const state = await readState(root);
  if (state?.phase !== "uploading" || state.id !== id ||
      state.actorId !== actorId || state.archiveSha256 !== config.digest) {
    throw new DeviceRestoreError(409, "طلب الرفع لم يعد صالحًا. حدّث الصفحة.");
  }
  return state;
}

export async function sendDeviceRestoreChunk(config: Config, actorId: number, id: string, offset: number, bytes: Buffer) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % DEVICE_RESTORE_CHUNK_BYTES !== 0 ||
      offset >= config.bytes || bytes.length !== Math.min(DEVICE_RESTORE_CHUNK_BYTES, config.bytes - offset)) {
    throw new DeviceRestoreError(400, "جزء الرفع غير مكتمل أو في غير موضعه.");
  }
  const root = await privateRestoreRoot(config);
  return underLock(root, async () => {
    await uploadState(config, root, actorId, id);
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
    const current = await uploadState(config, root, actorId, id);
    const { archive } = files(root);
    if ((await existsOrNull(() => stat(archive)))?.size !== config.bytes) {
      throw new DeviceRestoreError(409, "لم يكتمل رفع النسخة.");
    }
    const hash = createHash("sha256");
    for await (const block of createReadStream(archive)) hash.update(block);
    // Internal manifest hashes are not an authorization to execute backup SQL.
    if (hash.digest("hex") !== config.digest) {
      await unlink(archive);
      throw new DeviceRestoreError(422, "البصمة لا تطابق النسخة المعتمدة. لم تُلمس قاعدة الاستعادة.");
    }
    await reassertOwner();
    const stagingDir = path.join(root, `documents-${current.id}`);
    await save(root, { ...current, phase: "restoring", updatedAt: now() });
    try {
      // Read-only preflight: target must be a separate empty database, without
      // existing user schemas/objects. Never drop, switch, or repurpose a target.
      const client = new Client(restoreClientConfigFor(config.url, config.tls));
      try {
        await client.connect();
        const result = await client.query<{ occupied: boolean; elevated: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM pg_namespace n WHERE n.nspname NOT IN ('public','information_schema')
              AND n.nspname !~ '^pg_'
            UNION ALL
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
            UNION ALL
            SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
                    ) AS occupied, (SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls
            OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = pg_roles.oid)
            FROM pg_roles WHERE rolname=current_user) AS elevated`);
        if (!result.rows[0] || result.rows[0].occupied || result.rows[0].elevated) {
          throw new DeviceRestoreError(409, "الهدف ليس قاعدة فارغة بحساب مخصص محدود الصلاحيات.");
        }
      } finally { await client.end().catch(() => {}); }
      await mkdir(stagingDir, { mode: 0o700 });
      await chmod(stagingDir, 0o700);
      const result = await stagedRestore({
        archivePath: archive, maxTarBytes: DEVICE_RESTORE_MAX_TAR_BYTES,
        targetUrl: config.url, targetTls: config.tls, stagingDir, allowNonEmptyTarget: false,
      });
      if (!result.ok) throw new DeviceRestoreError(422, result.validationErrors.length
        ? "فشل التحقق من بنية النسخة أو بصمات مرفقاتها."
        : "تعذّرت الاستعادة إلى الهدف المعزول. لم تُبدَّل قاعدة البرنامج.");
      await save(root, { ...current, phase: "complete", updatedAt: now(),
        documentsVerified: result.documentsVerified, tablesCount: result.verification.tablesCount });
    } catch (error) {
      await save(root, { ...current, phase: "failed", updatedAt: now(), reason: error instanceof DeviceRestoreError
        ? error.message : "تعذّرت الاستعادة إلى الهدف المعزول. لم تُبدَّل قاعدة البرنامج." });
    } finally {
      await existsOrNull(() => unlink(archive));
    }
    return deviceRestoreStatus(config, actorId);
  });
}
