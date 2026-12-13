/** Read-only owner attestation. The historical users.is_owner flag has no provenance.
 * Never create, repair or replace a binding from a session, role or account ordering. */

interface OwnerReader {
  query<T extends Record<string, unknown>>(sql: string): Promise<{ rows: T[] }>;
}

export async function readExplicitOwner(client: OwnerReader): Promise<{ ownerUserId: number; bindingVersion: string } | null> {
  const raw = process.env.CLINIC_OWNER_USER_ID?.trim();
  if (raw) {
    if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) return null;
    return { ownerUserId: Number(raw), bindingVersion: "env:owner-v1" };
  }
  const { rows } = await client.query<{ owner_user_id: number; binding_version: string; verified_by: string | null }>(
    `SELECT owner_user_id, binding_version, verified_by FROM staff_owner_bindings WHERE singleton_id = 1`,
  );
  const row = rows[0];
  if (rows.length !== 1 || !row || !Number.isSafeInteger(row.owner_user_id) || row.owner_user_id <= 0 ||
      typeof row.binding_version !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(row.binding_version)) return null;
  const verifier = row.verified_by ?? "";
  // Positive provenance only. Old heuristic, unknown, or empty markers require operator review.
  if (!/^(?:operator|owner-proof|verified):[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(verifier)) return null;
  return { ownerUserId: row.owner_user_id, bindingVersion: row.binding_version };
}
