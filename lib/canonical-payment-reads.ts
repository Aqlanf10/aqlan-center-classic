import "server-only";
import { mayPrintReceipt } from "./receipt-print-authority";
import { CLINIC_TIME_ZONE, getPaymentWith, getSettingsWith, listPaymentsByDateWith, patientIdsInDoctorScopeWith, patientInDoctorScopeWith, printCountWith } from "./db";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import { readReceiptProvenanceInSnapshot } from "./receipt-provenance-db";
import { clinicDateString } from "./schedule";
import type { VerifiedDurableSession } from "./staff-durable-session";

/**
 * The day's receipts on the canonical runtime (M2 slice 90a; owner decision G4-4:
 * payments need `finance.payments.view`). One read-only snapshot; the rows only inside the
 * actor's patient scope (`own`: the validated clinician's patients by the list predicate),
 * the same rule as the debtors list (slice 88) and the invoices (G4-8). The body is the
 * legacy one: `{ date, payments }`, the date defaulting to the clinic's today.
 */
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export async function readCanonicalDayPayments(session: VerifiedDurableSession, requestedDate: string | null) {
  const date = requestedDate && DATE.test(requestedDate) ? requestedDate : clinicDateString(new Date(), CLINIC_TIME_ZONE);
  return runCanonicalReadSnapshot(session, "read:payments.day", async (query, scope) => {
    if ((scope.role === "reception" && !scope.isProtectedOwner()) || scope.patientScope.kind === "all" && !scope.granted("finance.shifts.view") && !scope.granted("finance.revenue.view")) {
      throw new Error("STAFF_OPERATION_CAPABILITY_DENIED");
    }
    let ids: number[] | null = null;
    if (scope.patientScope.kind === "own") ids = await patientIdsInDoctorScopeWith(query, scope.patientScope.clinicianPartyId);
    else if (scope.patientScope.kind !== "all") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
    return { date, payments: await listPaymentsByDateWith(query, date, ids) };
  }, { errorPrefix: "STAFF_READ", maxBytes: 4 * 1024 * 1024 });
}

export async function readCanonicalReceiptPrint(session: VerifiedDurableSession, id: number) {
  return runCanonicalReadSnapshot(session, "read:payments.receipt", async (query, scope) => {
    const payment = await getPaymentWith(query, id);
    if (!payment || !mayPrintReceipt(scope, payment.createdBy, {
      protectedOwner: scope.isProtectedOwner(), own: scope.granted("finance.receipts.print-own"), all: scope.granted("finance.receipts.print-all"),
    })) return null;
    if (scope.patientScope.kind !== "all" && !(scope.patientScope.kind === "own"
      && await patientInDoctorScopeWith(query, scope.patientScope.clinicianPartyId, payment.patientId))) return null;
    const provenance = (await readReceiptProvenanceInSnapshot(query, [payment.id]))[payment.id];
    const printed = await printCountWith(query, "receipt", payment.id);
    const settings = await getSettingsWith(query);
    return { payment, provenance, printed, settings };
  }, { errorPrefix: "STAFF_READ", maxBytes: 512 * 1024 });
}
