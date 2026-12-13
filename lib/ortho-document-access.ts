import { getPool, type DbClient } from "./db";
import { resolveSessionOrthoPermissions, type OrthoActorSession } from "./ortho-privacy-db";

type Query = Pick<DbClient, "query">;

export interface OrthoDocumentBinding {
  isOrthoBound: boolean;
  orthoCaseId: number | null;
  adjustmentId: number | null;
  adjustmentLocked: boolean;
  caseNumber: string | null;
  doctorName: string | null;
  branchId: string;
}

export async function readOrthoDocumentBindings(query: Query, ids: number[]) {
  const result = new Map<number, OrthoDocumentBinding[]>();
  if (!ids.length) return result;
  const { rows } = await query.query<{
    id: number; kind: string; case_id: number | null; adjustment_id: number | null;
    locked: boolean | null; case_number: string | null; doctor_name: string | null; branch: string | null;
  }>(`SELECT d.id, d.kind, COALESCE(link.case_id, a.case_id) AS case_id,
            link.adjustment_id, l.locked,
            w.workspace_json->>'caseNumber' AS case_number,
            COALESCE(pr.name, w.workspace_json->>'assignedDoctor') AS doctor_name,
            w.workspace_json->>'branchId' AS branch
       FROM patient_documents d
       LEFT JOIN LATERAL (
         SELECT d.ortho_case_id AS case_id, d.adjustment_id WHERE d.ortho_case_id IS NOT NULL OR d.adjustment_id IS NOT NULL
         UNION SELECT p.case_id, p.adjustment_id FROM ortho_adjustment_photos p WHERE p.document_id=d.id
       ) link ON TRUE
       LEFT JOIN ortho_adjustments a ON a.id=link.adjustment_id
       LEFT JOIN ortho_adjustment_locks l ON l.adjustment_id=link.adjustment_id
       LEFT JOIN ortho_cases c ON c.id=COALESCE(link.case_id,a.case_id)
       LEFT JOIN parties pr ON pr.id=c.responsible_doctor_id AND pr.kind='doctor' AND pr.is_active
       LEFT JOIN ortho_case_workspaces w ON w.case_id=c.id
      WHERE d.id=ANY($1::int[])`, [ids]);
  for (const row of rows) {
    const bindings = result.get(row.id) ?? [];
    bindings.push({
      isOrthoBound: row.case_id !== null || row.adjustment_id !== null || row.kind === "ceph" || row.kind === "opg",
      orthoCaseId: row.case_id, adjustmentId: row.adjustment_id, adjustmentLocked: Boolean(row.locked),
      caseNumber: row.case_number || (row.case_id ? "ORTHO-" + row.case_id : null),
      doctorName: row.doctor_name, branchId: row.branch || "main",
    });
    result.set(row.id, bindings);
  }
  return result;
}

export async function readStudioDocumentBindings(id: number) {
  const bindings = (await readOrthoDocumentBindings(getPool(), [id])).get(id);
  if (!bindings?.length) throw new Error("DOCUMENT_BINDING_UNAVAILABLE");
  return bindings;
}

export async function readOrthoUploadBinding(query: Query, patientId: number, caseId: number | null, adjustmentId: number | null): Promise<OrthoDocumentBinding> {
  const { rows: [row] } = await query.query<{
    case_id: number | null; locked: boolean | null; branch: string | null; doctor_name: string | null; case_number: string | null;
  }>(`SELECT c.id AS case_id, l.locked, w.workspace_json->>'branchId' AS branch,
            w.workspace_json->>'caseNumber' AS case_number,
            COALESCE(pr.name, w.workspace_json->>'assignedDoctor') AS doctor_name
       FROM (VALUES ($1::int,$2::int,$3::int)) AS target(patient_id,case_id,adjustment_id)
       LEFT JOIN ortho_adjustments a ON a.id=target.adjustment_id
       LEFT JOIN ortho_adjustment_locks l ON l.adjustment_id=a.id
       LEFT JOIN ortho_cases c ON c.id=COALESCE(target.case_id,a.case_id) AND c.patient_id=target.patient_id
       LEFT JOIN parties pr ON pr.id=c.responsible_doctor_id AND pr.kind='doctor' AND pr.is_active
       LEFT JOIN ortho_case_workspaces w ON w.case_id=c.id`, [patientId, caseId, adjustmentId]);
  return {
    isOrthoBound: true, orthoCaseId: row.case_id, adjustmentId, adjustmentLocked: Boolean(row.locked),
    caseNumber: row.case_number || (row.case_id ? "ORTHO-" + row.case_id : null), doctorName: row.doctor_name,
    branchId: row.branch || "main",
  };
}

export type OrthoDocumentAction = "view_media" | "download_media" | "export_report" | "delete" | "create";

export async function mayAccessBoundDocument(query: Query, actor: OrthoActorSession, binding: OrthoDocumentBinding,
  patientId: number, action: OrthoDocumentAction) {
  if ((action === "delete" || action === "create") && binding.adjustmentLocked) return false;
  if (!binding.isOrthoBound || actor.isOwner === true) return true;
  const { permissions, fieldMatrix, blindEntryMode } = await resolveSessionOrthoPermissions(actor, {
    patientId: String(patientId), caseId: binding.orthoCaseId === null ? undefined : String(binding.orthoCaseId),
    caseNumber: binding.caseNumber ?? undefined, doctorName: binding.doctorName ?? undefined,
    branchId: binding.branchId, section: "media", tab: "media", field: "media", operation: action,
  }, query);
  if (!permissions["ortho.module.access"]) return false;
  if (action === "delete") return permissions["ortho.data.delete"];
  if (action === "create") return (fieldMatrix.media.canWrite || fieldMatrix.media.canBlindCreate)
    && (permissions["ortho.photo.upload"] || permissions["ortho.photo.capture"]);
  return !blindEntryMode && permissions["ortho.media.view"] && fieldMatrix.media.canRead
    && (action !== "download_media" || permissions["ortho.photo.download"])
    && (action !== "export_report" || permissions["ortho.report.export"]);
}

/** A bridge-linked attachment has the same privacy policy as an explicitly linked one. */
export async function filterVisiblePatientDocuments<T extends { id: number }>(
  query: Query, actor: OrthoActorSession, patientId: number, rows: T[], mayReadOrtho: boolean,
): Promise<T[]> {
  const bindings = await readOrthoDocumentBindings(query, rows.map(row => row.id));
  const decisions = new Map<string, boolean>();
  const visible: T[] = [];
  for (const row of rows) {
    const links = bindings.get(row.id);
    if (!links?.length) continue;
    let allowed = true;
    for (const binding of links) {
      if (!binding.isOrthoBound) continue;
      if (!mayReadOrtho) { allowed = false; break; }
      const key = JSON.stringify([binding.orthoCaseId, binding.caseNumber, binding.doctorName, binding.branchId]);
      if (!decisions.has(key)) decisions.set(key, await mayAccessBoundDocument(query, actor, binding, patientId, "view_media"));
      if (!decisions.get(key)) { allowed = false; break; }
    }
    if (allowed) visible.push(row);
  }
  return visible;
}
