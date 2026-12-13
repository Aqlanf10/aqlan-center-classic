import "server-only";
import { NextResponse } from "next/server";
import { NO_STORE } from "./canonical-patient-http";
import { HrContractMutationError, HrWorkforceMutationError } from "./hr-contracts-attendance";
import { IdentityPreviewError } from "./hr-identity-preview";
import { HrPayrollError } from "./hr-payroll";
import { HrTemporalError } from "./hr-temporal";
import { HrHistoryError, HrHistoryWriteRefusal } from "./hr-temporal-request";
import { bodyErrorResponse, readJsonBody } from "./http-body";
import { JSON_BODY_LIMIT_BYTES } from "./security-limits";
import { staffAdmissionRefusal } from "./staff-capability-editor";
import type { VerifiedDurableSession } from "./staff-durable-session";
import { selectRequestStaffEnvelope } from "./staff-session-admission";

export class CanonicalHrRefusal extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 401 | 403 | 404 | 409 | 500 | 503,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CanonicalHrRefusal";
  }
}

const SESSION_ENDED = "انتهت الجلسة. سجّل الدخول من جديد.";

export function canonicalHrFailure(error: unknown, fallback: string, fallbackStatus = 500, fallbackCode?: string): NextResponse {
  if (error instanceof CanonicalHrRefusal) {
    return NextResponse.json(
      { code: error.code, message: error.message, ...(error.extra ?? {}) },
      { status: error.status, headers: NO_STORE },
    );
  }
  if (error instanceof HrHistoryWriteRefusal) {
    return NextResponse.json(
      { code: error.code, message: error.message, refusal: error.refusal },
      { status: error.status, headers: NO_STORE },
    );
  }
  if (error instanceof HrHistoryError) {
    return NextResponse.json({ code: error.code, message: error.message }, { status: error.status, headers: NO_STORE });
  }
  if (error instanceof HrTemporalError) {
    const status = error.code === "stale_revision" ? 409 : 400;
    return NextResponse.json({ code: error.code, message: error.message }, { status, headers: NO_STORE });
  }
  if (error instanceof HrPayrollError) {
    return NextResponse.json({ code: error.code, message: error.message }, { status: error.status, headers: NO_STORE });
  }
  if (error instanceof HrContractMutationError || error instanceof HrWorkforceMutationError || error instanceof IdentityPreviewError) {
    return NextResponse.json({ message: error.message }, { status: error.status, headers: NO_STORE });
  }
  const refusal = staffAdmissionRefusal(error);
  if (refusal) {
    return NextResponse.json({ code: refusal.code, message: refusal.message }, { status: refusal.status, headers: NO_STORE });
  }
  if (fallbackStatus === 400 && error instanceof Error && error.message) {
    return NextResponse.json(
      { ...(fallbackCode ? { code: fallbackCode } : {}), message: error.message },
      { status: 400, headers: NO_STORE },
    );
  }
  return NextResponse.json(
    { ...(fallbackCode ? { code: fallbackCode } : {}), message: fallback },
    { status: fallbackStatus, headers: NO_STORE },
  );
}

export async function canonicalHrRoute(
  request: Request | null,
  run: (handle: VerifiedDurableSession, body: Record<string, unknown>) => Promise<{ body: unknown; status?: number } | unknown>,
  fallback: string,
  defaultStatus = 200,
  options?: { maxBodyBytes?: number; fallbackStatus?: number; fallbackCode?: string; allowEmptyBody?: boolean },
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let body: Record<string, unknown> = {};
  if (request) {
    try {
      const raw = await readJsonBody(request, options?.maxBodyBytes ?? JSON_BODY_LIMIT_BYTES);
      if (raw === undefined && options?.allowEmptyBody) {
        body = {};
      } else if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
      } else {
        body = raw as Record<string, unknown>;
      }
    } catch (error) {
      return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
  }

  try {
    const out = await run(selected.handle, body);
    if (out && typeof out === "object" && "__canonicalHttpStatus" in out && "payload" in out) {
      const typed = out as { __canonicalHttpStatus: number; payload: unknown };
      return NextResponse.json(typed.payload, { status: typed.__canonicalHttpStatus, headers: NO_STORE });
    }
    return NextResponse.json(out, { status: defaultStatus, headers: NO_STORE });
  } catch (error) {
    return canonicalHrFailure(error, fallback, options?.fallbackStatus ?? 500, options?.fallbackCode);
  }
}
