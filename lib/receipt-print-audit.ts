import "server-only";
import { canAccessPatient } from "./patient-access";
import { mayPrintReceipt } from "./receipt-print-authority";
import { getPool, insertAuditRow, patientInDoctorScopeWith, printCountWith, type DbClient } from "./db";
import type { SessionPayload } from "./auth";
import type { VerifiedDurableSession } from "./staff-durable-session";
import { resolveLiveStaffAccess } from "./staff-access-server";
import { revalidateSessionInTransaction } from "./session";
import { staffOperationCapabilities, staffOperationIsProtectedOwner, staffOperationIdentity, staffOperationPatientScope, withStaffOperation } from "./staff-operation-runtime";
import { withTransaction } from "./transactions";

async function lockReceipt(client: DbClient, id: number) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('receipt-print:' || $1::text,0))", [id]);
  const result = await client.query<{ patient_id: number; created_by: string | null }>("SELECT patient_id, created_by FROM payments WHERE id=$1 FOR SHARE", [id]);
  return result.rows[0];
}
async function logReceipt(client: DbClient, id: number, actor: Pick<SessionPayload, "username" | "role">) {
  const previous = await printCountWith(client, "receipt", id);
  await client.query("INSERT INTO document_prints(doc_type,doc_id,printed_by) VALUES('receipt',$1,$2)", [String(id), actor.username]);
  await insertAuditRow(client, { action: previous ? "document.reprint" : "document.print", entity: "receipt", entityId: id,
    details: { الطبعة_رقم: previous + 1 }, actor: actor.username, actorRole: actor.role });
  return { previous, reprint: previous > 0 };
}

export function registerCanonicalReceiptPrint(session: VerifiedDurableSession, id: number) {
  const action = "finance.payments.view";
  return withStaffOperation(getPool(), session, action, async (client, handle) => {
    const payment = await lockReceipt(client, id);
    const scope = await staffOperationPatientScope(client, handle, action);
    if (!payment || !(scope.kind === "all" || (scope.kind === "own"
      && await patientInDoctorScopeWith(client, scope.clinicianPartyId, payment.patient_id)))) return null;
    const actor = await staffOperationIdentity(client, handle, action);
    const grants = await staffOperationCapabilities(client, handle, action, ["finance.receipts.print-own", "finance.receipts.print-all"]);
    if (!mayPrintReceipt(actor, payment.created_by, {
      protectedOwner: await staffOperationIsProtectedOwner(client, handle, action),
      own: grants.has("finance.receipts.print-own"), all: grants.has("finance.receipts.print-all"),
    })) return null;
    return logReceipt(client, id, actor);
  });
}

export function registerLegacyReceiptPrint(session: SessionPayload, id: number) {
  return withTransaction(getPool(), async client => {
    const current = await revalidateSessionInTransaction(session, client);
    if (!current) return null;
    const access = await resolveLiveStaffAccess(current, client);
    if (!access || !(access.effective["finance.receipts.print_own"] || access.effective["finance.receipts.print_all"])) return null;
    const payment = await lockReceipt(client, id);
    if (!payment || !mayPrintReceipt(current, payment.created_by, { protectedOwner: access.isOwner,
      own: access.effective["finance.receipts.print_own"], all: access.effective["finance.receipts.print_all"],
    })) return null;
    if (!await canAccessPatient(current, payment.patient_id, undefined, client)) return null;
    return logReceipt(client, id, current);
  });
}
