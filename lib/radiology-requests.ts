import { ensureSchema, getPool, insertAuditRow } from "./db";

export interface RadiologyRequest {
  id: number;
  patientId: number;
  doctorName: string;
  center: string;
  study: string;
  createdAt: string;
}

export function radiologyDraft(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const { center, study, requestKey } = value as Record<string, unknown>;
  if (typeof center !== "string" || !center.trim() || center.trim().length > 120 ||
      typeof study !== "string" || !study.trim() || study.trim().length > 500 ||
      typeof requestKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestKey)) return null;
  return { center: center.trim(), study: study.trim(), requestKey };
}

const columns = `id, patient_id AS "patientId", doctor_name AS "doctorName",
  center_name AS center, requested_study AS study, created_at AS "createdAt"`;

export async function listRadiologyRequests(patientId: number) {
  await ensureSchema();
  return (await getPool().query<RadiologyRequest>(
    `SELECT ${columns} FROM radiology_requests WHERE patient_id=$1 ORDER BY created_at DESC, id DESC`,
    [patientId],
  )).rows;
}

export async function getRadiologyRequest(id: number) {
  await ensureSchema();
  return (await getPool().query<RadiologyRequest>(
    `SELECT ${columns} FROM radiology_requests WHERE id=$1`, [id],
  )).rows[0] ?? null;
}

export async function issueRadiologyRequest(
  patientId: number, doctorId: number, actor: string, actorRole: string,
  draft: NonNullable<ReturnType<typeof radiologyDraft>>,
) {
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<RadiologyRequest>(
      `INSERT INTO radiology_requests
        (patient_id, doctor_party_id, doctor_name, center_name, requested_study, created_by, request_key)
       SELECT $1, id, btrim(name), $3, $4, $5, $6::uuid FROM parties
       WHERE id=$2 AND kind='doctor' AND is_active AND btrim(name)<>''
       ON CONFLICT (patient_id, created_by, request_key) DO NOTHING RETURNING ${columns}`,
      [patientId, doctorId, draft.center, draft.study, actor, draft.requestKey],
    );
    if (rows.length) {
      await insertAuditRow(client, { action: "radiology.create", entity: "radiology", entityId: rows[0].id, actor, actorRole });
    } else {
      const replay = await client.query<RadiologyRequest>(
        `SELECT ${columns} FROM radiology_requests WHERE patient_id=$1 AND created_by=$2
         AND request_key=$3::uuid AND doctor_party_id=$4 AND center_name=$5 AND requested_study=$6`,
        [patientId, actor, draft.requestKey, doctorId, draft.center, draft.study],
      );
      await client.query("COMMIT");
      return replay.rows[0] ?? null;
    }
    await client.query("COMMIT");
    return rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

// Only a print action counts. Serialize concurrent attempts on this saved order.
export async function registerRadiologyPrint(id: number, actor: string, actorRole: string) {
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query("SELECT id FROM radiology_requests WHERE id=$1 FOR UPDATE", [id]);
    if (!locked.rows.length) throw new Error("missing order");
    const { rows } = await client.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM document_prints WHERE doc_type='radiology' AND doc_id=$1", [String(id)],
    );
    const previous = rows[0].count;
    await client.query("INSERT INTO document_prints(doc_type,doc_id,printed_by) VALUES ('radiology',$1,$2)", [String(id), actor]);
    if (previous) await insertAuditRow(client, {
      action: "document.reprint", entity: "radiology", entityId: id,
      details: { الطبعة_رقم: previous + 1 }, actor, actorRole,
    });
    await client.query("COMMIT");
    return { previous, reprint: previous > 0 };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}
