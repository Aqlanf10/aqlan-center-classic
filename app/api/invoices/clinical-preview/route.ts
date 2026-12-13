import { CanonicalInvoiceCreateRefusal, readCanonicalInvoicePreview } from "@/lib/canonical-invoice-create";
import { NO_STORE, canonicalPatientReadFailure } from "@/lib/canonical-patient-http";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { invoicePricingSettings } from "@/lib/invoice-price-settings-db";
import { NextResponse } from "next/server";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { getPool, listParties, listServices } from "@/lib/db";
import { invoicePlanChoices, previewInvoiceLinkage } from "@/lib/invoice-linkage-db";
import { INVOICE_LINKAGE_MESSAGE } from "@/lib/invoice-clinical-linkage";
import { parseInvoiceCommand } from "@/lib/invoice-template";
import { checkInvoiceAuthority } from "@/lib/invoice-pricing";
import { foreignRatesFromSettings } from "@/lib/service-pricing";
import { canHandleMoney } from "@/lib/roles";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

/** Read-only linkage preview uses the exact save parser and price-authority engine. */
export async function POST(request: Request) {
  // M2 slice 93b (G4-1): read:invoices.preview (finance.invoices.create) inside the patient scope.
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    try { return NextResponse.json(await readCanonicalInvoicePreview(selected.handle, await readJsonBody(request, JSON_BODY_LIMIT_BYTES)), { headers: NO_STORE }); }
    catch (error) {
      const bounded = bodyErrorResponse(error); if (bounded) return bounded;
      if (error instanceof CanonicalInvoiceCreateRefusal) return NextResponse.json({ code: error.code, message: error.message }, { status: error.status, headers: NO_STORE });
      return canonicalPatientReadFailure(error, "تعذّرت معاينة الربط السريري.");
    }
  }
  const session = await requireSession();
  if (!session) return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  if (!canHandleMoney(session.role)) return NextResponse.json({ message: "الصندوق والفواتير للإدارة والاستقبال." }, { status: 403 });
  let body: Record<string, unknown>;
  try { body = (await readJsonBody(request, JSON_BODY_LIMIT_BYTES) ?? {}) as Record<string, unknown>; }
  catch (error) { return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400 }); }
  try {
    const services = new Map((await listServices(true)).map((service) => [service.id, service]));
    const doctors = new Set((await listParties("doctor")).map((party) => party.id));
    const settings = await invoicePricingSettings();
    const parsed = parseInvoiceCommand(body, services, doctors, settings, false);
    if (!parsed.ok) return NextResponse.json({ message: parsed.message, ...(parsed.code ? { code: parsed.code } : {}) }, { status: parsed.status ?? 400 });
    const authority = checkInvoiceAuthority({ requireInvoiceManualReason:true,
      lines: parsed.authorityLines, currency: parsed.baseCurrency, rates: foreignRatesFromSettings(settings), role: session.role,
      maxDiscountPercent: Number(settings["billing.max_discount_percent"]),
      totalMinor: parsed.items.reduce((sum, item) => sum + item.quantity * item.unitPriceMinor, 0),
      discountMinor: parsed.discountMinor, discountReason: typeof body.discountReason === "string" ? body.discountReason : null,
    });
    if (!authority.ok) return NextResponse.json({ message: authority.message }, { status: 400 });
    const lines = await previewInvoiceLinkage({ patientId: parsed.patientId, baseCurrency: parsed.baseCurrency, existingPlanId: parsed.existingPlanId, items: parsed.items });
    const planChoices = await invoicePlanChoices(getPool(), parsed.patientId, parsed.baseCurrency);
    return NextResponse.json({ template: parsed.template, existingPlanId: parsed.existingPlanId, planChoices, lines: lines.map((line) => ({ ...line,
      refusalMessage: line.refusal ? INVOICE_LINKAGE_MESSAGE[line.refusal] : null,
    })) }, { headers: { "Cache-Control": "no-store" } });
  } catch { return NextResponse.json({ message: "تعذّرت معاينة الربط السريري." }, { status: 500 }); }
}
