import { createHash } from "node:crypto";
import type { DbClient, Queryable } from "./db";
import type { MigrationFile } from "./migration-files";
import type { AppliedMigrationRow } from "./migrations";
import { STAFF_CAPABILITY_HISTORY_SQL } from "./staff-capability-history-schema";

export const STUDIO_PRIVACY_SHA = "20c54b375f7e41aaf2f22a2c4038de01c70da9b597b767bfe09e2cf7c7c18667";

// Before d2ba1b9 the same DDL additionally set a legacy flag on the lowest admin ID.
// Only inspect the historical receipt and catalog. Never replay its data update.
export const ORIGINAL_STUDIO_PRIVACY_SHA = "eca0ea806e0d69ae68b6796afa0f93e597e5cc936b6bb32d0aa58a54eaa7e86e";
export const studioPrivacyReceipts = [STUDIO_PRIVACY_SHA, ORIGINAL_STUDIO_PRIVACY_SHA];

export async function hasStudioPrivacyCatalog(client: Queryable) {
  const { rows } = await client.query(`
    SELECT (
      EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='users' AND column_name='is_owner'
          AND data_type='boolean' AND is_nullable='NO' AND column_default='false')
      AND NOT EXISTS (
        SELECT 1 FROM (VALUES
          ('ortho_permission_rules','granted_by_is_owner','boolean'),
          ('ortho_permission_delegations','created_by_is_owner','boolean'),
          ('ortho_permission_delegations','allowed_doctors_json','text'),
          ('ortho_permission_delegations','allowed_cases_json','text'),
          ('ortho_permission_audit_logs','details','text')
        ) AS expected(table_name,column_name,data_type)
        WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
          WHERE c.table_schema='public' AND c.table_name=expected.table_name
            AND c.column_name=expected.column_name AND c.data_type=expected.data_type
            AND c.is_nullable='NO')
      )
    ) AS compatible
  `);
  return rows.length === 1 && rows[0].compatible === true;
}

export async function assertStudioOwnerFlagForArchive(source: Queryable) {
  const receipt = await source.query(`SELECT 1 FROM public.schema_migrations
    WHERE version='0095' AND name='ortho_privacy_permissions' AND checksum=ANY($1::text[]) AND NOT adopted`, [studioPrivacyReceipts]);
  if (receipt.rows.length !== 1 || !await hasStudioPrivacyCatalog(source)) {
    throw new Error("BACKUP_UNVERIFIED_STUDIO_OWNER_FLAG");
  }
}

const STAFF_SHA = "c41fafdce9298d1e6299bfee2f5e25ab557b32ab9bdc96b3f0513d9eb083cdda";
const NUMBER_SHA = "48cca935c7cf01b6d4443ba99a86e1b6d2c234b261625b7de8ebf266314735a5";
const NUMBER_CATALOG_SHA = "a175e5a12a536992450015cd348c06b321fc23ecfa2940df914627218251c422";
const STAFF_CATALOG_SHA = "01452fd121e920f2c71e3884926ec477932f9bf256e128ace85d5fd45eed262f";
const numberingTables = ["patient_number_series", "patient_number_writer", "patient_numbering_policy"];
const staffTables = ["staff_owner_bindings", "staff_access_profiles", "staff_access_audit"];
const numberingFunctions = ["aqlan_hold_restored_numbering", "aqlan_assert_number_writer", "aqlan_series_suffix",
  "aqlan_series_next", "aqlan_allocate_patient_number", "aqlan_patient_writer_guard", "aqlan_patient_number_policy_monotonic"];

function numberedAt0100(row?: AppliedMigrationRow) {
  return row?.version === "0100" && row.name === "patient_number_series" && row.checksum === NUMBER_SHA && row.adopted === false;
}

// The two fingerprints come from the independently installed historical artifacts on PG 18.6.
// Exclude sequence positions and business rows. Include function bodies, trigger enablement,
// constraints, defaults and indexes, so an inactive restore guard cannot qualify for the bridge.
async function catalogDigest(client: Pick<DbClient, "query">, numbering: boolean) {
  const { rows } = await client.query<{ item: string }>(`
    WITH rel AS (SELECT oid,relname,relkind,relrowsecurity FROM pg_catalog.pg_class
      WHERE relnamespace='public'::regnamespace AND relname=ANY($1::text[])),
    entries AS (
      SELECT jsonb_build_array('table',relname,relkind,relrowsecurity) AS item FROM rel
      UNION ALL SELECT jsonb_build_array('column',r.relname,a.attname,format_type(a.atttypid,a.atttypmod),
        a.attnotnull,pg_get_expr(d.adbin,d.adrelid)) FROM rel r JOIN pg_attribute a ON a.attrelid=r.oid
        LEFT JOIN pg_attrdef d ON d.adrelid=r.oid AND d.adnum=a.attnum WHERE a.attnum>0 AND NOT a.attisdropped
      UNION ALL SELECT jsonb_build_array('constraint',r.relname,c.conname,pg_get_constraintdef(c.oid),c.convalidated)
        FROM rel r JOIN pg_constraint c ON c.conrelid=r.oid
      UNION ALL SELECT jsonb_build_array('index',r.relname,pg_get_indexdef(i.indexrelid),i.indisvalid,i.indisready)
        FROM rel r JOIN pg_index i ON i.indrelid=r.oid
      UNION ALL SELECT jsonb_build_array('function',pg_get_functiondef(p.oid)) FROM pg_proc p
        WHERE p.pronamespace='public'::regnamespace AND p.proname=ANY($2::text[])
      UNION ALL SELECT jsonb_build_array('trigger',pg_get_triggerdef(t.oid),t.tgenabled) FROM pg_trigger t
        WHERE NOT t.tgisinternal AND (t.tgrelid IN (SELECT oid FROM rel)
          OR ($3::boolean AND t.tgrelid=to_regclass('public.patients') AND t.tgname='patient_number_writer_guard'))
    ) SELECT item::text FROM entries ORDER BY item::text COLLATE "C"
  `, [numbering ? numberingTables : staffTables, numbering ? numberingFunctions : [], numbering]);
  return createHash("sha256").update(JSON.stringify(rows.map(row => row.item))).digest("hex");
}

async function verifyHistoricalNumbering(client: Pick<DbClient, "query">) {
  if (await catalogDigest(client, true) !== NUMBER_CATALOG_SHA) {
    throw new Error("HISTORICAL_0100_NUMBERING_CATALOG_MISMATCH");
  }
  const { rows } = await client.query("SELECT singleton FROM public.patient_number_writer WHERE singleton");
  if (rows.length !== 1) throw new Error("HISTORICAL_0100_NUMBERING_WRITER_MISSING");
}

/** On the Studio lineage, the immutable staff receipt attests real history tables. */
export async function verifyStudioStaffCatalog(client: DbClient) {
  const old = await client.query(`SELECT 1 FROM public.schema_migrations WHERE version='0095'
    AND name='ortho_privacy_permissions' AND NOT adopted AND checksum=ANY($1::text[])`,
    [studioPrivacyReceipts]);
  if (old.rows.length && await catalogDigest(client, false) !== STAFF_CATALOG_SHA) {
    throw new Error("HISTORICAL_0100_STAFF_CATALOG_MISMATCH");
  }
}

export async function matchesNumbered0100(client: Pick<DbClient, "query">, row: AppliedMigrationRow, file: MigrationFile) {
  if (!numberedAt0100(row) || file.filename !== "0100_staff_capability_grants.sql" || file.version !== "0100"
      || file.name !== "staff_capability_grants" || file.checksum !== STAFF_SHA) return false;
  await verifyHistoricalNumbering(client);
  // On this lineage only, 0103 also certifies that the historical staff DDL was installed.
  const bridge = await client.query("SELECT name,checksum,adopted FROM public.schema_migrations WHERE version='0103'");
  if (bridge.rows.length) {
    const [proof] = bridge.rows;
    if (proof.name !== "patient_number_series" || proof.checksum !== NUMBER_SHA || proof.adopted
        || await catalogDigest(client, false) !== STAFF_CATALOG_SHA) throw new Error("HISTORICAL_0100_BRIDGE_MISMATCH");
  }
  return true;
}

export async function applySeriesMigration(client: DbClient, file: MigrationFile, previous?: AppliedMigrationRow) {
  if (!numberedAt0100(previous)) {
    if (previous?.version !== "0100" || previous.name !== "staff_capability_grants" || previous.checksum !== STAFF_SHA || previous.adopted) {
      throw new Error("PATIENT_NUMBER_SERIES_REQUIRES_VERIFIED_0100");
    }
    await client.query(file.sql);
    return;
  }
  if (file.filename !== "0103_patient_number_series.sql" || file.name !== "patient_number_series"
      || file.checksum !== NUMBER_SHA || createHash("sha256").update(file.sql).digest("hex") !== NUMBER_SHA
      || createHash("sha256").update(STAFF_CAPABILITY_HISTORY_SQL).digest("hex") !== STAFF_SHA) {
    throw new Error("HISTORICAL_0100_BRIDGE_SOURCE_MISMATCH");
  }
  await verifyHistoricalNumbering(client);
  // This connection holds the migrator lock and the 0103 transaction. Never replay
  // the writer initializer, grant authority, or alter either 0100 receipt or a patient number.
  await client.query(STAFF_CAPABILITY_HISTORY_SQL);
  if (await catalogDigest(client, false) !== STAFF_CATALOG_SHA) throw new Error("HISTORICAL_0100_STAFF_CATALOG_MISMATCH");
}
