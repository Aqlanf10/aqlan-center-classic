import type { SessionPayload } from "./auth";
import { ensureSchema, getPool, insertAuditRow, type DbClient } from "./db";
import { revalidateSessionInTransaction } from "./session";
import { isAdmin } from "./roles";
import { withTransaction } from "./transactions";
import { validSeriesPrefix, formatSeriesNumber, parsePatientNumber, parseNumberingFloor, parseNumberingVersion, numberingReason, PATIENT_NUMBER_MAXIMUM, type NumberingPreview, type PatientNumberSnapshot } from "./patient-numbering";
import { isPatientNumberIssuanceHeldError, PATIENT_NUMBER_ISSUANCE_HELD_MESSAGE } from "./patient-numbering-hold-error";
import {
  assertIndependentNumberingReady,
  classifyBridgeDriverError,
  readBridgeNextAvailable,
  selectBridgePrefix,
} from "./staging-numbering-bridge";

export class PatientNumberingError extends Error {
  constructor(readonly code: "invalid" | "forbidden" | "stale" | "duplicate" | "missing" | "busy" | "held" | "authority_unavailable", message: string) { super(message); }
}
/** Integration seam: canonical patients.number.edit / patients.numbering.configure.
 * Only server-admitted signed session payloads may enter; no caller-supplied roles. */
async function authorize(client: DbClient, session: SessionPayload) {
  const current = await revalidateSessionInTransaction(session, client);
  if (!current || !isAdmin(current.role)) throw new PatientNumberingError("forbidden", "لا توجد صلاحية لإدارة أرقام الملفات، أو انتهت الجلسة.");
}
/** The numbering domain locks (import, then numbering); shared with the canonical command (M2 slice 78). */
export async function numberingLocks(client: DbClient) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('patient_import'))");
  await client.query("SELECT pg_advisory_xact_lock(hashtext('patient_numbering'))");
}
async function transaction<T>(session: SessionPayload, work: (client: DbClient) => Promise<T>): Promise<T> {
  await ensureSchema();
  try {
    return await withTransaction(getPool(), async client => {
      await authorize(client, session); // identity lock before domain locks
      await numberingLocks(client);
      await authorize(client, session); // expiry while waiting fails closed
      return work(client);
    });
  } catch (error) {
    throw numberingDatabaseError(error);
  }
}
/** A unique violation or a lock conflict in Arabic; anything else unchanged. */
export function numberingDatabaseError(error: unknown): unknown {
  if (isPatientNumberIssuanceHeldError(error)) return new PatientNumberingError("held", PATIENT_NUMBER_ISSUANCE_HELD_MESSAGE);
  const bridgeErr = classifyBridgeDriverError(error);
  if (bridgeErr) {
    return new PatientNumberingError(
      bridgeErr.code === "invalid_prefix" ? "invalid" : "authority_unavailable",
      bridgeErr.message,
    );
  }
  if ((error as {code?: string}).code === "23505") return new PatientNumberingError("duplicate", "رقم الملف مستخدم حاليًا أو سبق استخدامه؛ اختر رقمًا آخر.");
  if (["55P03", "40P01"].includes((error as {code?: string}).code ?? "")) return new PatientNumberingError("busy", "هناك عملية ترقيم أخرى؛ حدّث المعاينة وأعد المحاولة.");
  return error;
}
async function preview(client: DbClient): Promise<NumberingPreview> {
  const bridge = await assertIndependentNumberingReady(client);
  const {rows} = await client.query<{
    prefix: string; minimum_next: string; version: string; last_value: string; is_called: boolean;
    maximum_current: string; maximum_retired: string; next_number: string;
  }>(`WITH config AS (SELECT coalesce(policy.prefix,'P') AS prefix,coalesce(policy.version,1) AS version,
        coalesce(policy.minimum_next,7000) AS p_floor,seq.last_value,seq.is_called
        FROM patient_number_seq seq LEFT JOIN patient_numbering_policy policy ON policy.singleton)
      SELECT c.prefix,c.version::text,
        (CASE WHEN c.prefix='P' THEN c.p_floor ELSE s.starting_number END)::text AS minimum_next,
        (CASE WHEN c.prefix='P' THEN c.last_value ELSE greatest(s.last_issued,s.starting_number) END)::text AS last_value,
        CASE WHEN c.prefix='P' THEN c.is_called ELSE s.last_issued>=s.starting_number END AS is_called,
        coalesce((SELECT max(aqlan_series_suffix(patient_number,c.prefix)) FROM patients),0)::text AS maximum_current,
        coalesce((SELECT max(aqlan_series_suffix(patient_number,c.prefix)) FROM retired_patient_numbers),0)::text AS maximum_retired,
        (CASE WHEN c.prefix='P' THEN aqlan_patient_number_next() ELSE aqlan_series_next(c.prefix) END)::text AS next_number
      FROM config c LEFT JOIN patient_number_series s ON s.prefix=c.prefix`);
  const row = rows[0];
  if (!row) throw new Error("patient numbering policy is missing");
  let effectiveNext = BigInt(row.next_number);
  let sequenceValue = row.last_value;
  let sequenceCalled = row.is_called;
  if (bridge.bridged) {
    const independentNext = await readBridgeNextAvailable(client, row.prefix);
    if (independentNext > effectiveNext) {
      effectiveNext = independentNext;
      sequenceValue = (independentNext - 1n).toString();
      sequenceCalled = true;
    }
  }
  const exhausted = effectiveNext > PATIENT_NUMBER_MAXIMUM;
  return {...(row.prefix !== "P" ? {prefix: row.prefix} : {}), minimumNext: row.minimum_next, version: row.version, sequenceValue,
    sequenceCalled, maximumCurrent: row.maximum_current, maximumRetired: row.maximum_retired,
    nextNumber: exhausted ? null : formatSeriesNumber(row.prefix, effectiveNext.toString()), exhausted};
}
export function previewNumberingOn(client: DbClient): Promise<NumberingPreview> { return preview(client); }
export async function changeNumberingFloorOn(
  client: DbClient,
  input: { prefix?: unknown; minimumNext: unknown; expectedVersion: unknown; expectedNextNumber: unknown; reason: unknown },
  actor: { username: string; role: string },
  recheck: () => Promise<void>,
): Promise<NumberingPreview> {
  const bridge = await assertIndependentNumberingReady(client);
  const before = await preview(client);
  const prefix = input.prefix === undefined ? (before.prefix ?? "P") : input.prefix;
  if (!validSeriesPrefix(prefix)) throw new PatientNumberingError("invalid", "أدخل بادئة من حرف لاتيني كبير إلى ثمانية أحرف.");
  if (bridge.bridged && prefix.length > 6) {
    throw new PatientNumberingError("invalid", "السجل الدائم المستقل يقبل بادئة لاتينية من حرف إلى 6 أحرف فقط.");
  }
  const floor = parseNumberingFloor(input.minimumNext, prefix), version = parseNumberingVersion(input.expectedVersion), reason = numberingReason(input.reason);
  if (!floor || !version || !reason || (typeof input.expectedNextNumber !== "string" && !(before.exhausted && input.expectedNextNumber === null))) {
    throw new PatientNumberingError("invalid", "أدخل بداية صحيحة وسبب التغيير ومعاينة حديثة.");
  }
  if (bridge.bridged && floor.length > 19 - prefix.length) {
    throw new PatientNumberingError("invalid", "الرقم المطلوب يتجاوز الحد الأقصى لطول رقم الملف (20 خانة).");
  }
  await recheck();
  await client.query("SELECT aqlan_assert_number_writer()");
  if (before.version !== version || before.nextNumber !== input.expectedNextNumber) {
    throw new PatientNumberingError("stale", "تغيّر الترقيم منذ المعاينة؛ حدّثها قبل الحفظ.");
  }
  if (prefix === (before.prefix ?? "P") && BigInt(floor) <= BigInt(before.minimumNext)) {
    throw new PatientNumberingError("invalid", "الحد الأدنى الجديد يجب أن يزيد عن الحد الحالي.");
  }
  if (prefix !== "P") {
    const { rows: [row] } = await client.query<{ next: string }>("SELECT aqlan_series_next($1)::text AS next", [prefix]);
    if (BigInt(floor) < BigInt(row.next)) throw new PatientNumberingError("invalid", "البداية تتداخل مع أرقام هذه السلسلة.");
    if (bridge.bridged) {
      const bridgeNext = await readBridgeNextAvailable(client, prefix);
      if (BigInt(floor) < bridgeNext) {
        throw new PatientNumberingError("invalid", "البداية تتداخل مع الحد المحجوز في السجل الدائم المستقل.");
      }
    }
    await client.query(`INSERT INTO patient_number_series(prefix,starting_number) VALUES($1,$2)
      ON CONFLICT(prefix) DO UPDATE SET starting_number=excluded.starting_number`, [prefix, floor]);
  } else if (bridge.bridged) {
    const bridgeNext = await readBridgeNextAvailable(client, "P");
    if (BigInt(floor) < bridgeNext) {
      throw new PatientNumberingError("invalid", "البداية تتداخل مع الحد المحجوز في السجل الدائم المستقل.");
    }
  }
  await client.query(
    `INSERT INTO patient_numbering_policy(singleton,minimum_next,version,prefix) VALUES(true,$1,2,$2)
     ON CONFLICT(singleton) DO UPDATE SET minimum_next=greatest(patient_numbering_policy.minimum_next,excluded.minimum_next),
      prefix=excluded.prefix,version=patient_numbering_policy.version+1`,
    [prefix === "P" ? floor : "7000", prefix],
  );
  if (bridge.bridged) {
    await selectBridgePrefix(client, prefix, floor);
  }
  const after = await preview(client);
  await insertAuditRow(client, {
    action: "patient.numbering.configure",
    entity: "patient_numbering",
    entityId: "policy",
    actor: actor.username,
    actorRole: actor.role,
    details: { before, after, reason },
  });
  return after;
}
export function readNumberingPreview(session: SessionPayload) { return transaction(session, preview); }
export async function changeNumberingFloor(session: SessionPayload, input: {
  minimumNext: unknown; expectedVersion: unknown; expectedNextNumber: unknown; reason: unknown;
}): Promise<NumberingPreview> {
  const floor = parseNumberingFloor(input.minimumNext), version = parseNumberingVersion(input.expectedVersion), reason = numberingReason(input.reason);
  if (!floor || !version || !reason || typeof input.expectedNextNumber !== "string") throw new PatientNumberingError("invalid", "أدخل حدًا أدنى صحيحًا من 7000 وسبب التغيير ومعاينة حديثة.");
  return transaction(session, async client => {
    const bridge = await assertIndependentNumberingReady(client);
    const before = await preview(client);
    await authorize(client, session);
    await client.query("SELECT aqlan_assert_number_writer()");
    if (before.version !== version || before.nextNumber !== input.expectedNextNumber) throw new PatientNumberingError("stale", "تغيّر الترقيم منذ المعاينة؛ حدّثها قبل الحفظ.");
    if (BigInt(floor) <= BigInt(before.minimumNext)) throw new PatientNumberingError("invalid", "الحد الأدنى الجديد يجب أن يزيد عن الحد الحالي؛ لا يمكن إرجاع العداد للخلف.");
    if (bridge.bridged) {
      if (floor.length > 18) {
        throw new PatientNumberingError("invalid", "الرقم المطلوب يتجاوز الحد الأقصى لطول رقم الملف (20 خانة).");
      }
      const bridgeNext = await readBridgeNextAvailable(client, "P");
      if (BigInt(floor) < bridgeNext) {
        throw new PatientNumberingError("invalid", "البداية تتداخل مع الحد المحجوز في السجل الدائم المستقل.");
      }
    }
    await client.query("INSERT INTO patient_numbering_policy(singleton,minimum_next,version) VALUES(true,$1::bigint,2) ON CONFLICT(singleton) DO UPDATE SET minimum_next=EXCLUDED.minimum_next, version=patient_numbering_policy.version+1", [floor]);
    if (bridge.bridged) {
      await selectBridgePrefix(client, "P", floor);
    }
    const after = await preview(client);
    await insertAuditRow(client, {action: "patient.numbering.configure", entity: "patient_numbering", entityId: "policy",
      actor: session.username, actorRole: session.role, details: {before, after, reason}});
    return after;
  });
}
export async function snapshot(client: DbClient, patientId: number, lock = false): Promise<PatientNumberSnapshot> {
  const {rows} = await client.query<{id: number; patient_number: string; patient_number_version: string}>(
    `SELECT id, patient_number, patient_number_version::text FROM patients WHERE id=$1 ${lock ? "FOR UPDATE" : ""}`, [patientId]);
  if (!rows[0]) throw new PatientNumberingError("missing", "لم يُعثر على ملف المريض.");
  return {patientId: rows[0].id, patientNumber: rows[0].patient_number, version: rows[0].patient_number_version};
}
function validId(patientId: number) {
  if (!Number.isSafeInteger(patientId) || patientId <= 0) throw new PatientNumberingError("invalid", "معرّف المريض غير صالح.");
}
export function readPatientNumber(session: SessionPayload, patientId: number) {
  validId(patientId);
  return transaction(session, client => snapshot(client, patientId));
}
export interface PatientNumberChange { number: string; version: string; expectedPatientNumber: string; reason: string }
/** The command's input, validated exactly as before (M2 slice 78 shares it). */
export function parsePatientNumberChange(input: {
  patientNumber: unknown; expectedVersion: unknown; expectedPatientNumber: unknown; reason: unknown;
}): PatientNumberChange {
  const number = parsePatientNumber(input.patientNumber), version = parseNumberingVersion(input.expectedVersion), reason = numberingReason(input.reason);
  if (!number || !version || !reason || typeof input.expectedPatientNumber !== "string") throw new PatientNumberingError("invalid", "أدخل رقم ملف صحيحًا وسبب التعديل وأعد تحميل الرقم الحالي.");
  return {number, version, expectedPatientNumber: input.expectedPatientNumber, reason};
}
export async function changePatientNumber(session: SessionPayload, patientId: number, input: {
  patientNumber: unknown; expectedVersion: unknown; expectedPatientNumber: unknown; reason: unknown;
}): Promise<PatientNumberSnapshot> {
  validId(patientId);
  const change = parsePatientNumberChange(input);
  return transaction(session, client => changePatientNumberOn(client, patientId, change,
    {actor: session.username, actorRole: session.role},
    () => authorize(client, session))); // expiry while waiting on the exact patient row
}
/**
 * The number change on the caller's transaction, after `numberingLocks` (M2 slice 78):
 * the patient row FOR UPDATE, `recheck` (the caller's authority after the row wait), the
 * stale/same checks, the update and its audit row.
 */
export async function changePatientNumberOn(client: DbClient, patientId: number, change: PatientNumberChange,
  actor: {actor: string; actorRole: string | null}, recheck: () => Promise<void>): Promise<PatientNumberSnapshot> {
  const before = await snapshot(client, patientId, true);
  await recheck();
  if (before.version !== change.version || before.patientNumber !== change.expectedPatientNumber) throw new PatientNumberingError("stale", "تغيّر رقم الملف منذ فتحه؛ حدّث الصفحة قبل المحاولة.");
  if (before.patientNumber === change.number) throw new PatientNumberingError("invalid", "رقم الملف الجديد مطابق للحالي.");
  await client.query("UPDATE patients SET patient_number=$2 WHERE id=$1", [patientId, change.number]);
  const after = await snapshot(client, patientId);
  await insertAuditRow(client, {action: "patient.number.change", entity: "patient", entityId: patientId,
    actor: actor.actor, actorRole: actor.actorRole, details: {before, after, reason: change.reason,
      internalPatientIdUnchanged: true, oldNumberRetired: true}});
  return after;
}
