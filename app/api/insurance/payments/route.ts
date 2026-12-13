import { canonicalInsurancePaymentsGet, canonicalInsurancePaymentsPost } from "@/lib/canonical-insurance";
import { NextResponse } from "next/server";
import { requireSession } from "@/lib/session";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { isCurrency, type Currency } from "@/lib/money";
import {
  InsuranceError,
  listInsurancePayments,
  recordInsurancePayment,
} from "@/lib/insurance-db";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const canonical = await canonicalInsurancePaymentsGet(request);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }
  if (session.role !== "admin" && session.role !== "accountant") {
    return NextResponse.json({ message: "سجل تحصيلات شركات التأمين للإدارة والمحاسبة فقط." }, { status: 403 });
  }
  const url = new URL(request.url);
  const companyId = url.searchParams.get("companyId") ? Number(url.searchParams.get("companyId")) : undefined;
  const approvalId = url.searchParams.get("approvalId") ? Number(url.searchParams.get("approvalId")) : undefined;
  const invoiceId = url.searchParams.get("invoiceId") ? Number(url.searchParams.get("invoiceId")) : undefined;
  const currencyRaw = url.searchParams.get("currency");

  try {
    const payments = await listInsurancePayments({
      companyId: companyId && Number.isSafeInteger(companyId) && companyId > 0 ? companyId : undefined,
      approvalId: approvalId && Number.isSafeInteger(approvalId) && approvalId > 0 ? approvalId : undefined,
      invoiceId: invoiceId && Number.isSafeInteger(invoiceId) && invoiceId > 0 ? invoiceId : undefined,
      currency: isCurrency(currencyRaw) ? (currencyRaw as Currency) : undefined,
    });
    return NextResponse.json(
      { payments },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل تحصيلات شركات التأمين." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const canonical = await canonicalInsurancePaymentsPost(request);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }
  if (session.role !== "admin") {
    return NextResponse.json({ message: "تحصيل ومطابقة دفعات شركات التأمين للإدارة فقط." }, { status: 403 });
  }
  try {
    const body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ message: "بيانات دفعة التأمين غير صالحة." }, { status: 400 });
    }
    const raw = body as Record<string, unknown>;
    if (!isCurrency(raw.currency)) {
      return NextResponse.json({ message: "عملة الدفعة غير صالحة." }, { status: 400 });
    }
    const kind = raw.kind === "refund" ? "refund" : "payment";
    const method = raw.method === "cash" ? "cash" : "transfer";
    const headerKey = request.headers.get("idempotency-key")?.trim() || null;
    const bodyKey = typeof raw.idempotencyKey === "string" && raw.idempotencyKey.trim() ? raw.idempotencyKey.trim() : null;

    const result = await recordInsurancePayment({
      approvalId: Number(raw.approvalId),
      kind,
      reversalOfId: raw.reversalOfId !== undefined && raw.reversalOfId !== null && raw.reversalOfId !== "" ? Number(raw.reversalOfId) : null,
      amountMinor: Number(raw.amountMinor),
      currency: raw.currency,
      method,
      paymentDate: typeof raw.paymentDate === "string" ? raw.paymentDate : "",
      referenceNumber: typeof raw.referenceNumber === "string" ? raw.referenceNumber : null,
      note: typeof raw.note === "string" ? raw.note : null,
      idempotencyKey: headerKey ?? bodyKey,
      recordedBy: session.username,
      actorRole: session.role,
    });
    return NextResponse.json(
      {
        payment: result.payment,
        approval: result.approval,
        replayed: result.replayed,
      },
      { status: result.replayed ? 200 : 201 },
    );
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) return bounded;
    if (error instanceof InsuranceError) {
      return NextResponse.json(
        { message: error.message, code: error.code },
        { status: error.code === "conflict" ? 409 : error.code === "missing" ? 404 : 400 },
      );
    }
    return NextResponse.json({ message: "تعذّر تسجيل دفعة شركة التأمين." }, { status: 500 });
  }
}
