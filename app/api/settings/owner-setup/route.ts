import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { ensureSchema, getPool } from "@/lib/db";
import { bodyErrorResponse, hasJsonContentType, readJsonBody } from "@/lib/http-body";
import { completeOwnerAccountSetupOn, readOwnerSetupStatusOn } from "@/lib/owner-setup";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { consumeSecurityLimit } from "@/lib/security-rate-limit";
import { requireSession } from "@/lib/session";
import { SESSION_COOKIE, staffSessionCookieSecure } from "@/lib/sessionCookie";
import { admitCanonicalStaffSession, selectRequestStaffEnvelope } from "@/lib/staff-session-admission";

export const dynamic = "force-dynamic";

function unauthorized() {
  return NextResponse.json({ message: "سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
}

export async function GET() {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return unauthorized();
  if (selected.kind === "canonical") {
    const view = await admitCanonicalStaffSession(selected.handle).catch(() => null);
    if (!view) return unauthorized();
    if (!view.isOwner && view.roleLabel !== "admin") {
      return NextResponse.json(
        { message: "إعداد حساب المالك متاح لحساب الإدارة المعتمد فقط." },
        { status: 403, headers: NO_STORE },
      );
    }
    const status = await readOwnerSetupStatusOn(getPool(), {
      userId: view.userId,
      username: view.username,
      role: view.roleLabel,
    });
    return NextResponse.json(status, { headers: NO_STORE });
  }

  const session = await requireSession();
  if (!session) return unauthorized();
  if (session.role !== "admin") {
    return NextResponse.json(
      { message: "إعداد حساب المالك متاح لحساب الإدارة المعتمد فقط." },
      { status: 403, headers: NO_STORE },
    );
  }

  await ensureSchema();
  const status = await readOwnerSetupStatusOn(getPool(), session);
  return NextResponse.json(status, { headers: NO_STORE });
}

export async function POST(request: Request) {
  const limit = await consumeSecurityLimit({
    scope: "owner-setup",
    identifier: "owner-setup",
    maximum: 10,
    windowMinutes: 15,
    headers: request.headers,
  });
  if (!limit.allowed) {
    return NextResponse.json(
      { message: "محاولات كثيرة على إعداد حساب المالك. أعد المحاولة لاحقًا." },
      {
        status: 429,
        headers: {
          ...NO_STORE,
          "Retry-After": String(Math.max(1, limit.retryAfterSeconds)),
        },
      },
    );
  }

  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return unauthorized();
  if (selected.kind === "canonical") {
    return NextResponse.json(
      { code: "canonical_mode_managed_externally", message: "الهوية الموحّدة مختومة؛ لا يمكن تعديل ربط المالك من هذه الشاشة." },
      { status: 409, headers: NO_STORE },
    );
  }

  const session = await requireSession();
  if (!session) return unauthorized();
  if (session.role !== "admin") {
    return NextResponse.json(
      { code: "forbidden", message: "إعداد حساب المالك متاح لحساب الإدارة المعتمد فقط." },
      { status: 403, headers: NO_STORE },
    );
  }

  if (!hasJsonContentType(request)) {
    return NextResponse.json({ message: "الطلب يجب أن يكون JSON." }, { status: 415, headers: NO_STORE });
  }

  let body: unknown;
  try {
    body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const source = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const rawToken = typeof source.token === "string" ? source.token : "";

  await ensureSchema();
  const outcome = await completeOwnerAccountSetupOn(getPool(), { session, rawToken });
  if (!outcome.ok) {
    return NextResponse.json(
      { code: outcome.code, message: outcome.message },
      { status: outcome.status, headers: NO_STORE },
    );
  }

  const response = NextResponse.json(
    {
      ok: true,
      requiresFreshLogin: true,
      ownerUserId: outcome.ownerUserId,
      ownerUsername: outcome.ownerUsername,
      bindingVersion: outcome.bindingVersion,
      environmentLabel: outcome.environmentLabel,
      message:
        "تم ربط حسابك الحالي بصفته «المالك» بنجاح دون إنشاء حساب مكرر أو تغيير كلمة المرور. سجّل الدخول من جديد لتفعيل صفة «المالك».",
    },
    { status: 200, headers: NO_STORE },
  );
  response.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    secure: staffSessionCookieSecure(request.headers.get("host")),
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return response;
}
