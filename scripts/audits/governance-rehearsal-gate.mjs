/**
 * Operator preflight for a trusted, already-open PostgreSQL client.
 * This is evidence, not an activation command. No app routes or writers use it.
 * Returns reason codes only; never returns DB names, IDs or user data.
 */
export async function inspectRehearsalIdentity(client, expectedDatabase) {
  const result = (prerequisitesPass, reasons) => ({ prerequisitesPass, cutoverAuthorized: false, reasons });
  if (typeof expectedDatabase !== "string" || !expectedDatabase.trim()) {
    return result(false, ["ISOLATED_TARGET_REQUIRED"]);
  }
  let started = false;
  const inspect = async () => {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    started = true;
    const target = await client.query("SELECT current_database() AS database, current_setting('transaction_read_only') = 'on' AS read_only");
    if (target.rows.length !== 1 || target.rows[0].database !== expectedDatabase || target.rows[0].read_only !== true) {
      return result(false, ["TARGET_OR_READ_ONLY_MISMATCH"]);
    }
    const tables = await client.query(`SELECT
      to_regclass('public.staff_authority_control') IS NOT NULL AS control,
      to_regclass('public.staff_identity_state') IS NOT NULL AS registry,
      to_regclass('public.staff_identity_current') IS NOT NULL AS bindings,
      to_regclass('public.users') IS NOT NULL AS accounts`);
    if (tables.rows.length !== 1) return result(false, ["SCHEMA_UNVERIFIED"]);
    const { control, registry, bindings, accounts } = tables.rows[0];
    const missing = [];
    if (control !== true) missing.push("CONTROL_MISSING");
    if (registry !== true) missing.push("REGISTRY_MISSING");
    if (missing.length) return result(false, missing);
    if (bindings !== true || accounts !== true) return result(false, ["OWNER_BINDING_SCHEMA_MISSING"]);
    const state = await client.query(`SELECT c.state = 'active' AS active,
      h.status = 'ready' AS ready,
      h.realm_id IS NOT NULL AND c.realm_id IS NOT NULL AND h.realm_id::text = c.realm_id
      AND h.ready_control_epoch IS NOT NULL AND c.binding_epoch IS NOT NULL
      AND h.ready_control_epoch = c.binding_epoch AS aligned,
      EXISTS (
        SELECT 1
        FROM public.staff_identity_current b
        JOIN public.users u ON u.id = b.user_id
        WHERE b.user_id = c.owner_user_id
          AND b.subject_id = h.ready_owner_subject_id
          AND u.is_active IS TRUE AND u.role = 'admin' AND u.authorization_mode = 'canonical'
      ) AS owner_binding_matches
      FROM public.staff_authority_control c CROSS JOIN public.staff_identity_state h
      WHERE c.singleton AND h.singleton`);
    if (state.rows.length !== 1) return result(false, ["CONTROL_OR_REGISTRY_STATE_MISSING"]);
    const { active, ready, aligned, owner_binding_matches } = state.rows[0];
    const reasons = [];
    if (active !== true) reasons.push("CONTROL_NOT_ACTIVE");
    if (ready !== true) reasons.push("REGISTRY_NOT_READY");
    if (aligned !== true) reasons.push("PROVENANCE_UNALIGNED");
    if (active === true && ready === true && owner_binding_matches !== true) {
      reasons.push("OWNER_BINDING_UNVERIFIED");
    }
    return result(reasons.length === 0, reasons);
  };
  let outcome;
  try { outcome = await inspect(); }
  catch { outcome = result(false, ["INSPECTION_FAILED"]); }
  // Do not return a passing result from a connection whose cleanup failed.
  if (started) {
    try { await client.query("ROLLBACK"); }
    catch { return result(false, ["TRANSACTION_CLEANUP_FAILED"]); }
  }
  return outcome;
}
