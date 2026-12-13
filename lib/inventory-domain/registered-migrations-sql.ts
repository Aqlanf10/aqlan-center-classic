/**
 * Canonical registered SQL strings for M4 inventory & procurement migrations (0083–0086).
 * Kept byte-for-byte identical to migrations/0083..0086_*.sql so both `migrate()` and
 * `ensureSchema()` -> `applyRuntimeMigrationFiles()` converge to the exact same SHA-256
 * checksums and PostgreSQL 18 catalog.
 */
import { INVENTORY_PROCUREMENT_SQL } from "./schema-proposal";
import { INVENTORY_CUSTODY_SQL } from "./custody-schema-proposal";
import { INVENTORY_SUPPLIER_FINANCE_SQL } from "./supplier-finance-schema-proposal";
import { INVENTORY_SUPPLIER_NUMBER_SQL } from "./supplier-number-schema-proposal";
import { INVENTORY_COMMAND_LIFECYCLE_SQL } from "./command-lifecycle-schema-proposal";
import { INVENTORY_SUPPLIER_TRANSPORT_SQL } from "./supplier-transport-schema-proposal";

function lf(sql: string): string {
  return `${sql.replace(/\r\n/g, "\n").trim()}\n`;
}

export const INVENTORY_PROCUREMENT_MIGRATION_SQL = lf(
  `-- 0083_inventory_procurement.sql\n${INVENTORY_PROCUREMENT_SQL}`,
);

export const INVENTORY_CUSTODY_MIGRATION_SQL = lf(
  `-- 0084_inventory_custody.sql\n${INVENTORY_CUSTODY_SQL}`,
);

export const INVENTORY_SUPPLIER_FINANCE_MIGRATION_SQL = lf(
  `-- 0085_inventory_supplier_finance.sql\n${INVENTORY_SUPPLIER_FINANCE_SQL}\n${INVENTORY_SUPPLIER_NUMBER_SQL}`,
);

export const INVENTORY_COMMAND_LIFECYCLE_MIGRATION_SQL = lf(
  `-- 0086_inventory_command_lifecycle.sql\n${INVENTORY_COMMAND_LIFECYCLE_SQL}\n${INVENTORY_SUPPLIER_TRANSPORT_SQL}`,
);
