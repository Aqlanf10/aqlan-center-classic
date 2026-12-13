import type { DbClient } from "./db";
import { staffIdentitySchemaName } from "./staff-identity-substrate-schema.mjs";
import { readExplicitOwner } from "./verified-owner-binding";

export async function resolveProtectedOwnerUserIdOn(
  client: Pick<DbClient, "query">,
  schema = "public",
): Promise<number | null> {
  const s = staffIdentitySchemaName(schema);
  const regResult = await client.query<{
    has_control: boolean;
    has_bindings: boolean;
  }>(
    `SELECT to_regclass($1) IS NOT NULL AS has_control,
            to_regclass($2) IS NOT NULL AS has_bindings`,
    [`${s}.staff_authority_control`, `${s}.staff_owner_bindings`],
  );
  const reg = regResult?.rows?.[0];
  if (!reg) return null;

  if (reg.has_control) {
    const controlResult = await client.query<{ owner_user_id: number | null; state: string }>(
      `SELECT owner_user_id, state FROM ${s}.staff_authority_control WHERE singleton LIMIT 1`,
    );
    const row = controlResult?.rows?.[0];
    if (
      row?.state === "active" &&
      Number.isSafeInteger(row.owner_user_id) &&
      Number(row.owner_user_id) > 0
    ) {
      return Number(row.owner_user_id);
    }
  }
  if (s === "public" && reg.has_bindings) {
    const binding = await readExplicitOwner(client);
    if (binding && Number.isSafeInteger(binding.ownerUserId) && binding.ownerUserId > 0) {
      return binding.ownerUserId;
    }
  }
  return null;
}

/**
 * Real-time server check executed on login, session validation, and every protected
 * server operation (both Studio and Canonical) WITHOUT depending on Cron!
 *
 * - Never blocks the Verified Sovereign Owner.
 * - Immediately blocks any user with an open `user_access_suspensions` record.
 * - Immediately blocks any user linked (via `hr_staff.user_id` or open `hr_staff_account_links`)
 *   to an `hr_staff` profile whose open `hr_service_terminations.effective_at <= clock_timestamp()`.
 * - Allows access when `effective_at > clock_timestamp()` (future scheduled termination).
 */
export async function isUserBlockedByLifecycleOn(
  client: Pick<DbClient, "query">,
  userId: number,
  options?: { readonly schema?: string; readonly ownerUserId?: number | null },
): Promise<boolean> {
  if (!Number.isSafeInteger(userId) || userId <= 0) return false;
  const s = staffIdentitySchemaName(options?.schema ?? "public");
  const ownerUserId =
    options?.ownerUserId !== undefined
      ? options.ownerUserId
      : await resolveProtectedOwnerUserIdOn(client, s);
  if (ownerUserId !== null && userId === ownerUserId) {
    return false;
  }

  const regResult = await client.query<{
    has_suspensions: boolean;
    has_terminations: boolean;
    has_staff: boolean;
    has_account_links: boolean;
  }>(
    `SELECT to_regclass($1) IS NOT NULL AS has_suspensions,
            to_regclass($2) IS NOT NULL AS has_terminations,
            to_regclass($3) IS NOT NULL AS has_staff,
            to_regclass($4) IS NOT NULL AS has_account_links`,
    [
      `${s}.user_access_suspensions`,
      `${s}.hr_service_terminations`,
      `${s}.hr_staff`,
      `${s}.hr_staff_account_links`,
    ],
  );
  const reg = regResult?.rows?.[0];
  if (!reg) return false;

  if (reg.has_suspensions) {
    const suspResult = await client.query<{ blocked: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM ${s}.user_access_suspensions
          WHERE user_id = $1 AND lifted_at IS NULL
       ) AS blocked`,
      [userId],
    );
    if (suspResult?.rows?.[0]?.blocked) return true;
  }

  if (reg.has_terminations && reg.has_staff) {
    const linkPredicate = reg.has_account_links
      ? `(EXISTS (SELECT 1 FROM ${s}.hr_staff hs WHERE hs.id = t.staff_id AND hs.user_id = $1)
          OR EXISTS (SELECT 1 FROM ${s}.hr_staff_account_links al WHERE al.staff_id = t.staff_id AND al.user_id = $1 AND al.closed_at IS NULL))`
      : `EXISTS (SELECT 1 FROM ${s}.hr_staff hs WHERE hs.id = t.staff_id AND hs.user_id = $1)`;
    const termResult = await client.query<{ terminated: boolean }>(
      `SELECT EXISTS (
         SELECT 1
           FROM ${s}.hr_service_terminations t
          WHERE t.reactivated_at IS NULL
            AND t.effective_at <= clock_timestamp()
            AND ${linkPredicate}
       ) AS terminated`,
      [userId],
    );
    if (termResult?.rows?.[0]?.terminated) return true;
  }

  return false;
}
