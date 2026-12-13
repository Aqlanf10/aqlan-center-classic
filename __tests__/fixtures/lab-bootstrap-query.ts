import assert from "node:assert/strict";
import { createHash } from "node:crypto";

interface Receipt {
  version: string;
  name: string;
  checksum: string;
  adopted: boolean;
  applied_at: Date;
}

// Only the lab writer is under test. Initialize its SQL double with the real
// bootstrap, retaining the INSERTs it issues across connections and commits.
export function labBootstrapQuery() {
  const receipts = new Map<string, Receipt>();
  let registered = false;
  let previousSql = "";
  let pending: Receipt | undefined;
  return async (sql: string, values: unknown[] = []) => {
    const precedingSql = previousSql;
    previousSql = sql;
    if (sql.includes("AS markers")) return { rows: [{ markers: "0", users_kind: null, parties_kind: null }] };
    if (sql.includes("AS present")) return { rows: [{ present: false }] };
    if (sql.includes("to_regclass('public.schema_migrations') IS NOT NULL AS exists")) return { rows: [{ exists: registered }] };
    if (sql.includes("CREATE TABLE IF NOT EXISTS schema_migrations")) registered = true;
    if (sql.includes("SELECT version, name, checksum, applied_at, adopted FROM schema_migrations")) {
      return { rows: [...receipts.values()].sort((a,b) => a.version.localeCompare(b.version)) };
    }
    if (sql.includes("INSERT INTO schema_migrations (version, name, checksum, adopted)")) {
      const [version,name,checksum,adopted] = values;
      assert.equal(checksum, createHash("sha256").update(precedingSql).digest("hex"));
      assert.equal(adopted,false);
      pending = { version:String(version), name:String(name), checksum:String(checksum), adopted, applied_at:new Date(0) };
    }
    if (sql === "COMMIT" && pending) receipts.set(pending.version,pending);
    if (sql === "COMMIT" || sql === "ROLLBACK") pending = undefined;
    return { rows: [] };
  };
}
