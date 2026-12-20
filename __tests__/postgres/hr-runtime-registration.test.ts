import { RADIOLOGY_REQUESTS_SQL } from "../../lib/clinical-issuance-schema";
import { PRESCRIPTION_DOCTOR_SNAPSHOT_SQL } from "../../lib/clinical-issuance-schema";
import { STUDIO_NUMBERING_HANDOFF_SQL } from "../../lib/studio-numbering-handoff-schema";
import { SUPPLIER_ADVANCES_AND_OPENING_IMPORT_SQL } from "../../lib/supplier-advances-and-opening-import-schema";
import { OWNER_SETUP_TOKENS_SQL } from "../../lib/owner-setup-schema";
import { HR_PERSON_IDENTITY_AND_LIFECYCLE_SQL } from "../../lib/hr-person-identity-lifecycle-schema";
import { LAB_OPERATIONS_CUSTODY_AND_AGREEMENTS_SQL } from "../../lib/lab-operations-custody-schema";
import { STAFF_CAPABILITY_HISTORY_SQL } from "../../lib/staff-capability-history-schema";
import { SUPPLIER_PARTIAL_RETURNS_SQL } from "../../lib/supplier-partial-returns-schema";
import { LAB_DISPATCH_AND_UNITS_SQL } from "../../lib/lab-dispatch-and-units-schema";
import { PATIENT_NUMBER_SERIES_SQL } from "../../lib/patient-number-series-schema";
import { LAB_WORK_INTENT_SQL } from "../../lib/lab-work-intent-schema";
import { ORTHO_FOLLOWUP_COVERAGE_SQL } from "../../lib/ortho-followup-coverage-schema";
import { PATIENT_NUMBERING_SQL } from "../../lib/patient-numbering-schema";
import { INVOICE_ARCHIVE_SQL } from "../../lib/invoice-archive-schema";
import { INVOICE_SERVICE_ADDITIONS_SQL } from "../../lib/invoice-service-additions-schema";
import { LAB_SHADE_SPECIFICATION_SQL } from "../../lib/lab-shade-schema";
import {
  INVENTORY_PROCUREMENT_MIGRATION_SQL,
  INVENTORY_CUSTODY_MIGRATION_SQL,
  INVENTORY_SUPPLIER_FINANCE_MIGRATION_SQL,
  INVENTORY_COMMAND_LIFECYCLE_MIGRATION_SQL,
} from '../../lib/inventory-domain/registered-migrations-sql';
import {
  ORTHO_PRIVACY_PERMISSIONS_SQL,
  ORTHO_ADJUSTMENT_PHOTOS_SQL,
  ORTHO_ADVANCED_WORKSPACE_AI_SQL,
} from '../../lib/ortho-phase2-schema';
import {
  INSURANCE_BILLING_AUTOMATION_SQL,
  INSURANCE_COMPANY_SETTINGS_SQL,
} from '../../lib/insurance-schema';
import { AGREEMENT_REMINDER_GUARD_SQL } from "../../lib/agreement-reminder-guard-schema";
import { AGREEMENT_RECONCILIATION_SQL } from "../../lib/agreement-reconciliation-schema";
import { PATIENT_APPOINTMENT_HISTORY_SQL } from "../../lib/patient-appointment-history-schema";
import {APPROVED_AGREEMENT_SQL} from "../../lib/approved-agreement-schema";
import { INVENTORY_PURCHASE_RECEIPTS_SQL } from "../../lib/inventory-purchase-schema";
import { COLLECTION_ATTEMPT_RETIREMENT_SQL } from "../../lib/collection-attempt-schema";
import { UNPAID_CURRENCY_TRANSITION_SQL } from "../../lib/unpaid-currency-schema";
import { AGREEMENT_DELTA_SQL } from "../../lib/agreement-delta-schema";
import {INVOICE_CURRENCY_MIGRATION} from "../../lib/invoice-currency-runtime";
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { openBackupTimestampFixture } from './_backup-timestamp-fixture';
import { applyRuntimeMigrationFiles, loadMigrationFiles, migrate } from '../../lib/migrations';
import bundled from '../../lib/hr-temporal-schema.generated.json';
import ortho from '../../lib/ortho-assessment-runtime.generated.json';

let fixture: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
let db: typeof import('../../lib/db');
const originalUrl = process.env.DATABASE_URL, originalSeed = process.env.SKIP_SEED;
beforeAll(async () => {
  fixture = await openBackupTimestampFixture({ ...process.env });
  process.env.DATABASE_URL = fixture.source.options.connectionString!;
  process.env.SKIP_SEED = 'true';
  db = await import('../../lib/db');
  await db.resetPoolForTesting(); await db.ensureSchema();
});
afterAll(async () => {
  try { await db?.resetPoolForTesting(); } finally {
    if (originalUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = originalUrl;
    if (originalSeed === undefined) delete process.env.SKIP_SEED; else process.env.SKIP_SEED = originalSeed;
    await fixture?.close();
  }
});
it('runtime registers exact additive contracts without fabricating facts, receipts, or old migration ownership', async () => {
  const approved = (await loadMigrationFiles()).find(file => file.version === "0064")!;
  expect(approved).toMatchObject({name:"approved_agreement_principal",filename:"0064_approved_agreement_principal.sql",checksum:"aefc040a29c8b887a8eeca073103ce4268a8851b89e0025b406941e48f247655"});
  expect(approved.sql).toBe(APPROVED_AGREEMENT_SQL);
  const registered = (await fixture.source.query('SELECT version,name,checksum,adopted FROM schema_migrations ORDER BY version')).rows;
  expect(registered).toEqual([...ortho, ...bundled,INVOICE_CURRENCY_MIGRATION,{version:"0064",name:"approved_agreement_principal",checksum:createHash("sha256").update(APPROVED_AGREEMENT_SQL).digest("hex")},
    { version: "0065", name: "inventory_purchase_receipts", checksum: createHash("sha256").update(INVENTORY_PURCHASE_RECEIPTS_SQL).digest("hex") },
    { version: "0066", name: "agreement_delta_amendments", checksum: createHash("sha256").update(AGREEMENT_DELTA_SQL).digest("hex") },
    { version: "0067", name: "patient_appointment_history_index", checksum: createHash("sha256").update(PATIENT_APPOINTMENT_HISTORY_SQL).digest("hex") },
    { version: "0068", name: "collection_attempt_retirements", checksum: createHash("sha256").update(COLLECTION_ATTEMPT_RETIREMENT_SQL).digest("hex") },
    { version: "0069", name: "unpaid_currency_transitions", checksum: createHash("sha256").update(UNPAID_CURRENCY_TRANSITION_SQL).digest("hex") },
    { version: "0074", name: "lab_work_intents", checksum: createHash("sha256").update(LAB_WORK_INTENT_SQL).digest("hex") },
    { version: "0078", name: "agreement_reconciliation", checksum: createHash("sha256").update(AGREEMENT_RECONCILIATION_SQL).digest("hex") },
    { version: "0079", name: "ortho_followup_coverage", checksum: createHash("sha256").update(ORTHO_FOLLOWUP_COVERAGE_SQL).digest("hex") },
    { version: "0080", name: "patient_numbering", checksum: createHash("sha256").update(PATIENT_NUMBERING_SQL).digest("hex") },
    { version: "0081", name: "invoice_archive", checksum: createHash("sha256").update(INVOICE_ARCHIVE_SQL).digest("hex") },
    { version: "0082", name: "invoice_service_additions", checksum: createHash("sha256").update(INVOICE_SERVICE_ADDITIONS_SQL).digest("hex") },
    { version: "0083", name: "inventory_procurement", checksum: createHash("sha256").update(INVENTORY_PROCUREMENT_MIGRATION_SQL).digest("hex") },
    { version: "0084", name: "inventory_custody", checksum: createHash("sha256").update(INVENTORY_CUSTODY_MIGRATION_SQL).digest("hex") },
    { version: "0085", name: "inventory_supplier_finance", checksum: createHash("sha256").update(INVENTORY_SUPPLIER_FINANCE_MIGRATION_SQL).digest("hex") },
    { version: "0086", name: "inventory_command_lifecycle", checksum: createHash("sha256").update(INVENTORY_COMMAND_LIFECYCLE_MIGRATION_SQL).digest("hex") },
    { version: "0087", name: "agreement_reminder_metadata", checksum: createHash("sha256").update(AGREEMENT_REMINDER_GUARD_SQL).digest("hex") },
    { version: "0089", name: "lab_shade_specification", checksum: createHash("sha256").update(LAB_SHADE_SPECIFICATION_SQL).digest("hex") },
    { version: "0095", name: "ortho_privacy_permissions", checksum: createHash("sha256").update(ORTHO_PRIVACY_PERMISSIONS_SQL).digest("hex") },
    { version: "0096", name: "ortho_adjustment_photos", checksum: createHash("sha256").update(ORTHO_ADJUSTMENT_PHOTOS_SQL).digest("hex") },
    { version: "0097", name: "ortho_advanced_workspace_ai", checksum: createHash("sha256").update(ORTHO_ADVANCED_WORKSPACE_AI_SQL).digest("hex") },
    { version: "0098", name: "insurance_billing_automation", checksum: createHash("sha256").update(INSURANCE_BILLING_AUTOMATION_SQL).digest("hex") },
    { version: "0099", name: "insurance_company_settings", checksum: createHash("sha256").update(INSURANCE_COMPANY_SETTINGS_SQL).digest("hex") },
    { version: "0100", name: "staff_capability_grants", checksum: createHash("sha256").update(STAFF_CAPABILITY_HISTORY_SQL).digest("hex") },
    { version: "0101", name: "lab_dispatch_and_units", checksum: createHash("sha256").update(LAB_DISPATCH_AND_UNITS_SQL).digest("hex") },
    { version: "0102", name: "supplier_partial_returns", checksum: createHash("sha256").update(SUPPLIER_PARTIAL_RETURNS_SQL).digest("hex") },
    { version: "0103", name: "patient_number_series", checksum: createHash("sha256").update(PATIENT_NUMBER_SERIES_SQL).digest("hex") },
    { version: "0104", name: "studio_numbering_handoff", checksum: createHash("sha256").update(STUDIO_NUMBERING_HANDOFF_SQL).digest("hex") },
    { version: "0105", name: "supplier_advances_and_opening_import", checksum: createHash("sha256").update(SUPPLIER_ADVANCES_AND_OPENING_IMPORT_SQL).digest("hex") },
    { version: "0106", name: "owner_setup_tokens", checksum: createHash("sha256").update(OWNER_SETUP_TOKENS_SQL).digest("hex") },
    { version: "0107", name: "hr_person_identity_and_lifecycle", checksum: createHash("sha256").update(HR_PERSON_IDENTITY_AND_LIFECYCLE_SQL).digest("hex") },
    { version: "0108", name: "lab_operations_custody_and_agreements", checksum: createHash("sha256").update(LAB_OPERATIONS_CUSTODY_AND_AGREEMENTS_SQL).digest("hex") },
    { version: "0109", name: "prescription_doctor_snapshot", checksum: createHash("sha256").update(PRESCRIPTION_DOCTOR_SNAPSHOT_SQL).digest("hex") },
    { version: "0110", name: "radiology_requests", checksum: createHash("sha256").update(RADIOLOGY_REQUESTS_SQL).digest("hex") },
  ].map(file => ({ version: file.version, name: file.name, checksum: file.checksum, adopted: false })));
  for (const table of ['hr_effective_streams', 'hr_effective_revisions', 'hr_temporal_write_receipts', 'hr_staff', 'hr_settings', 'inventory_purchase_receipts']) {
    expect((await fixture.source.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, table).toBe(0);
  }
  expect(await applyRuntimeMigrationFiles(fixture.source, bundled)).toEqual([]);
  expect(await applyRuntimeMigrationFiles(fixture.source, bundled)).toEqual([]);
});
it('runtime and full migrator serialize on one lock across actual gaps, with one record per version', async () => {
  const files = await loadMigrationFiles();
  await migrate(fixture.sqlTarget, { apply: true, files: files.filter(file => file.version < '0056') });
  // Separate pools/connections, so an application-local lock cannot satisfy this invariant.
  const { Pool } = await import('pg');
  const competitor = new Pool({ connectionString: fixture.sqlTarget.options.connectionString!, ssl: false });
  try {
    await Promise.all([applyRuntimeMigrationFiles(fixture.sqlTarget, bundled), migrate(competitor, { apply: true, files })]);
    const registered = (await fixture.sqlTarget.query('SELECT version,checksum FROM schema_migrations ORDER BY version')).rows;
    expect(registered).toEqual(files.map(file => ({ version: file.version, checksum: file.checksum })));
    expect((await migrate(competitor, { apply: true, files })).appliedVersions).toEqual([]);
    expect(await applyRuntimeMigrationFiles(fixture.sqlTarget, bundled)).toEqual([]);
  } finally { await competitor.end(); }
});
it('rejects an older or corrupted0057 registry before changing any other extension', async () => {
  const bad = 'd0586f05f3421d40243cff642edb7f02e38ab2aacc640c0492d6bb5c0395c3b9';
  await fixture.source.query("UPDATE schema_migrations SET checksum=$1 WHERE version='0057'", [bad]);
  const before = (await fixture.source.query('SELECT to_jsonb(t)::text AS row FROM schema_migrations t ORDER BY version')).rows;
  try {
    await expect(applyRuntimeMigrationFiles(fixture.source, bundled)).rejects.toThrow('RUNTIME_MIGRATION_REGISTRY_MISMATCH: 0057');
    expect((await fixture.source.query('SELECT to_jsonb(t)::text AS row FROM schema_migrations t ORDER BY version')).rows).toEqual(before);
  } finally { await fixture.source.query("UPDATE schema_migrations SET checksum=$1 WHERE version='0057'", [bundled[1].checksum]); }
});
it('rolls back failed0058 DDL and its registry row, then retries the exact allocated source successfully', async () => {
  const files = await loadMigrationFiles();
  await migrate(fixture.archiveTarget, { apply: true, files: files.filter(file => file.version < '0058') });
  const sql = bundled[2].sql + '\nSELECT 1 / 0;\n';
  const failing = { ...bundled[2], sql, checksum: createHash('sha256').update(sql).digest('hex') };
  await expect(applyRuntimeMigrationFiles(fixture.archiveTarget, [failing])).rejects.toThrow('division by zero');
  expect((await fixture.archiveTarget.query("SELECT to_regclass('public.hr_temporal_write_receipts') AS name")).rows[0].name).toBeNull();
  expect((await fixture.archiveTarget.query("SELECT version FROM schema_migrations WHERE version='0058'")).rows).toEqual([]);
  expect(await applyRuntimeMigrationFiles(fixture.archiveTarget, bundled)).toEqual(['0058']);
  expect((await fixture.archiveTarget.query("SELECT checksum FROM schema_migrations WHERE version='0058'")).rows[0].checksum).toBe(bundled[2].checksum);
});
