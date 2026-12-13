import { NextResponse, type NextRequest } from "next/server";
import { PORTAL_COOKIE_NAME, SESSION_COOKIE } from "@/lib/sessionCookie";
import { buildCspHeaderValue } from "@/lib/csp";
import {
  MESSAGES_BODY_LIMIT_BYTES,
  PROXY_JSON_DECLARED_LIMIT_BYTES,
  UPLOAD_BODY_LIMIT_BYTES,
} from "@/lib/security-limits";
import { verifiedSessionAccess } from "@/lib/proxy-role";
import { LEGACY_RX_DRAFT_KEYS } from "@/lib/prescription-print-query";
import { ROLE_HOME, RESTRICTED_ROUTE_DENIED, isGatedRole, restrictedRouteAllowed } from "@/lib/role-routes";
import { API_METHOD_NOT_ALLOWED_MESSAGE, API_ROUTE_UNKNOWN_MESSAGE, apiRouteVerdict } from "@/lib/http-permissions";
import {
  exactOriginVerdict,
  isPlausibleHost,
  trustedOriginsFromEnv,
} from "@/lib/origin-policy";

/**
 * الباب الوحيد — وحارس الأمن على مستوى الطلب (P2).
 *
 * الحماية هنا لا في كل مسار على حدة: مسارٌ جديد يُضاف غدًا يصير محميًا تلقائيًا، بينما
 * الحماية الموزّعة تُنسى في أول ملف. القائمة أدناه هي **ما يُسمح به** لا ما يُمنع —
 * والفرق جوهري: نسيان إضافة مسار هنا يعني إغلاقه، لا كشفه.
 *
 * التحقق هنا من وجود الكوكي وشكلها فقط؛ التحقق من التوقيع يجري في مسارات API نفسها،
 * لأن middleware يعمل على Edge حيث `node:crypto` غير متاح.
 * والاستثناء الوحيد (P2-1): دور الكاشير والمحاسب يُقرأ بعد التحقق من التوقيع بـ
 * Web Crypto (lib/proxy-role.ts) — للتضييق وحده، لا لمنح وصول.
 *
 * ── ما أُضيف في P2 فوق بوابة الجلسة ──────────────────────────────────────────
 *
 * 1. CSP بـnonce لكل طلب (lib/csp.ts): سكربتات الإنتاج بلا unsafe-inline
 *    ولا unsafe-eval إطلاقًا. الـnonce يوضع في ترويسة الطلب فيطبّقه Next على
 *    سكربتاته، وفي ترويسة الرد فيلتزم به المتصفح.
 *
 * 2. حارس الـmutations (CSRF/Origin — P2/S4): كل POST/PUT/PATCH/DELETE على
 *    /api/* يمر هنا. طلب معتمد بالكوكي من متصفح: Sec-Fetch-Site: cross-site
 *    ⇒ رفض، Origin غير موثوق ⇒ رفض، غياب الاثنين (كوكي مسروق بلا متصفح)
 *    ⇒ رفض (fail-closed: عملاء البرنامج لهم مسار Bearer). طلبات Bearer
 *    الصريحة لا تُعامل CSRF — RBAC كامل في المسار نفسه.
 *
 * 3. سقف Content-Length معلن (P2/S8): طبقة شبكية تردّ الجسم المعلن الضخم
 *    ب413 قبل أي قراءة — متممة لقارئات الجسم المحدودة في المسارات.
 *
 * 4. Cache-Control: no-store على بيانات المرضى والطباعة والبوابة (P2/S12).
 */

const PUBLIC_PATHS = new Set([
  "/login",
  "/setup",
  // شاشة الصالة: تلفاز معلّق على الحائط لا لوحة مفاتيح معه. الجلسة تنتهي بعد اثنتي
  // عشرة ساعة، وربطها بها كان يعني شاشة سوداء كل صباح إلى أن يفتحها أحد ويسجّل الدخول.
  // ما يُسرّب مقابل ذلك محدود عمدًا: الاسم الأول ورقم الكرسي وعدد المنتظرين — أي ما
  // يراه ويسمعه كل جالس في الصالة أصلًا. لا هاتف ولا اسم كامل ولا رقم مريض.
  "/display",
  // صفحة طلب الموعد: مفتوحة للمرضى بالتعريف. لا تكتب في المواعيد — تكتب طلبًا
  // تؤكّده الاستقبال — فأسوأ ما يستطيعه العابث بها ملء قائمة طلبات.
  "/book",
  // بوابة المريض: كشف الحساب والمواعيد والاستمارة. الصفحة قشرة فارغة، وكل
  // مسارها يتحقق من جلسة البوابة الموقّعة على الخادم — لا معرّف من العميل أصلًا.
  "/portal",
  // تسجيل الوصول والحضور الذاتي للمرضى عبر مسح الباركود بهواتفهم.
  "/checkin",
]);
const PUBLIC_API = new Set([
  "/api/branding/login-photo",
  "/api/auth/login",
  "/api/auth/setup",
  "/api/auth/logout",
  "/api/auth/me",
  // فحص الإعداد: من يحتاجه هو من لا يستطيع الدخول بعد.
  "/api/health",
  // نبض المنصة. مغلقًا كان يعني أن فاحص Railway يتلقّى 401 إلى الأبد فلا تُعتمد
  // نشرة سليمة أبدًا — والحارس الذي يمنع الفحص يمنع التطبيق من أن يُولد.
  "/api/ping",
  // تغذية شاشة الصالة — تُبنى استجابتها على الخادم بما يُعرض فقط.
  "/api/display",
  // استقبال طلب الموعد. المسار الوحيد المفتوح للكتابة بلا جلسة، ومحدود بحدّين
  // يوميّين للرقم وللمصدر داخل المسار نفسه.
  "/api/book",
  // مسار تسجيل الحضور والوصول الذاتي للمريض عبر الباركود
  "/api/checkin",
  // مسارات بوابة المريض. تُفتح للمرور فقط: كل واحد منها يفحص جلسة البوابة
  // الموقّعة بمجال منفصل عن جلسة الطاقم — فلا توكن طاقم يفتح بوابة ولا عكس،
  // ولا معرّف مريض يقبل من العميل إطلاقًا.
  "/api/portal/login",
  "/api/portal/logout",
  "/api/portal/me",
  "/api/portal/statement",
  "/api/portal/appointments",
  "/api/portal/appointments/confirm",
  "/api/portal/intake",
  // محادثة المريض مع العيادة — نفس عزل البوابة: المسار يتحقق من جلسة
  // البوابة الموقّعة قبل أن يعيد رسالة واحدة، والمريض لا يملك كوكي الطاقم
  // فيمرّ من هنا لا من باب الطاقم.
  "/api/portal/messages",
]);

/**
 * مسارات يُفتح مرورها بالبادئة: تشغيل الرسائل الصوتية والمرفقات يشترك فيه
 * الطاقم والمرضى، فلا يصلح لها باب الطاقم (كوكي الطاقم) ولا قائمة البوابة
 * وحدها. المسار نفسه هو الحارس: يفحص جلسة البوابة أو جلسة الطاقم ثم يتحقق
 * أن الطالب طرفٌ في الرسالة — رسالة زميلين لا يسمعها ثالث، وخيط مريض يسمعه
 * الطاقم وصاحبه فقط.
 *
 * و(MSG-2) `/api/webhooks/` يطرقها خادم Meta وبوابة الرسائل بلا جلسة؛ حارسها في المسار:
 * توقيع Meta على الجسم الخام، ومفتاح الاستقبال المولَّد للرسائل النصية.
 */
const PUBLIC_API_PREFIXES = ["/api/messages/voice/", "/api/messages/file/", "/api/webhooks/"];

function isPublicStaticAsset(pathname: string, method: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  return (
    pathname === "/manifest.webmanifest"
    || pathname === "/display-app.webmanifest"
    || pathname === "/sw.js"
    || pathname === "/offline.html"
    || pathname.startsWith("/icons/")
    || pathname === "/logo.png"
    || pathname === "/logo-white.png"
    || pathname === "/logo-icon.png"
    || pathname === "/favicon.png"
  );
}

/** الطلبات التي تغيّر حالة — حارس الـmutations يشملها كلها. */
const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * المضيف الذي يراه الخادم للطلب — (P2-FIX-4) ترويسات الوسيط (x-forwarded-host)
 * لا تُصدَّق إلا عند TRUST_PROXY=true؛ وإلا فهو Host الخام وحده. المقارنات
 * الأصلية الدقيقة تمر عبر lib/origin-policy.ts.
 */
function requestHost(request: NextRequest): string {
  const trustProxy = (process.env.TRUST_PROXY ?? "").trim().toLowerCase() === "true";
  if (trustProxy) {
    const forwarded = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim().toLowerCase();
    if (forwarded && isPlausibleHost(forwarded)) return forwarded.split(":")[0];
  }
  const host = request.headers.get("host")?.split(",")[0]?.trim().toLowerCase();
  if (host && isPlausibleHost(host)) return host.split(":")[0];
  return "";
}

/**
 * (لطلبات بلا كوكي فقط) معيار المضيف الموثوق القديم: مضيف Origin مطابق
 * لمضيف الخادم أو ضمن TRUSTED_HOSTS — سلوك ما قبل المطابقة الدقيقة محفوظ
 * لطلبات بلا جلسة؛ طلبات الكوكي عليها المطابقة الدقيقة حصراً (أعلاه).
 */
function isOriginHostLegacyTrusted(request: NextRequest, origin: string): boolean {
  let originHost: string | null = null;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  if (!originHost || !isPlausibleHost(originHost)) return false;
  const bare = originHost.split(":")[0];
  const trusted = trustedHostSet();
  if (trusted.size > 0 && (trusted.has(originHost) || trusted.has(bare))) return true;
  const own = requestHost(request);
  return Boolean(own) && own === bare;
}

/** قائمة TRUSTED_HOSTS من البيئة — كما هي في lib/net.ts (نسخة Edge-safe). */
function trustedHostSet(): Set<string> {
  const raw = process.env.TRUSTED_HOSTS ?? "";
  const entries = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0 && entry.length <= 253);
  return new Set(entries);
}

/**
 * حارس الـmutations المركزي — قرار واحد لكل الطلبات التي تغيّر الحالة.
 * يعيد سبب الرفض أو null إذا سمح.
 *
 * طلبات Bearer (عملاء بلا متصفح): تخضع لـRBAC/BOLA في المسار نفسه لا
 * لسياسة متصفح — التوكن لا يُرسل تلقائيًّا من أي موقع آخر، فخطر CSRF لا
 * ينطبق عليها أصلًا.
 *
 * (P2-FIX-4) سياسة الأصل الدقيقة: مطابقة أصلٍ كامل (scheme://host[:port])
 * عبر lib/origin-policy.ts — القائمة (APP_ORIGIN/TRUSTED_ORIGINS) هي
 * المرجع؛ والإنتاج بلا قائمة وبلا TRUST_PROXY فشلٌ مغلق على طلبات الكوكي؛
 * وترويسات الوسيط لا تُصدَّق إلا عند TRUST_PROXY=true.
 */
function mutationGuardVerdict(request: NextRequest): string | null {
  const { pathname } = request.nextUrl;
  if (!pathname.startsWith("/api/")) return null;
  if (!MUTATION_METHODS.has(request.method)) return null;

  const authorization = request.headers.get("authorization") ?? "";
  if (authorization.toLowerCase().startsWith("bearer ")) return null;

  // أي جلسة مبنية على كوكي — طاقم أو بوابة — ترفع سقف التشدد: صاحب
  // الجلسة يمكن استدراجه من موقع آخر، وذاكرته تحمل الكوكي معه.
  const cookieAuthenticated = Boolean(request.cookies.get(SESSION_COOKIE)?.value)
    || Boolean(request.cookies.get(PORTAL_COOKIE_NAME)?.value);

  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase() ?? "";
  const origin = request.headers.get("origin");

  // 1) متصفح أعلن cross-site بلسانه (ترويسة لا يكتبها JS): رفض قاطع.
  if (fetchSite === "cross-site") {
    return "طلب بين مواقع لعملية تغيّر الحالة — مرفوض.";
  }

  // 2) Origin معلن: القرار الدقيق — أصل كامل موثوق لا مضيفٍ مقصوص.
  if (origin !== null) {
    const trustProxy = (process.env.TRUST_PROXY ?? "").trim().toLowerCase() === "true";
    // (لطلبات بلا كوكي فقط) معيار المضيف الموثوق القديم — المطابقة الدقيقة
    // لطلبات الكوكي لا يمسّه هذا الحقل إطلاقًا.
    const nonCookieHostTrusted = isOriginHostLegacyTrusted(request, origin);

    const verdict = exactOriginVerdict({
      origin,
      cookieAuthenticated,
      ownOrigin: request.nextUrl.origin,
      trustProxy,
      forwardedProto: trustProxy
        ? (request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() ?? null)
        : null,
      forwardedHost: trustProxy
        ? (request.headers.get("x-forwarded-host")?.split(",")[0]?.trim().toLowerCase() ?? null)
        : null,
      isProduction: process.env.NODE_ENV === "production",
      envTrustedOrigins: trustedOriginsFromEnv(process.env),
      nonCookieHostTrusted,
    });

    if (verdict === "rejected") {
      return "أصل الطلب غير موثوق لعملية تغيّر الحالة — مرفوض.";
    }
    if (verdict === "allowed") {
      return null;
    }
    // verdict === "no-origin" لا يحدث هنا: Origin موجود — والسلوك العام أدناه حيادي.
  }

  // 3) غياب Origin تمامًا:
  //    متصفح حديث دائمًا يرسل Origin على الطلبات التي تغيّر الحالة — غيابه
  //    مع أي كوكي يعني عميلًا اصطناعيًّا بكوكي منسوخ: نغلق الباب.
  if (cookieAuthenticated) {
    return "طلب مصادَق بالكوكي بلا أصل موثوق — مرفوض.";
  }
  // عملاء بلا متصفح على مسارات عامة (curl/تطبيق native): حدود المعدل
  // والحجم والنوع داخل المسار هي حمايتهم — الممنوع هنا هو cross-site
  // المعلن فقط (قاعدة 1).
  return null;
}

/**
 * سقف الحجم المعلن (Content-Length): ترويسة يكتبها العميل لكنها تُستخدم
 * هنا كشباك مبكر لا كحارس وحيد — القارئ المحدود في المسار هو الحكم.
 * multipart (رفع المستندات) له سقفه الأعلى، وJSON العادي أضيق بكثير.
 */
function declaredBodyLimitFor(request: NextRequest): number {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  const { pathname } = request.nextUrl;
  if (contentType.includes("multipart/form-data")) {
    return UPLOAD_BODY_LIMIT_BYTES;
  }
  if (
    pathname === "/api/messages" ||
    pathname === "/api/portal/messages" ||
    /^\/api\/ortho\/\d+\/(?:workspace|media\/derived)$/.test(pathname)
  ) {
    return MESSAGES_BODY_LIMIT_BYTES;
  }
  return PROXY_JSON_DECLARED_LIMIT_BYTES;
}

/** يبني طلب الرد بترويسات الطلب المحدثة (CSP للـnonce) ويطبق أمن الرد. */
function securedNext(request: NextRequest): NextResponse {
  const nonce = crypto.randomUUID();
  const isProduction = process.env.NODE_ENV !== "development";
  const { pathname } = request.nextUrl;
  const frameAncestors = /^\/api\/documents\/\d+$/.test(pathname) ? "'self'" : "'none'";
  const csp = buildCspHeaderValue({ nonce, isProduction, frameAncestors });

  const requestHeaders = new Headers(request.headers);
  // Next يقرأ CSP من ترويسات الطلب فيطبّق الـnonce على سكربتاته — ونمرره
  // أيضًا باسم صريح يقرؤه الخادم عند الحاجة.
  requestHeaders.set("Content-Security-Policy", csp);
  requestHeaders.set("x-nonce", nonce);

  requestHeaders.set("x-aqlan-public-display", pathname === "/display" ? "1" : "0");
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  if (pathname === "/display" || pathname.startsWith("/api/") || pathname.startsWith("/portal/") || pathname.startsWith("/print/")) {
    response.headers.set("Cache-Control", "private, no-store");
  }
  return response;
}

/**
 * (P2-1) الكاشير والمحاسب: قائمة سماح عند الباب (lib/role-routes.ts).
 *
 * الدور يُقرأ من التوكن الموقَّع بعد التحقق من توقيعه — ولا يُستعمل إلا للتضييق.
 * ومسار API خارج القائمة ⇒ 403 برسالة عربية؛ وصفحةٌ خارجها ⇒ إعادة إلى صفحة الدور.
 */
async function restrictedRoleVerdict(request: NextRequest, bearer: string | null): Promise<NextResponse | null> {
  const { pathname } = request.nextUrl;
  // العام يبقى عامًّا: الدخول بمستخدمٍ آخر على الجهاز نفسه، وشاشة الصالة، والفحص —
  // لا يمنعها كوكي كاشيرٍ قائم (القائمة تضيّق ما وراء الجلسة لا ما قبلها).
  if (
    PUBLIC_PATHS.has(pathname)
    || PUBLIC_API.has(pathname)
    || pathname.startsWith("/portal/")
    || isPublicStaticAsset(pathname, request.method)
  ) return null;
  const cookieToken = request.cookies.get(SESSION_COOKIE)?.value;
  const access = (cookieToken ? await verifiedSessionAccess(cookieToken) : null)
    ?? (bearer ? await verifiedSessionAccess(bearer) : null);
  const role = access?.role;
  const grants = new Set<string>(access?.kind === "legacy" ? access.grantedCapabilities ?? [] : []);
  const hasExplicitGrantForPath = (): boolean => {
    if (grants.size === 0) return false;
    if (pathname.startsWith("/api/patients") && (grants.has("patients.view") || grants.has("patients.create") || grants.has("patients.edit") || grants.has("patients.archive") || grants.has("patients.documents.view") || grants.has("patients.documents.upload") || grants.has("clinical.chart.view") || grants.has("clinical.chart.edit") || grants.has("clinical.prescriptions.create") || grants.has("finance.patient_balance.view"))) {
      return true;
    }
    if (pathname.startsWith("/api/documents") && grants.has("patients.documents.view")) {
      return true;
    }
    if (pathname.startsWith("/api/appointments") && (grants.has("appointments.view") || grants.has("appointments.create") || grants.has("appointments.edit") || grants.has("appointments.cancel"))) {
      return true;
    }
    if (pathname.startsWith("/api/visits") && (grants.has("visits.view") || grants.has("visits.create") || grants.has("visits.edit") || grants.has("visits.delete") || grants.has("clinical.chart.view") || grants.has("clinical.chart.edit"))) {
      return true;
    }
    if (pathname.startsWith("/api/plans") && (grants.has("clinical.plans.view") || grants.has("clinical.plans.edit"))) {
      return true;
    }
    if (pathname.startsWith("/api/ortho") && (grants.has("clinical.ortho.view") || grants.has("clinical.ortho.edit"))) {
      return true;
    }
    if (pathname.startsWith("/api/prescriptions") && (grants.has("clinical.prescriptions.create") || grants.has("clinical.chart.view"))) {
      return true;
    }
    if (pathname.startsWith("/api/lab/pricing") && (grants.has("lab.pricing.view") || grants.has("lab.pricing.edit"))) {
      return true;
    }
    if (pathname.startsWith("/api/lab") && !pathname.startsWith("/api/lab/pricing") && (grants.has("lab.orders.view") || grants.has("lab.orders.create") || grants.has("lab.orders.edit") || grants.has("lab.orders.cancel"))) {
      return true;
    }
    if (pathname.startsWith("/api/export") && (grants.has("patients.export") || grants.has("appointments.export") || grants.has("visits.export") || grants.has("finance.export") || grants.has("reports.export"))) {
      return true;
    }
    if (pathname === "/api/payments" && ["GET", "HEAD"].includes(request.method) && grants.has("finance.clinic_totals.view")) {
      return true;
    }
    if (pathname === "/api/payments" && request.method === "POST" && grants.has("finance.payments.collect")) {
      return true;
    }
    if (pathname === "/api/expenses" && ["GET", "HEAD"].includes(request.method) && grants.has("finance.expenses.view")) {
      return true;
    }
    if (pathname === "/api/expenses" && request.method === "POST" && grants.has("finance.expenses.create")) {
      return true;
    }
    if (pathname.startsWith("/api/shifts") && grants.has("finance.shifts.operate")) {
      return true;
    }
    if ((pathname.startsWith("/api/accounting") || pathname.startsWith("/api/finance/reconciliation") || pathname.startsWith("/api/insurance/receivables")) && grants.has("finance.clinic_totals.view")) {
      return true;
    }
    if (pathname.startsWith("/api/finance/commissions") && (grants.has("finance.commissions.view_own") || grants.has("finance.commissions.view_all"))) {
      return true;
    }
    if (pathname.startsWith("/api/reports") && (grants.has("reports.financial.view") || grants.has("reports.clinical.view") || grants.has("reports.operational.view"))) {
      return true;
    }
    if ((pathname === "/reports" || pathname === "/print/report") && (grants.has("reports.financial.view") || grants.has("reports.clinical.view") || grants.has("reports.operational.view"))) {
      return true;
    }
    if (pathname.startsWith("/api/inventory/value") && grants.has("inventory.value.view")) {
      return true;
    }
    if (pathname.startsWith("/api/inventory") && !pathname.startsWith("/api/inventory/value") && (grants.has("inventory.view") || grants.has("inventory.manage") || grants.has("inventory.movements"))) {
      return true;
    }
    if (pathname.startsWith("/api/hr/staff") && grants.has("hr.staff.manage")) {
      return true;
    }
    if (pathname.startsWith("/api/hr/directory") && grants.has("hr.directory.view")) {
      return true;
    }
    if (pathname.startsWith("/api/hr/attendance") && grants.has("hr.attendance.manage")) {
      return true;
    }
    if (pathname.startsWith("/api/hr/payroll") && grants.has("hr.payroll.manage")) {
      return true;
    }
    if (pathname.startsWith("/api/invoices") && (grants.has("finance.invoices.view") || grants.has("finance.invoices.create") || grants.has("finance.invoices.edit"))) {
      return true;
    }
    if ((pathname.startsWith("/api/audit") || pathname.startsWith("/api/staff-access/audit")) && grants.has("audit.view")) {
      return true;
    }
    if ((pathname.startsWith("/api/staff-access") || pathname.startsWith("/api/users")) && (grants.has("staff.view") || grants.has("staff.permissions.edit") || grants.has("staff.accounts.create") || grants.has("staff.profile.edit") || grants.has("staff.accounts.disable"))) {
      return true;
    }
    if ((pathname.startsWith("/api/settings") || pathname.startsWith("/api/insurance/companies")) && (grants.has("settings.view") || grants.has("settings.operational.edit") || grants.has("settings.finance.edit"))) {
      return true;
    }
    return false;
  };
  if (role === "reception") {
    if (hasExplicitGrantForPath()) return null;
    const clinicFinance = /^\/api\/(?:accounting|executive|reports|export|payables|finance\/(?:report|commissions|commission-overrides|debts|lab-accounting|lab-reconciliation|reconciliation)|lab\/pricing)(?:\/|$)/.test(pathname);
    const dailyTransactions = /^\/api\/(?:payments|expenses)\/?$/.test(pathname) && ["GET", "HEAD"].includes(request.method);
    const clinicalMedia = /^\/api\/(?:ortho|ceph|patients\/[^/]+\/(?:photo|ceph))(?:\/|$)/.test(pathname);
    const operationalReport = pathname === "/api/reports" || pathname === "/api/reports/saved";
    const bookingRead = ["GET", "HEAD"].includes(request.method)
      && (pathname === "/api/ortho/followups" || pathname === "/api/ortho/billing-decisions" || /^\/api\/ortho\/\d+\/return-booking$/.test(pathname));
    const agreementLink = (request.method === "PATCH" && /^\/api\/ortho\/\d+$/.test(pathname))
      || (request.method === "POST" && /^\/api\/ortho\/adjustments\/\d+\/billing-decision$/.test(pathname));
    if ((clinicFinance && !operationalReport) || dailyTransactions || (clinicalMedia && !bookingRead && !agreementLink)) {
      return NextResponse.json({ message: RESTRICTED_ROUTE_DENIED }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
    }
    if (pathname !== "/ortho" && pathname !== "/print/report" && /^\/(?:finance\/(?:plans|debts|lab-accounting|reports|reconciliation|accounting|commissions|fx)|reports|executive|ortho|ceph|print\/(?:shift|voucher|report|party|commission-statement|dossier|ceph|ceph-compare))(?:\/|$)/.test(pathname)) {
      return NextResponse.redirect(new URL("/patients", request.url));
    }
  }
  if (!isGatedRole(role) || restrictedRouteAllowed(role, pathname, request.method, access?.financeAccess) || hasExplicitGrantForPath()) return null;
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ message: RESTRICTED_ROUTE_DENIED }, { status: 403 });
  }
  return NextResponse.redirect(new URL(ROLE_HOME[role], request.url));
}

/**
 * (TD-04) الباب مغلقٌ على ما لم يُسجَّل: كل مسار API وكل فعلٍ له مدخلٌ في
 * `lib/http-permissions.ts` — وإلا 404 (مسار) أو 405 (فعل) برسالة عربية،
 * قبل أن يصل الطلب إلى أي معالج.
 */
function unregisteredApiResponse(pathname: string, method: string): NextResponse | null {
  const verdict = apiRouteVerdict(pathname, method);
  if (verdict.kind === "unknown-route") {
    return NextResponse.json({ message: API_ROUTE_UNKNOWN_MESSAGE }, { status: 404 });
  }
  if (verdict.kind === "method-not-allowed") {
    return NextResponse.json(
      { message: API_METHOD_NOT_ALLOWED_MESSAGE },
      { status: 405, headers: { Allow: verdict.allow.join(", ") } },
    );
  }
  return null;
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const authHeader = request.headers.get("authorization");
  const hasAuthHeader = Boolean(authHeader && authHeader.startsWith("Bearer "));
  const hasSession = Boolean(request.cookies.get(SESSION_COOKIE)?.value) || hasAuthHeader;

  // ── سقف الحجم المعلن (P2/S8): قبل أي معالجة أو قراءة. ──────────────────
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > declaredBodyLimitFor(request)) {
    return NextResponse.json(
      { message: "حجم الطلب يتجاوز الحد المسموح." },
      { status: 413 },
    );
  }

  // ── حارس الـmutations (P2/S4): قبل بوابة الجلسة — يشمل المسارات العامة. ──
  const verdict = mutationGuardVerdict(request);
  if (verdict) {
    return NextResponse.json({ message: verdict }, { status: 403 });
  }

  // Shared media routes are public to the patient portal, but a signed staff
  // cashier/accountant session must still pass the restricted-role allowlist.
  // Check before the shared-prefix return; portal-only requests have no staff
  // session and continue to the handler's portal authorization.
  const roleDenied = hasSession
    ? await restrictedRoleVerdict(request, hasAuthHeader ? authHeader!.slice(7).trim() : null)
    : null;
  if (roleDenied && !pathname.startsWith("/api/portal/")) return roleDenied;

  // A page-level notFound() can still serialize the incoming query into the
  // App Router response. End legacy Rx draft requests here, with no redirect,
  // page rendering, or use of their values. Saved-only links still go through
  // the existing page's patient scope, role and prescription checks.
  if ((pathname === "/print/prescription" || pathname.startsWith("/print/prescription/"))
    && LEGACY_RX_DRAFT_KEYS.some(key => request.nextUrl.searchParams.has(key))) {
    return new NextResponse(null, { status: 404, headers: {
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
    } });
  }

  if (PUBLIC_API.has(pathname)
    || PUBLIC_API_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    // (TD-04) المرور العام لا يتجاوز التسجيل: مسارٌ جديد تحت بادئةٍ عامة (خطافات، وسائط)
    // أو فعلٌ غير مسجَّل على مسارٍ عام يُرفض هنا أيضًا — لا يصل مجهولٌ إلى معالجٍ غير مسجَّل.
    const unregistered = unregisteredApiResponse(pathname, request.method);
    if (unregistered) return unregistered;
    return securedNext(request);
  }

  // أصول التثبيت: بيان التطبيق وعامله وصفحة الانقطاع وأيقوناته. المتصفح يطلبها
  // قبل الدخول أصلًا — حجزها خلف الجلسة يكسر التثبيت كله. وهي ملفات عامة
  // لا تقرأ ولا تكتب شيئًا.
  if (isPublicStaticAsset(pathname, request.method)) {
    return securedNext(request);
  }

  if (pathname.startsWith("/api/")) {
    if (hasSession || process.env.NODE_ENV !== "production") {
      // (TD-04) مسارٌ أو فعلٌ غير مسجَّل في مصفوفة الصلاحيات لا يصل إلى أي معالج.
      const unregistered = unregisteredApiResponse(pathname, request.method);
      if (unregistered) return unregistered;
      return securedNext(request);
    }
    // رسالة عربية حتى لمسارات API: قد تظهر في الواجهة كما هي.
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }

  // حماية المسارات غير العامة: تحويل الزوار غير المسجلين مباشرة إلى صفحة تسجيل الدخول
  const isPublicPage = PUBLIC_PATHS.has(pathname) || pathname.startsWith("/print/") || pathname.startsWith("/portal/");
  if (!isPublicPage && !hasSession && process.env.NODE_ENV === "production") {
    return NextResponse.redirect(new URL("/login", request.url));
  }

  return securedNext(request);
}

export const config = {
  // الملفات الساكنة وحدها خارج الحارس.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
