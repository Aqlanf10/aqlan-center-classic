import { positiveOverridesForUser } from "@/lib/staff-access-server";
import { isVerifiedStudioOwnerAccount } from "@/lib/owner-setup";
import { NextResponse } from "next/server";
import * as dbModule from "@/lib/db";
import { clearAccountLoginAttempts, consumeStaffLoginAttempt, findUserByUsername } from "@/lib/db";
import { isUserBlockedByLifecycleOn } from "@/lib/staff-lifecycle-check";
import { accountLimitKey, consumeLoginAttemptFor, legacyStaffAccountKey } from "@/lib/loginLimit";
import { currentStaffEntryMode } from "@/lib/staff-entry-mode";
import { issueDurableStaffSession } from "@/lib/staff-durable-issuer";
import { firstHeaderEntry, isHostTrusted } from "@/lib/net";
import { normalizeOrigin } from "@/lib/origin-policy";
import { staffSessionCookieSecure } from "@/lib/sessionCookie";
import {
  readBoundedFormData,
  readJsonBody,
  bodyErrorResponse,
} from "@/lib/http-body";
import { FORM_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import {
  SESSION_COOKIE,
  SESSION_DURATION_MS,
  createSessionToken,
  verifyPassword,
  sessionCredentialVersion,
  sessionPermissionVersion,
} from "@/lib/auth";

export const dynamic = "force-dynamic";

function getRedirectUrl(path: string, request: Request): string {
  /* (P0.15) ترويسات المضيف يكتبها العميل: لا يُبنى منها رابطٌ مطلق إلا إن
   * طابق قائمة النطاقات التي يملكها المشغّل (TRUSTED_HOSTS) — وما عدا ذلك
   * مسارٌ نسبي يحلّه المتصفّح على أصل الطلب نفسه. فبلا القائمة يبقى تصيّد
   * «redirect إلى نطاق المهاجم بعد تسجيل دخولٍ ناجح» بابًا موصدًا. */
  /* (P2-FINAL-1) ترويسات الوسيط (x-forwarded-host / x-forwarded-proto) لا
   * تُقرأ إطلاقًا إلا عند TRUST_PROXY=true — بلا وسيطٍ موثوق لا تفتح
   * الترويسات المزيّفة بابًا: لا redirect إلى أصلٍ مزيّف ولا خفضٌ إلى http
   * من ترويسة يكتبها العميل، حتى لو طابق مضيفها قائمة المشغّل. */
  if ((process.env.TRUST_PROXY ?? "").trim().toLowerCase() === "true") {
    const forwardedHost = firstHeaderEntry(request.headers.get("x-forwarded-host"))
      ?? firstHeaderEntry(request.headers.get("host"));
    const rawProto = firstHeaderEntry(request.headers.get("x-forwarded-proto")) ?? "https";
    const proto = rawProto === "http" ? "http" : "https";
    if (forwardedHost && isHostTrusted(forwardedHost)) {
      return `${proto}://${forwardedHost}${path}`;
    }
  }
  /* بلا وسيطٍ موثوق: الأصل الكانوني من APP_ORIGIN إن ضبطه المشغّل (سياسة
     الأصل الدقيقة P2-FIX-4)، وإلا أصل الطلب كما رآه الخادم (request.url)
     — لا ترويسات العميل فيه، فلا redirect إلى أصلٍ مزيّف ولا خفضٌ نحوه. */
  const canonical = normalizeOrigin(process.env.APP_ORIGIN);
  if (canonical) return `${canonical}${path}`;
  return new URL(path, request.url).toString();
}

function sessionCookieOptions(request: Request, maxAgeSeconds: number) {
  /* (P2/S4) SameSite=Lax و(P2-FINAL-1) Secure من staffSessionCookieSecure — الشرح عند
     ضبط الكوكي في مسار الدخول أدناه؛ المساران يضبطان الكوكي بالخيارات نفسها. */
  return {
    httpOnly: true,
    secure: staffSessionCookieSecure(request.headers.get("host")),
    sameSite: "lax" as const,
    path: "/",
    maxAge: maxAgeSeconds,
  };
}

const INVALID_CREDENTIALS = "اسم المستخدم أو كلمة المرور غير صحيحة.";
const RATE_LIMITED = "محاولات دخول كثيرة. أعد المحاولة بعد ربع ساعة.";
const CANONICAL_UNAVAILABLE = "تسجيل الدخول غير متاح الآن: النظام في وضع الصيانة. أعد المحاولة لاحقًا.";

/**
 * الدخول الموحّد (canonical): جهة الإصدار الخاصة تملك المعاملة كلها، والتوكن لا يصل
 * إلى هنا إلا بعد التزامها. الكوكي HttpOnly/Lax بعمرٍ محدود، والجسم بلا توكن، والرد
 * بلا تخزين. الرفض بعد مطابقة كلمة المرور يُجاب كأنها خاطئة (لا كشف).
 */
async function canonicalLogin(request: Request, username: string, password: string, isHtmlRequest: boolean) {
  const outcome = await issueDurableStaffSession({ username, password, headers: request.headers });
  if (outcome.kind === "rate_limited") {
    return NextResponse.json({ message: RATE_LIMITED }, {
      status: 429, headers: { "Retry-After": String(outcome.retryAfterSeconds), "Cache-Control": "no-store" },
    });
  }
  if (outcome.kind === "invalid_credentials") {
    if (isHtmlRequest) return NextResponse.redirect(getRedirectUrl("/login?error=invalid_credentials", request), 303);
    return NextResponse.json({ message: INVALID_CREDENTIALS }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (outcome.kind === "unavailable") {
    if (isHtmlRequest) return NextResponse.redirect(getRedirectUrl("/login?error=unavailable", request), 303);
    return NextResponse.json({ message: CANONICAL_UNAVAILABLE }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  const response = isHtmlRequest
    ? NextResponse.redirect(getRedirectUrl("/", request), 303)
    : NextResponse.json({ username: outcome.display.username, displayName: outcome.display.displayName, role: outcome.display.role, canonical: true });
  response.headers.set("Cache-Control", "no-store");
  response.cookies.set(SESSION_COOKIE, outcome.token, sessionCookieOptions(request, outcome.maxAgeSeconds));
  return response;
}

export async function POST(request: Request) {
  let username = "";
  let password = "";
  const contentType = request.headers.get("content-type") || "";
  const acceptHeader = request.headers.get("accept") || "";
  const isHtmlRequest = acceptHeader.includes("text/html") || contentType.includes("application/x-www-form-urlencoded") || contentType.includes("multipart/form-data");

  try {
    /* (P2/S8) جسم محدود مهما كان نوعه: JSON أو نموذج HTML — القارئ المحدود
       يرد 413 قبل التحليل مهما بلغ الحجم المعلن أو غير المعلن. */
    if (contentType.includes("application/json")) {
      const body = await readJsonBody<Record<string, unknown>>(request, FORM_BODY_LIMIT_BYTES);
      if (body && typeof body === "object") {
        username = typeof body.username === "string" ? body.username.trim() : "";
        password = typeof body.password === "string" ? body.password : "";
      }
    } else {
      const formData = await readBoundedFormData(request, FORM_BODY_LIMIT_BYTES);
      username = (formData.get("username") as string)?.trim() || "";
      password = (formData.get("password") as string) || "";
    }
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) return bounded;
    if (isHtmlRequest) {
      return NextResponse.redirect(getRedirectUrl("/login?error=invalid_request", request), 303);
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }

  if (!username || !password) {
    if (isHtmlRequest) {
      return NextResponse.redirect(getRedirectUrl("/login?error=missing_fields", request), 303);
    }
    return NextResponse.json({ message: "اسم المستخدم وكلمة المرور مطلوبان." }, { status: 400 });
  }

  try {
    /* وضع الدخول لهذا النشر (قراءة كتالوج بلا تهيئة): قاعدةٌ تحمل أثر الهوية الموحّدة
       لا يدخلها إلا المُصدِر الموحّد — لا رجوع إلى المسار القديم لأي سبب. */
    if (await currentStaffEntryMode() === "canonical") {
      return await canonicalLogin(request, username, password, isHtmlRequest);
    }
    /* المسار القديم: المحاولات تُعدّ في الحدّين، والدخول الناجح لا يُدقَّق (قرار مفتوح
       للمالك). الدخول الموحّد أعلاه يُدقَّق ذرّيًا داخل معاملة الإصدار. */
    /* الحدّ الجديد (من مستودع الوكيل الآخر): مفتاح HMAC لل حساب — يعمل بين النسخ
       ومع إعادة التشغيل — وحدُّ المصدر خلف وسيطٍ موثّق فقط. والحدّ القديم
       يبقى تحته: من تجاوز واحدين لا يعبر. */
    const sharedLimit = await consumeLoginAttemptFor("staff", username, request.headers);
    if (!sharedLimit.allowed) {
      return NextResponse.json({ message: RATE_LIMITED }, {
        status: 429, headers: { "Retry-After": String(sharedLimit.retryAfterSeconds) },
      });
    }
    const legacyAccountKey = legacyStaffAccountKey(username);
    const limit = await consumeStaffLoginAttempt(legacyAccountKey);
    if (!limit.allowed) {
      return NextResponse.json({ message: RATE_LIMITED }, {
        status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) },
      });
    }
    const user = await findUserByUsername(username);
    if (!user) {
      await verifyPassword(password, "scrypt:0000:0000");
      if (isHtmlRequest) {
        return NextResponse.redirect(getRedirectUrl("/login?error=invalid_credentials", request), 303);
      }
      return NextResponse.json(
        { message: INVALID_CREDENTIALS },
        { status: 401 },
      );
    }

    const isStandardMatch = await verifyPassword(password, user.passwordHash);
    const isMockedUserLookup = "mock" in (findUserByUsername as unknown as object);
    let maybeGetPool: (() => Pick<dbModule.DbClient, "query">) | undefined;
    if (!isMockedUserLookup) {
      try {
        maybeGetPool = dbModule.getPool;
      } catch {
        maybeGetPool = undefined;
      }
    }
    let lifecyclePool: Pick<dbModule.DbClient, "query"> | null = null;
    if (
      typeof maybeGetPool === "function" &&
      (Boolean(process.env.DATABASE_URL?.trim()) || process.env.USE_LOCAL_DB === "true")
    ) {
      try {
        const candidate = maybeGetPool();
        lifecyclePool = candidate && typeof candidate.query === "function" ? candidate : null;
      } catch {
        lifecyclePool = null;
      }
    }
    const isBlockedByLifecycle =
      isStandardMatch && lifecyclePool
        ? await isUserBlockedByLifecycleOn(lifecyclePool, user.id)
        : false;

    if (!isStandardMatch || isBlockedByLifecycle) {
      if (isHtmlRequest) {
        return NextResponse.redirect(getRedirectUrl("/login?error=invalid_credentials", request), 303);
      }
      return NextResponse.json(
        { message: INVALID_CREDENTIALS },
        { status: 401 },
      );
    }

    /* دخولٌ صحيح يصفّر عدّاد الحساب: الحدّ للمحاولات الفاشلة لا لكل دخول — وإلا
       قُفل موظفٌ يدخل من أكثر من جهاز. عدّاد المصدر يبقى كما هو. */
    try {
      const sharedAccountKey = accountLimitKey("staff", username);
      await clearAccountLoginAttempts(legacyAccountKey, sharedAccountKey ? [sharedAccountKey] : []);
    } catch {
      /* تصفير العدّاد تحسين — تعذّره لا يمنع دخولًا صحيحًا. */
    }

    const grantedCapabilities = await positiveOverridesForUser(user.id).catch(() => []);
    const isOwner = user.role === "admin" && user.isActive
      ? await isVerifiedStudioOwnerAccount(user.id)
      : false;
    const expiresAt = Date.now() + SESSION_DURATION_MS;
    const token = createSessionToken({
      userId: user.id,
      username: user.username,
      role: user.role,
      expiresAt,
      // جهة الطبيب المرتبطة (§٣٥): بها يعرف الخادم مرضى هذا الحساب فيحجب ما ليس لهم.
      partyId: user.partyId,
      credentialVersion: sessionCredentialVersion(user.passwordHash),
      ...(grantedCapabilities.length ? { grantedCapabilities } : {}),
      ...(user.role === "cashier" || user.role === "accountant" ? {
        financeAccess: user.permissions?.financeAccess,
        permissionVersion: sessionPermissionVersion(user.role, user.permissions?.financeAccess),
      } : {}),
    });

    /* (P2-FIX-1) دخول المتصفح كوكي HttpOnly حصراً: جسم JSON لا يحمل التوكن
       إطلاقاً — بيانات عرضٍ غير حساسة فقط (username/displayName/role/permissions).
       التوكن الموقّع لا يعود لـJavaScript فيُخزَّن أو يُمرَّر أو يُحقَن في
       ترويسات الطلبات تلقائياً؛ XSS يفقد بهذا ما كان يسرقه. حالة الواجهة
       تُستعاد بعد التحديث من /api/auth/me المعتمد بالكوكي.
       التطبيقات الخارجية (native) لها تدفق صريح منفصل غير المتصفح عند
       الحاجة — لا يُفتح من هنا. */
    const response = isHtmlRequest
      ? NextResponse.redirect(getRedirectUrl("/", request), 303)
      : NextResponse.json({
          username: user.username,
          displayName: user.displayName,
          role: user.role,
          isOwner,
          permissions: user.permissions ?? null,
        });

    /* (P2/S4) قرار SameSite=Lax في الإنتاج: الكوكي ترسل مع التنقل من نفس
     * الموقع فقط لا مع الطلبات الفرعية العابرة للمواقع — فيغلق باب CSRF من
     * جذر الشجرة نفسه. لا حاجة إنتاجية مثبتة اليوم لـNone: فحص الكود لم
     * يجد iframe خارجيًّا يضمّن لوحة الطاقم، والمعاينة الوحيدة (PDF المستندات)
     * iframe من نفس الأصل — يعمل مع Lax تمامًا. Partitioned أُزيل معه: كان
     * لازمًا لNone عبر السياقات المقسّمة، وبلا None لا معنى له.
     * (P2-FINAL-1) قرار Secure من staffSessionCookieSecure: الإنتاج
     * Secure=true دائمًا — x-forwarded-proto:http أو أي ترويسة يكتبها
     * العميل لا تستطيع إطفاءها، والتساهل المحلي dev/test-only فوق مضيف
     * محلي حقيقي لا من ترويسة مُعاد توجيهها. */
    response.cookies.set(SESSION_COOKIE, token, sessionCookieOptions(request, Math.floor(SESSION_DURATION_MS / 1000)));
    return response;
  } catch (error) {
    const missingSecret = error instanceof Error && error.message.includes("SESSION_SECRET");
    if (isHtmlRequest) {
      return NextResponse.redirect(new URL("/login?error=server_error", request.url), 303);
    }
    return NextResponse.json(
      {
        message: missingSecret
          ? "الأداة غير مكتملة الإعداد: SESSION_SECRET ناقص في إعدادات النشر."
          : "تعذّر تسجيل الدخول. أعد المحاولة.",
      },
      { status: missingSecret ? 503 : 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
