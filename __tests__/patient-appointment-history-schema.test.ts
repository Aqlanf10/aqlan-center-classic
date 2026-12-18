import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checksumOf, loadMigrationFiles } from "../lib/migration-files";
import { PATIENT_APPOINTMENT_HISTORY_SQL } from "../lib/patient-appointment-history-schema";

describe("patient appointment history index provenance", () => {
  it("uses identical numbered/runtime bytes within the reviewed composed migration chain", async () => {
    const sql = readFileSync("migrations/0067_patient_appointment_history_index.sql", "utf8");
    expect(sql).toBe(PATIENT_APPOINTMENT_HISTORY_SQL);
    const files = await loadMigrationFiles();
    expect(files.find(file => file.version === "0067")).toEqual({
      version: "0067", name: "patient_appointment_history_index",
      filename: "0067_patient_appointment_history_index.sql", sql, checksum: checksumOf(sql),
    });
    expect(files.filter(file => file.version >= "0066").map(file => file.filename)).toEqual([
      "0066_agreement_delta_amendments.sql",
      "0067_patient_appointment_history_index.sql",
      "0068_collection_attempt_retirements.sql",
      "0069_unpaid_currency_transitions.sql",
      "0074_lab_work_intents.sql",
      "0078_agreement_reconciliation.sql",
      "0079_ortho_followup_coverage.sql",
      "0080_patient_numbering.sql",
      "0081_invoice_archive.sql",
      "0082_invoice_service_additions.sql",
      "0083_inventory_procurement.sql",
      "0084_inventory_custody.sql",
      "0085_inventory_supplier_finance.sql",
      "0086_inventory_command_lifecycle.sql",
      "0087_agreement_reminder_metadata.sql",
      "0089_lab_shade_specification.sql",
      "0095_ortho_privacy_permissions.sql",
      "0096_ortho_adjustment_photos.sql",
      "0097_ortho_advanced_workspace_ai.sql",
      "0098_insurance_billing_automation.sql",
      "0099_insurance_company_settings.sql",
      "0100_staff_capability_grants.sql",
      "0101_lab_dispatch_and_units.sql",
      "0102_supplier_partial_returns.sql",
      "0103_patient_number_series.sql",
      "0104_studio_numbering_handoff.sql",
      "0105_supplier_advances_and_opening_import.sql",
      "0106_owner_setup_tokens.sql",
      "0107_hr_person_identity_and_lifecycle.sql",
    "0108_lab_operations_custody_and_agreements.sql", "0109_prescription_doctor_snapshot.sql", "0110_radiology_requests.sql",
    ]);
  });

  it("adds only the measured index, without adopting a same-name object or changing rows", () => {
    const body = PATIENT_APPOINTMENT_HISTORY_SQL.replace(/^--.*$/gm, "").trim();
    expect(body).toBe("CREATE INDEX appointments_patient_history_idx\n  ON appointments (patient_id, scheduled_date, scheduled_time, id);");
    const db = readFileSync("lib/db.ts", "utf8");
    expect(db).toMatch(/applyRuntimeMigrationFiles\(getPool\(\),\s*\[\{\s*version:\s*"0067"/);
    expect(db).toContain("checksum: checksumOf(PATIENT_APPOINTMENT_HISTORY_SQL)");
  });
});
