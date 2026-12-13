import { join } from "node:path";
import type { DbPool } from "./db";
import { loadMigrationFiles, migrationStatus } from "./migrations";

/** Read-only alternative to runtime DDL for an installation provisioned by db:migrate. */
export async function verifyMigratedStartup(pool: DbPool) {
  const files = await loadMigrationFiles(join(process.cwd(),"migrations"));
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const scoped = {query:client.query.bind(client), connect:async()=>({query:client.query.bind(client),release(){}})};
    const status = await migrationStatus(scoped,files);
    if (!status.consistent) {
      throw new Error("MIGRATED_SCHEMA_NOT_READY: apply and verify the explicit migration chain before startup.");
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(()=>{});
    throw error;
  } finally { client.release(); }
}
