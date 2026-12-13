import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PoolClient } from "pg";
import { staffIdentitySubstrateSql } from "../../../lib/staff-identity-substrate-schema.mjs";
import { initializeStaffIdentitySubstrate, bindStaffAccountIncarnation } from "../../../lib/staff-identity-substrate.mjs";
import { staffRuntimeSchemaSql } from "../../../lib/staff-runtime-schema.mjs";

/** Synthetic fixture only. The caller explicitly identifies the independently verified owner. */
export async function prepareSyntheticReadyOwner(c: PoolClient, verifiedOwnerId: number) {
  await c.query(readFileSync(join(process.cwd(), "__tests__/fixtures/staff-identity/frozen-0076.sql"), "utf8"));
  await c.query(staffIdentitySubstrateSql("public"));
  await c.query("BEGIN");
  let h = await initializeStaffIdentitySubstrate(c, "public");
  for (const { id } of (await c.query<{ id: number }>("SELECT id FROM users ORDER BY id")).rows)
    h = await bindStaffAccountIncarnation(c, { userId: id, currentSubjectId: null, expected: { generationId: h.generationId, registryRevision: h.registryRevision } }, "public");
  await c.query("COMMIT");
  await c.query(staffRuntimeSchemaSql("public"));
  await c.query("BEGIN");
  await c.query("UPDATE users SET authorization_mode='canonical'");
  await c.query("UPDATE staff_authority_control SET state='prepared',pending_owner_user_id=$1,conversion_digest=repeat('a',64),recovery_reference='synthetic-journey-fixture-not-bootstrap' WHERE singleton", [verifiedOwnerId]);
  await c.query("UPDATE staff_authority_control SET state='active',owner_user_id=$1,pending_owner_user_id=NULL WHERE singleton", [verifiedOwnerId]);
  await c.query("COMMIT");
  await c.query("UPDATE staff_identity_state SET status='ready',ready_owner_subject_id=(SELECT subject_id FROM staff_identity_current WHERE user_id=$1),ready_control_epoch=(SELECT binding_epoch FROM staff_authority_control) WHERE singleton", [verifiedOwnerId]);
}
