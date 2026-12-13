import type { OwnerSoftTrashableKind } from "./owner-trash-policy";

export const OWNER_HR_TRASH_SETTING_KEY = "owner_hr_trash_bin_v1";
export const OWNER_HR_TRASH_RETENTION_DAYS = 30;

export function sqlExcludeTrashedEntity(
  entityKind: OwnerSoftTrashableKind,
  entityIdExpr: string,
  schema?: string,
): string {
  const hrSettingsTable = schema ? `${schema}.hr_settings` : "hr_settings";
  return `NOT EXISTS (
    SELECT 1
      FROM ${hrSettingsTable} hst,
           jsonb_array_elements(COALESCE(hst.value->'items', '[]'::jsonb)) item
     WHERE hst.key = '${OWNER_HR_TRASH_SETTING_KEY}'
       AND item->>'restoredAt' IS NULL
       AND item->>'entityKind' = '${entityKind}'
       AND (item->>'entityId')::int = ${entityIdExpr}
  )`;
}

export function sqlExcludeTrashedHrStaff(
  staffIdExpr = "hr_staff.id",
  schema?: string,
): string {
  return sqlExcludeTrashedEntity("hr_staff", staffIdExpr, schema);
}

export function sqlExcludeTrashedHrContract(
  contractIdExpr = "c.id",
  schema?: string,
): string {
  return sqlExcludeTrashedEntity("hr_contract", contractIdExpr, schema);
}

export function sqlExcludeTrashedPatient(
  patientIdExpr = "patients.id",
  schema?: string,
): string {
  return sqlExcludeTrashedEntity("patient", patientIdExpr, schema);
}

export function sqlExcludeTrashedAppointment(
  appointmentIdExpr = "a.id",
  schema?: string,
): string {
  return sqlExcludeTrashedEntity("appointment", appointmentIdExpr, schema);
}

export function sqlExcludeTrashedVisit(
  visitIdExpr = "visits.id",
  schema?: string,
): string {
  return sqlExcludeTrashedEntity("visit", visitIdExpr, schema);
}

export function sqlExcludeTrashedLabOrder(
  labOrderIdExpr = "l.id",
  schema?: string,
): string {
  return sqlExcludeTrashedEntity("lab_order", labOrderIdExpr, schema);
}
