import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import { isStaffCapability, type StaffCapability, type StaffRecordScope } from "./staff-capability-catalogue";
import type { VerifiedDurableSession } from "./staff-durable-session";

function grantList(value: unknown): StaffCapability[] {
  return Array.isArray(value) ? value.filter(isStaffCapability) : [];
}

function scopeChange(value: unknown): StaffRecordScope[] {
  return Array.isArray(value) && value.length === 2 && value[0] !== value[1]
    && value.every(scope => scope === "none" || scope === "own" || scope === "all") ? value : [];
}

export function readCanonicalStaffAudit(handle: VerifiedDurableSession, userId: number | null, limit: number) {
  return runCanonicalReadSnapshot(handle, "audit.view", async ({ query }) => {
    const { rows } = await query<{
      id: string; action: string; entity_id: string; actor: string; created_at: Date;
      added: unknown; removed: unknown; patient_scope: unknown; appointment_scope: unknown;
      revision: unknown; fields: unknown;
    }>(`SELECT id::text, action, entity_id, actor, created_at,
               details->'added' AS added, details->'removed' AS removed,
               details->'patientScope' AS patient_scope, details->'appointmentScope' AS appointment_scope,
               details->'revision' AS revision, details->'fields' AS fields
          FROM audit_log
         WHERE entity='user' AND action IN ('staff.capabilities.update','staff.account.update','staff.account.create','owner.self_clinician_binding')
           AND ($1::text IS NULL OR entity_id=$1::text)
         ORDER BY created_at DESC, audit_log.id DESC LIMIT $2`, [userId === null ? null : String(userId), limit]);
    return {
      entries: rows.map(row => ({
        id: row.id, action: row.action, entityId: row.entity_id, actor: row.actor,
        summary:
          row.action === "staff.capabilities.update"
            ? "تعديل صلاحيات الموظف"
            : row.action === "staff.account.create"
              ? "إنشاء حساب الموظف (B2)"
              : row.action === "owner.self_clinician_binding"
                ? "ربط حساب المالك المحمي بجهة طبيب وملف موارد بشرية"
                : "تعديل حساب الموظف",
        createdAt: row.created_at.toISOString(),
        added: grantList(row.added), removed: grantList(row.removed),
        patientScope: scopeChange(row.patient_scope), appointmentScope: scopeChange(row.appointment_scope),
        revision: typeof row.revision === "number" && Number.isSafeInteger(row.revision) ? row.revision : null,
        fields: Array.isArray(row.fields) ? row.fields.filter((field): field is string =>
          ["displayName", "active", "roleLabel", "clinicianPartyId", "temporaryPassword"].includes(field)) : [],
      })),
    };
  }, { errorPrefix: "STAFF_READ", maxBytes: 1024 * 1024 });
}
