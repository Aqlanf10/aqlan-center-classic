import "server-only";
import { NextResponse } from "next/server";
import { CommissionLabLineageError, COMMISSION_LAB_LINEAGE_REVIEW } from "./commission-lab-lineage";
import { ExpenseCategoryConflictError, ManualEntryInvalidError, OpeningBalanceChanged, OpeningBalanceExists, OpeningCorrectionRefused } from "./db";
import { bodyErrorResponse, readJsonBody } from "./http-body";
import { JOURNAL_REVIEW_RESPONSE, JournalReadIntegrityError } from "./journal-read-integrity";
import { ManualCashEntryConflictError } from "./manual-cash-entry";
import { FinancialCurrencyIntegrityError } from "./money";
import { NO_STORE } from "./canonical-patient-http";
import { JSON_BODY_LIMIT_BYTES } from "./security-limits";
import { staffAdmissionRefusal } from "./staff-capability-editor";
import type { VerifiedDurableSession } from "./staff-durable-session";
import { selectRequestStaffEnvelope } from "./staff-session-admission";

export class CanonicalFinanceRefusal extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 403 | 404 | 409 | 410 | 503,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CanonicalFinanceRefusal";
  }
}

const SESSION_ENDED = "انتهت الجلسة. سجّل الدخول من جديد.";

export function canonicalFinanceFailure(error: unknown, fallback: string, currencyIntegrityMessage?: string): NextResponse {
  if (error instanceof CanonicalFinanceRefusal) {
    return NextResponse.json(
      { code: error.code, message: error.message, ...(error.extra ?? {}) },
      { status: error.status, headers: NO_STORE },
    );
  }
  if (error instanceof ExpenseCategoryConflictError) {
    return NextResponse.json({ code: "expense_category_conflict", message: error.message }, { status: 409, headers: NO_STORE });
  }
  if (error instanceof OpeningBalanceExists) {
    return NextResponse.json({ code: "opening_balance_exists", message: error.message }, { status: 403, headers: NO_STORE });
  }
  if (error instanceof OpeningBalanceChanged) {
    return NextResponse.json({ code: "opening_balance_changed", message: error.message }, { status: 409, headers: NO_STORE });
  }
  if (error instanceof OpeningCorrectionRefused) {
    return NextResponse.json({ code: error.code, message: error.message }, { status: 409, headers: NO_STORE });
  }
  if (error instanceof ManualCashEntryConflictError) {
    return NextResponse.json({ code: error.code, message: error.message }, { status: 409, headers: NO_STORE });
  }
  if (error instanceof ManualEntryInvalidError) {
    return NextResponse.json({ code: "manual_entry_invalid", message: error.message }, { status: 400, headers: NO_STORE });
  }
  if (error instanceof JournalReadIntegrityError) {
    return NextResponse.json(JOURNAL_REVIEW_RESPONSE, { status: 409, headers: NO_STORE });
  }
  if (error instanceof FinancialCurrencyIntegrityError) {
    return NextResponse.json(
      {
        code: "financial_currency_integrity",
        message: currencyIntegrityMessage ?? "في المستندات دفعةٌ لا تُحلّ عملة تسويتها — راجع سجل المدفوعات قبل قراءة الدفاتر.",
      },
      { status: 409, headers: NO_STORE },
    );
  }
  if (error instanceof CommissionLabLineageError) {
    return NextResponse.json(COMMISSION_LAB_LINEAGE_REVIEW, { status: error.status, headers: NO_STORE });
  }
  const refusal = staffAdmissionRefusal(error);
  if (refusal) {
    const message = /RECORD_SCOPE_DENIED$/.test(refusal.code) ? "لا تملك صلاحية عرض سجلات المرضى المطلوبة." : refusal.message;
    return NextResponse.json({ code: refusal.code, message }, { status: refusal.status, headers: NO_STORE });
  }
  return NextResponse.json({ message: fallback }, { status: 500, headers: NO_STORE });
}

/**
 * Shared canonical HTTP branch for Group 4 finance routes (M2 slices 97 & 98):
 * - Selects the request envelope once; a canonical cookie never falls back to legacy;
 * - Returns `null` for legacy/absent envelopes so existing handlers run unchanged;
 * - Enforces `private, no-store` and bounded Arabic error responses.
 */
export async function canonicalFinanceRoute(
  request: Request | null,
  run: (handle: VerifiedDurableSession, body: Record<string, unknown>) => Promise<unknown>,
  fallback: string,
  status = 200,
  currencyIntegrityMessage?: string,
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let body: Record<string, unknown> = {};
  if (request) {
    try {
      const raw = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
      }
      body = raw as Record<string, unknown>;
    } catch (error) {
      return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
  }

  try {
    return NextResponse.json(await run(selected.handle, body), { status, headers: NO_STORE });
  } catch (error) {
    return canonicalFinanceFailure(error, fallback, currencyIntegrityMessage);
  }
}

/**
 * Raw canonical HTTP branch for routes with non-JSON bodies (FormData uploads,
 * optional DELETE bodies, or binary attachment downloads).
 */
export async function canonicalFinanceRawRoute(
  run: (handle: VerifiedDurableSession) => Promise<NextResponse>,
  fallback: string,
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  try {
    return await run(selected.handle);
  } catch (error) {
    return canonicalFinanceFailure(error, fallback);
  }
}
