/**
 * Checks origin of an existing legacy owner setup receipt before preparing a
 * unified-identity rehearsal. Evidence only: never binds, migrates, or grants.
 * Call with a dedicated, non-transactional client on an independently verified
 * private rehearsal target; the supplied environment fingerprint must come
 * from that target's verified runtime context, never from an imported backup.
 */
export async function inspectOwnerSetupReceipt(client, { expectedDatabase, expectedEnvironmentFingerprint } = {}) {
  const outcome = (receiptMatched, reasons) => ({ receiptMatched, cutoverAuthorized: false, reasons });
  if (typeof expectedDatabase !== "string" || !expectedDatabase.trim()) return outcome(false, ["ISOLATED_TARGET_REQUIRED"]);
  if (typeof expectedEnvironmentFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(expectedEnvironmentFingerprint)) {
    return outcome(false, ["VERIFIED_ENVIRONMENT_REQUIRED"]);
  }
  let started = false;
  let result;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    started = true;
    const target = await client.query("SELECT current_database() AS database, current_setting('transaction_read_only') = 'on' AS read_only");
    if (target.rows.length !== 1 || target.rows[0].database !== expectedDatabase || target.rows[0].read_only !== true) {
      result = outcome(false, ["TARGET_OR_READ_ONLY_MISMATCH"]);
    } else {
      const schema = await client.query(`SELECT to_regclass('public.staff_owner_bindings') IS NOT NULL
        AND to_regclass('public.staff_owner_setup_tokens') IS NOT NULL
        AND to_regclass('public.users') IS NOT NULL AS present`);
      if (schema.rows.length !== 1 || schema.rows[0].present !== true) {
        result = outcome(false, ["OWNER_SETUP_SCHEMA_MISSING"]);
      } else {
        const evidence = await client.query(`SELECT true AS matched
          FROM public.staff_owner_bindings b
          JOIN public.users u ON u.id = b.owner_user_id
          JOIN public.staff_owner_setup_tokens t ON t.target_user_id = u.id AND t.consumed_by_user_id = u.id
          WHERE b.singleton_id = 1 AND u.is_active IS TRUE AND u.role = 'admin'
            AND t.environment_fingerprint = $1 AND t.target_username = u.username
            AND t.binding_version = b.binding_version AND t.issued_by = b.verified_by
            AND t.issued_by ~ '^(operator|owner-proof|verified):[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$'
            AND t.revoked_at IS NULL AND t.consumed_at = b.verified_at
            AND t.consumed_at >= t.created_at AND t.consumed_at < t.expires_at
          LIMIT 2`, [expectedEnvironmentFingerprint]);
        result = evidence.rows.length === 1 && evidence.rows[0].matched === true
          ? outcome(true, []) : outcome(false, ["OWNER_SETUP_RECEIPT_UNVERIFIED"]);
      }
    }
  } catch {
    result = outcome(false, ["OWNER_SETUP_INSPECTION_FAILED"]);
  }
  if (started) {
    try { await client.query("ROLLBACK"); }
    catch { return outcome(false, ["TRANSACTION_CLEANUP_FAILED"]); }
  }
  return result;
}
