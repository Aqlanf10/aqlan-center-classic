import { CanonicalShiftRefusal, commandCanonicalShiftClose, commandCanonicalShiftOpen, readCanonicalShifts } from "@/lib/canonical-shifts";
import { canonicalErrorResponse, NO_STORE } from "@/lib/canonical-route";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NextResponse } from "next/server";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { asPaymentLikes, CLINIC_TIME_ZONE, closeShift, findUserByUsername, getOpenShift, listShiftExpenses, listShiftPayments, listShifts, openShiftWith, auditShiftOpeningWith, getPool, recordAudit, shiftDrawerBreakdown } from "@/lib/db";
import { expenseTotals } from "@/lib/expenses";
import { CURRENCIES, formatMoney, parseAmount, shiftTotals, type Currency } from "@/lib/money";
import { withTransaction } from "@/lib/transactions";
import { requireSession, revalidateSessionInTransaction } from "@/lib/session";
import { readReceiptProvenance } from "@/lib/receipt-provenance-db";
import { hasLiveCapability, resolveLiveStaffAccess } from "@/lib/staff-access-server";

export const dynamic = "force-dynamic";

const denied = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

/** A canonical failure never falls through to a legacy role/session. The domain
 * command owns admission, its transaction, the actual shift write and its audit. */
async function canonicalShiftWrite(request: Request, action: "open" | "close") {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "legacy" || selected.kind === "none") return null;
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) {
    const response = bodyErrorResponse(error) ?? NextResponse.json({ code: "invalid_shift", message: "طلب غير صالح." }, { status: 400 });
    response.headers.set("Cache-Control", NO_STORE["Cache-Control"]);
    return response;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ code: "invalid_shift", message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  try {
    const result = action === "open"
      ? await commandCanonicalShiftOpen(selected.handle, body as Record<string, unknown>)
      : await commandCanonicalShiftClose(selected.handle, body as Record<string, unknown>);
    return NextResponse.json(result, { status: action === "open" ? 201 : 200, headers: NO_STORE });
  } catch (error) {
    if (error instanceof CanonicalShiftRefusal) return NextResponse.json({ code: error.code, message: error.message,
      ...(error.difference ? { difference: error.difference, expected: error.expected } : {}) }, { status: error.status, headers: NO_STORE });
    return canonicalErrorResponse(error);
  }
}

/** يقرأ ثلاثة مبالغ — واحدًا لكل عملة — ويرفض ما لا يُقرأ رقمًا. */
function readAmounts(source: Record<string, unknown>, key: string): Record<Currency, number> | null {
  const raw = (source[key] ?? {}) as Record<string, unknown>;
  const result: Record<Currency, number> = { YER: 0, SAR: 0, USD: 0 };
  for (const currency of ["YER", "SAR", "USD"] as Currency[]) {
    const value = raw[currency];
    if (value === undefined || value === null || String(value).trim() === "") continue;
    const minor = parseAmount(String(value), currency);
    if (minor === null) return null;
    result[currency] = minor;
  }
  return result;
}

export async function GET() {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    try { return NextResponse.json(await readCanonicalShifts(selected.handle), { headers: NO_STORE }); }
    catch (error) { return canonicalErrorResponse(error); }
  }
  const session = await requireSession();
  if (!session) return denied();
  const liveAccess = await resolveLiveStaffAccess(session);
  const canReadShifts = Boolean(
    liveAccess &&
    (liveAccess.effective["finance.shifts.operate"] || liveAccess.effective["finance.clinic_totals.view"]),
  );
  if (!canReadShifts) {
    if (session.role === "doctor") {
      const user = await findUserByUsername(session.username).catch(() => null);
      if (!user?.permissions?.canViewCashDrawer) {
        return NextResponse.json(
          { message: "الصندوق والورديات مخفية بحسب صلاحيات الطبيب." },
          { status: 403 },
        );
      }
    } else {
      return NextResponse.json({ message: "لا تملك صلاحية عرض وردية الصندوق." }, { status: 403 });
    }
  }
  try {
    const open = await getOpenShift();
    if (session.role === "reception") {
      return NextResponse.json(
        { open: open ? { id: open.id } : null },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    const [payments, expenses, drawer] = open
      ? await Promise.all([listShiftPayments(open.id), listShiftExpenses(open.id), shiftDrawerBreakdown(open)])
      : [[], [], null];
    const receiptProvenance = await readReceiptProvenance(payments.map((payment) => payment.id));
    return NextResponse.json({
      clinicTimeZone: CLINIC_TIME_ZONE,
      open,
      /* (P1-3) الدرج بالقاعدة الواحدة (lib/shift-close.ts): النقد وحده — التحويل
         يُعرض منفصلًا ولا يدخل «المتوقَّع في الدرج». */
      drawer,
      totals: shiftTotals(asPaymentLikes(payments)),
      // المصروف يُطرح من المتوقَّع في الصندوق. إهماله أشيع خطأ في إغلاق الصناديق:
      // كل إغلاق يبدو ناقصًا بمقدار ما صُرف، فيُتجاهل الفرق ويصير الجرد بلا فائدة.
      expenseTotals: expenseTotals(expenses),
      payments,
      receiptProvenance,
      expenses,
      recent: await listShifts(15),
    });
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل الوردية." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const canonical = await canonicalShiftWrite(request, "open");
  if (canonical) return canonical;
  const session = await requireSession();
  if (!session) return denied();
  if (!(await hasLiveCapability(session, "finance.shifts.operate"))) {
    return NextResponse.json({ message: "لا تملك صلاحية فتح وردية الصندوق." }, { status: 403 });
  }

  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  const source = (body ?? {}) as Record<string, unknown>;
  const opening = readAmounts(source, "opening");
  if (!opening) return NextResponse.json({ message: "مبلغ افتتاحي غير صحيح." }, { status: 400 });

  try {
    const shift = await withTransaction(getPool(), async client => {
      const current = await revalidateSessionInTransaction(session, client);
      if (!current) throw new Error("shift_session_changed");
      const opened = await openShiftWith(client, { openedBy: current.username, opening });
      if (opened) await auditShiftOpeningWith(client, opened, current.role);
      return opened;
    });
    if (!shift) {
      return NextResponse.json(
        { message: "هناك وردية مفتوحة بالفعل. أغلقها أولًا." },
        { status: 409 },
      );
    }
    return NextResponse.json(session.role === "reception" ? { id: shift.id } : shift, { status: 201, headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return NextResponse.json({ message: "تعذّر فتح الوردية." }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  const canonical = await canonicalShiftWrite(request, "close");
  if (canonical) return canonical;
  const session = await requireSession();
  if (!session) return denied();
  if (!(await hasLiveCapability(session, "finance.shifts.operate"))) {
    return NextResponse.json({ message: "لا تملك صلاحية إقفال وردية الصندوق." }, { status: 403 });
  }

  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  const source = (body ?? {}) as Record<string, unknown>;
  const id = Number(source.id);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ message: "رقم الوردية غير صالح." }, { status: 400 });
  }
  const counted = readAmounts(source, "counted");
  if (!counted) return NextResponse.json({ message: "مبلغ الجرد غير صحيح." }, { status: 400 });

  const note = typeof source.note === "string" && source.note.trim()
    ? source.note.trim().slice(0, 300) : null;
  const differenceReason = typeof source.differenceReason === "string" && source.differenceReason.trim()
    ? source.differenceReason.trim().slice(0, 300) : null;

  try {
    const result = await closeShift({ id, closedBy: session.username, counted, note, differenceReason });
    if (result.reason === "not_open") {
      return NextResponse.json({ message: "الوردية مغلقة بالفعل أو غير موجودة." }, { status: 409 });
    }
    if (result.reason === "difference_reason_required" && result.difference) {
      if (session.role === "reception") {
        return NextResponse.json(
          {
            message: "الجرد لا يطابق المتوقَّع. راجع العدّ، وإن صحّ فاكتب سبب الفرق لإقفال الوردية.",
            code: "difference_reason_required",
          },
          { status: 409, headers: { "Cache-Control": "private, no-store" } },
        );
      }
      /* (P1-3) الجرد أعمى: الفرق يُكشف بعد إدخال المعدود لا قبله، ولا يُقفَل بلا سبب. */
      if (session.role === "reception") return NextResponse.json(
        { code: "difference_reason_required", message: "راجع العدّ واكتب سبب الفرق لإقفال الوردية." },
        { status: 409, headers: NO_STORE },
      );
      const parts = CURRENCIES
        .filter((currency) => result.difference![currency] !== 0)
        .map((currency) => {
          const value = result.difference![currency];
          return `${value < 0 ? "عجز" : "زيادة"} ${formatMoney(Math.abs(value), currency)}`;
        });
      return NextResponse.json(
        {
          message: `الجرد لا يطابق المتوقَّع (${parts.join("، ")}). راجع العدّ، وإن صحّ فاكتب سبب الفرق لإقفال الوردية.`,
          code: "difference_reason_required",
          difference: result.difference,
          expected: result.breakdown?.expected ?? null,
        },
        { status: 409 },
      );
    }
    await recordAudit({
      action: "shift.close", entity: "shift", entityId: id,
      details: {
        المعدود: counted,
        المتوقع: result.breakdown?.expected,
        الفرق: result.difference,
        سبب_الفرق: result.shift?.differenceReason ?? null,
        ملاحظة: note,
      },
      actor: session.username, actorRole: session.role,
    });
    return NextResponse.json(
      session.role === "reception" ? { id } : result.shift,
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch {
    return NextResponse.json({ message: "تعذّر إغلاق الوردية." }, { status: 500 });
  }
}

