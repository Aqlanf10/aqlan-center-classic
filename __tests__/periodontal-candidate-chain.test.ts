import { loadMigrationFiles } from "../lib/migration-files";
import { describe, expect, it } from "vitest";
import { periodontalCandidateMigrationVersion } from "./postgres/_periodontal-fixture";

const baseline = () => Array.from({ length: 40 }, (_, index) => ({
  version: String(index + 1).padStart(4, "0"), filename: `${String(index + 1).padStart(4, "0")}_baseline.sql`,
}));
const invoice = { version: "0041", filename: "0041_invoice_clinical_linkage.sql" };
const legacy = { version: "0042", filename: "0042_legacy_treatment_agreements.sql" };

const coverage = { version: "0043", filename: "0043_legacy_treatment_coverage.sql" };

describe("inactive periodontal candidate uses a reviewed collision-free test-only version", () => {
  it("accepts the exact composed 0066–0069 chain and reviewed branch variants, retaining sentinel 9000", async () => {
    const files = await loadMigrationFiles();
    expect(files).toHaveLength(91);
    expect(files.slice(80).map(file => file.filename)).toEqual([
      "0100_staff_capability_grants.sql", "0101_lab_dispatch_and_units.sql",
      "0102_supplier_partial_returns.sql", "0103_patient_number_series.sql",
      "0104_studio_numbering_handoff.sql", "0105_supplier_advances_and_opening_import.sql", "0106_owner_setup_tokens.sql",
      "0107_hr_person_identity_and_lifecycle.sql",
      "0108_lab_operations_custody_and_agreements.sql", "0109_prescription_doctor_snapshot.sql", "0110_radiology_requests.sql",
    ]);
    expect(files[79]).toMatchObject({ version: "0099", filename: "0099_insurance_company_settings.sql" });
    expect(files[78]).toMatchObject({ version: "0098", filename: "0098_insurance_billing_automation.sql" });
    expect(files[77]).toMatchObject({ version: "0097", filename: "0097_ortho_advanced_workspace_ai.sql" });
    expect(files[76]).toMatchObject({ version: "0096", filename: "0096_ortho_adjustment_photos.sql" });
    expect(files[75]).toMatchObject({ version: "0095", filename: "0095_ortho_privacy_permissions.sql" });
    expect(files[74]).toMatchObject({ version: "0089", filename: "0089_lab_shade_specification.sql" });
    expect(files[73]).toMatchObject({ version: "0087", filename: "0087_agreement_reminder_metadata.sql" });
    expect(files[72]).toMatchObject({ version: "0086", filename: "0086_inventory_command_lifecycle.sql" });
    expect(files[71]).toMatchObject({ version: "0085", filename: "0085_inventory_supplier_finance.sql" });
    expect(files[70]).toMatchObject({ version: "0084", filename: "0084_inventory_custody.sql" });
    expect(files[69]).toMatchObject({ version: "0083", filename: "0083_inventory_procurement.sql" });
    expect(files[68]).toMatchObject({ version: "0082", filename: "0082_invoice_service_additions.sql" });
    expect(files[67]).toMatchObject({ version: "0081", filename: "0081_invoice_archive.sql" });
    expect(files[66]).toMatchObject({ version: "0080", filename: "0080_patient_numbering.sql" });
    expect(files[65]).toMatchObject({version:"0079",filename:"0079_ortho_followup_coverage.sql"});
    expect(files[64]).toMatchObject({ version: "0078", filename: "0078_agreement_reconciliation.sql" });
    expect(files[63]).toMatchObject({version:"0074",filename:"0074_lab_work_intents.sql"});
    expect(files[62]).toMatchObject({ version: "0069", filename: "0069_unpaid_currency_transitions.sql" });
    expect(files[61]).toMatchObject({ version: "0068", filename: "0068_collection_attempt_retirements.sql" });
    expect(files[60]).toMatchObject({ version: "0067", filename: "0067_patient_appointment_history_index.sql" });
    expect(files[59]).toMatchObject({ version: "0066", filename: "0066_agreement_delta_amendments.sql" });
    expect(files[58]).toMatchObject({ version: "0065", filename: "0065_inventory_purchase_receipts.sql" });
    expect(files[57]).toMatchObject({version:"0064",filename:"0064_approved_agreement_principal.sql"});
    expect(periodontalCandidateMigrationVersion(files)).toBe("9000");
    expect(periodontalCandidateMigrationVersion(files.slice(0,62))).toBe("9000");
    expect(periodontalCandidateMigrationVersion(files.slice(0,61))).toBe("9000");
    expect(periodontalCandidateMigrationVersion(files.slice(0,60))).toBe("9000");
    expect(periodontalCandidateMigrationVersion(files.filter(file => file.version !== "0067"))).toBe("9000");
    expect(periodontalCandidateMigrationVersion(files.filter(file => !["0066", "0068", "0069", "0074", "0078", "0079", "0080", "0081", "0082", "0083", "0084", "0085", "0086", "0087", "0089", "0095", "0096", "0097", "0098", "0099", "0100", "0101", "0102", "0103", "0104", "0105", "0106", "0107", "0108", "0109", "0110"].includes(file.version)))).toBe("9000");
    expect(periodontalCandidateMigrationVersion(files.slice(0,59))).toBe("9000");
    expect(periodontalCandidateMigrationVersion(files.slice(0,58))).toBe("9000");
    expect(periodontalCandidateMigrationVersion(files.slice(0,57))).toBe("9000");
    expect(()=>periodontalCandidateMigrationVersion([...files,{version:"0067",filename:"0067_unknown.sql"}])).toThrow();
    for (let index = 40; index < files.length; index++) {
      expect(()=>periodontalCandidateMigrationVersion(files.map((file,n)=>n===index?{...file,filename:`${file.version}_unknown.sql`}:file))).toThrow();
      if(index < files.length-1 && !["0067","0074","0079","0080"].includes(files[index].version)) expect(()=>periodontalCandidateMigrationVersion(files.filter((_,n)=>n!==index))).toThrow();
    }
  });
  it("keeps the pre-invoice baseline at test-only 0041", () => {
    expect(periodontalCandidateMigrationVersion(baseline())).toBe("0041");
  });
  it("preserves invoice 0041 and proposes test-only 0042", () => {
    expect(periodontalCandidateMigrationVersion([...baseline(), invoice])).toBe("0042");
  });
  it("preserves legacy 0042 when present and proposes test-only 0043", () => {
    expect(periodontalCandidateMigrationVersion([...baseline(), invoice, legacy])).toBe("0043");
  });
  it("preserves immutable coverage0043 and selects only test-only0044", () => {
    expect(periodontalCandidateMigrationVersion([...baseline(), invoice, legacy, coverage])).toBe("0044");
  });
  it("does not weaken gap, ordering, suffix or future-baseline guards", () => {
    expect(() => periodontalCandidateMigrationVersion(baseline().slice(1))).toThrow();
    expect(() => periodontalCandidateMigrationVersion([...baseline(), invoice, coverage])).toThrow();
    expect(() => periodontalCandidateMigrationVersion([...baseline(), invoice, legacy, legacy])).toThrow();
    expect(() => periodontalCandidateMigrationVersion([...baseline(), invoice, legacy, { ...coverage, filename: "0043_unreviewed.sql" }])).toThrow();
    expect(() => periodontalCandidateMigrationVersion([...baseline(), invoice, legacy, coverage, { version: "0044", filename: "0044_future.sql" }])).toThrow();
    expect(() => periodontalCandidateMigrationVersion([...baseline().slice(0, 39), invoice])).toThrow();
    expect(() => periodontalCandidateMigrationVersion([...baseline(), legacy])).toThrow();
    expect(() => periodontalCandidateMigrationVersion([...baseline(), { ...invoice, filename: "0041_unreviewed.sql" }])).toThrow();
    expect(() => periodontalCandidateMigrationVersion([...baseline(), invoice, legacy, { version: "0043", filename: "0043_future.sql" }])).toThrow();
  });
  it("recognizes only the root-allocated0059 extension without filling reserved gaps",()=>{
    const files=[...baseline(),invoice,legacy,coverage,{version:"0059",filename:"0059_invoice_debt_installments.sql"}];
    expect(periodontalCandidateMigrationVersion(files)).toBe("0060");
    expect(periodontalCandidateMigrationVersion([...files,{version:"0060",filename:"0060_historical_treatment_documents.sql"}])).toBe("0061");
    const corrections=[...files,{version:"0060",filename:"0060_historical_treatment_documents.sql"},{version:"0061",filename:"0061_invoice_correction_lineage.sql"}];
    expect(periodontalCandidateMigrationVersion(corrections)).toBe("0062");
    expect(()=>periodontalCandidateMigrationVersion([...corrections.slice(0,-1),{version:"0061",filename:"0061_unreviewed.sql"}])).toThrow();
    expect(()=>periodontalCandidateMigrationVersion([...files,{version:"0060",filename:"0060_unreviewed.sql"}])).toThrow();
    expect(()=>periodontalCandidateMigrationVersion([...files.slice(0,43),{version:"0059",filename:"0059_unreviewed.sql"}])).toThrow();
  });
  it("accepts only the exact composed HR/invoice chain and keeps the candidate test-only", () => {
    const hr = ["0045_hr_staff.sql", "0046_hr_tasks.sql", "0048_hr_contracts_attendance_leaves.sql", "0049_hr_payroll_disbursements.sql", "0050_hr_payroll_integrity.sql", "0056_hr_employment_history.sql", "0057_hr_schedule_policy_versions.sql", "0058_hr_temporal_write_receipts.sql"].map(filename => ({ version: filename.slice(0, 4), filename }));
    const files = [...baseline(), invoice, legacy, coverage, ...hr, {version:"0059",filename:"0059_invoice_debt_installments.sql"}, {version:"0060",filename:"0060_historical_treatment_documents.sql"}, {version:"0061",filename:"0061_invoice_correction_lineage.sql"}];
    expect(periodontalCandidateMigrationVersion(files)).toBe("0062");
    for (let index = 43; index < files.length; index++) {
      const changed = files.map((file, n) => n === index ? { ...file, filename: `${file.version}_unreviewed.sql` } : file);
      expect(() => periodontalCandidateMigrationVersion(changed)).toThrow();
      expect(() => periodontalCandidateMigrationVersion(files.filter((_, n) => n !== index))).toThrow();
    }
    const reordered = [...files]; [reordered[43], reordered[44]] = [reordered[44], reordered[43]];
    expect(() => periodontalCandidateMigrationVersion(reordered)).toThrow();
  });
});
