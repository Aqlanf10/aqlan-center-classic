/**
 * (P2-1) حدود الدورين الجديدين — الكاشير والمحاسب — بقائمة سماح لا قائمة منع.
 *
 * الأدوار الثلاثة القديمة تُحرس في كل مسار بفحوصه (المدير، الاستقبال، الطبيب بعزله).
 * والدوران الجديدان أضيق من الاستقبال عمدًا، وكثيرٌ من المسارات يكتفي بسؤال «هل
 * معك جلسة؟» — فلو دخلا بهذه القاعدة لرأى الكاشير الملف السريري كاملًا. لذلك
 * يُحرسان **عند الباب** (proxy) بقائمة ما يصلان إليه، وكل ما عداها مرفوض:
 * مسارٌ جديد يُضاف غدًا لا يصل إليه أيّهما حتى يُضاف هنا بقرار.
 *
 * - **الكاشير**: الصندوق وحده — فتح الوردية وإقفالها، سند القبض، سند الصرف،
 *   البحث عن المريض وكشف حسابه، وطباعة سنداته. لا ملف سريري ولا مواعيد ولا إعدادات
 *   ولا تقارير دخل.
 * - **المحاسب**: القراءة المالية كاملة — الفواتير والسندات والورديات والمصروفات
 *   والموردين والدفاتر والعمولات والتقارير المالية — **بلا تحصيل ولا صرف ولا إلغاء**.
 *   لا يكتب في المالية أو التقارير المحفوظة ولا يصل إلى الملف السريري.
 *
 * دالة خالصة بلا قاعدة: تُختبر بجدول، وتُستدعى في الباب لكل طلب.
 */

export type RestrictedRole = "cashier" | "accountant";
import { financeAccessFor, type FinanceAccess } from "./finance-permissions";

export const RESTRICTED_ROLES: readonly RestrictedRole[] = ["cashier", "accountant"];

export function isRestrictedRole(role: string | null | undefined): role is RestrictedRole {
  return role === "cashier" || role === "accountant";
}

/**
 * (P0-F) الأدوار المحروسة عند الباب بقائمة سماح: دورا المال المقيَّدان + المساعد السريري.
 * `isRestrictedRole` يبقى معناه «دور مالي بلا ملف سريري» حيث يُستعمل؛ هذه للباب وحده.
 */
export type GatedRole = RestrictedRole | "assistant";

export function isGatedRole(role: string | null | undefined): role is GatedRole {
  return isRestrictedRole(role) || role === "assistant";
}

/** الصفحة التي يبدأ منها الدور — وإليها يُعاد من طلب صفحةً خارج حدوده. */
export const ROLE_HOME: Record<GatedRole, string> = {
  cashier: "/finance",
  accountant: "/finance",
  assistant: "/",
};

type Method = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | string;

interface Rule {
  /** مسارٌ بعينه، أو بادئة تنتهي بـ«/» تشمل ما تحتها. و«[id]» مقطعٌ رقمي. */
  path: string;
  /** الأفعال المسموحة؛ الغياب = القراءة وحدها. */
  methods?: readonly Method[];
}

const READ: readonly Method[] = ["GET", "HEAD"];

/** ما يشترك فيه كل دور: الجلسة نفسها (من أنا، الخروج)، والحساب الشخصي وكلمة المرور. */
const COMMON: Rule[] = [
  { path: "/account" },
  { path: "/api/auth/me" },
  { path: "/api/auth/logout", methods: ["POST"] },
  { path: "/api/auth/password", methods: ["POST"] },
];

/** السندات المطبوعة المالية — القراءة وحدها. */
const MONEY_PRINTS: Rule[] = [
  { path: "/print/receipt/[id]" },
  { path: "/print/invoice/[id]" },
  { path: "/print/statement/[id]" },
  // (PAT-4) كشف العائلة — كما يطبعان كشف حساب المريض.
  { path: "/print/family-statement/[id]" },
  { path: "/print/shift/[id]" },
  { path: "/print/voucher/[id]" },
];

const RULES: Record<RestrictedRole, Rule[]> = {
  cashier: [
    ...COMMON,
    ...MONEY_PRINTS,
    { path: "/finance" },
    { path: "/api/shifts", methods: ["GET", "POST", "PATCH"] },
    { path: "/api/payments", methods: ["GET", "POST"] },
    { path: "/api/payments/attempts/retire", methods: ["POST"] },
    { path: "/api/insurance/companies" },
    { path: "/api/insurance/approvals" },
    { path: "/api/insurance/payments", methods: ["POST"] },
    { path: "/api/invoices" },
    { path: "/api/invoices/[id]" },
    { path: "/api/expenses", methods: ["GET", "POST"] },
    { path: "/api/expenses/quote", methods: ["POST"] },
    { path: "/api/expenses/[id]/attachments", methods: ["GET", "POST"] },
    { path: "/api/expense-attachments/[id]" },
    { path: "/api/finance/expense-categories" },
    { path: "/api/finance/debts" },
    { path: "/api/parties" },
    // البحث عن المريض لقبض دفعته، وكشف حسابه — لا ملفه.
    { path: "/api/patients" },
    { path: "/api/patients/[id]/ledger" },
    { path: "/api/insurance/companies" },
    { path: "/api/insurance/approvals" },
    { path: "/api/patients/[id]/treatment-financial-context", methods: ["GET"] },
    // (P0-C) ترتيب تحصيل الرصيد السابق: يقرؤه ليقترح القسط عند القبض — والتفاوض للإدارة والاستقبال.
    { path: "/api/patients/[id]/legacy-balance-arrangement", methods: ["GET"] },
    // (P0-D) لوحة الوصول — يقرؤها الكاشير ليقبض القسط المقترح من مصدره الصحيح.
    { path: "/api/patients/[id]/arrival-panel", methods: ["GET"] },
    // خطط العلاج بمبالغها — ليقبض دفعة الخطة قبل فوترتها.
    { path: "/api/plans" },
    { path: "/api/print-log", methods: ["POST"] },
  ],
  accountant: [
    ...COMMON,
    ...MONEY_PRINTS,
    { path: "/print/party/[id]" },
    // (COMM-DETAIL-1) كشف عمولة طبيب للطباعة — بصلاحية العمولات نفسها.
    { path: "/print/commission-statement/[id]" },
    { path: "/finance" },
    { path: "/finance/" },
    { path: "/reports" },
    { path: "/api/shifts" },
    { path: "/api/payments" },
    { path: "/api/insurance/companies" },
    { path: "/api/insurance/approvals" },
    { path: "/api/insurance/payments" },
    { path: "/api/insurance/receivables" },
    { path: "/api/invoices" },
    { path: "/api/invoices/[id]" },
    { path: "/api/expenses" },
    { path: "/api/expenses/[id]/attachments" },
    { path: "/api/expense-attachments/[id]" },
    { path: "/api/payables" },
    { path: "/api/finance/debts" },
    { path: "/api/finance/reconciliation" },
    { path: "/api/finance/lab-accounting" },
    { path: "/api/finance/lab-reconciliation" },
    { path: "/api/finance/report" },
    { path: "/api/finance/commissions" },
    { path: "/api/finance/fx" },
    { path: "/api/finance/expense-categories" },
    { path: "/api/accounting" },
    { path: "/api/accounting/trial-balance-check" },
    { path: "/api/insurance/companies" },
    { path: "/api/insurance/approvals" },
    { path: "/api/insurance/payments" },
    { path: "/api/insurance/receivables" },
    { path: "/api/opening-balances" },
    { path: "/api/parties" },
    { path: "/api/services" },
    { path: "/api/patients" },
    { path: "/api/patients/[id]/ledger" },
    { path: "/api/patients/[id]/treatment-financial-context", methods: ["GET"] },
    { path: "/api/patients/[id]/legacy-balance-arrangement", methods: ["GET"] },
    { path: "/api/plans" },
    { path: "/api/reports" },
    { path: "/api/reports/saved" },
    { path: "/api/print-log", methods: ["POST"] },
  ],
};

/**
 * (P0-F) المساعد السريري: لوحة اليوم وملف المريض لإكمال زيارة اليوم وإنهائها — قراءةٌ للطابور،
 * وكتابةٌ على توثيق الزيارة وتوقيعها وحدها. لا مالية ولا كشف حساب ولا خطط ولا أسعار ولا إعدادات
 * ولا تقارير ولا مواعيد ولا جهات (أرصدة الأطباء). مرضى زيارات اليوم وحدهم (`canAccessPatient`).
 */
const ASSISTANT_RULES: Rule[] = [
  ...COMMON,
  { path: "/" },
  { path: "/patients/[id]" },
  { path: "/api/visits" },
  { path: "/api/visits/readiness" },
  { path: "/api/visits/[id]" },
  { path: "/api/visits/[id]/financial-context", methods: ["GET", "HEAD"] },
  { path: "/api/visits/[id]/clinical", methods: ["GET", "HEAD", "POST"] },
  { path: "/api/patients/[id]" },
  { path: "/api/patients/[id]/workflow" },
  { path: "/api/ortho", methods: ["GET", "HEAD"] },
  { path: "/api/ortho/[id]", methods: ["GET", "HEAD", "POST"] },
  { path: "/api/ortho/[id]/workspace", methods: ["GET", "HEAD", "PUT"] },
  { path: "/api/ortho/[id]/adjustments/draft", methods: ["POST"] },
  { path: "/api/ortho/[id]/media", methods: ["POST"] },
  { path: "/api/ortho/[id]/media/derived", methods: ["POST"] },
  { path: "/api/ortho/adjustments/[id]/photos", methods: ["GET", "HEAD", "POST", "PATCH"] },
  { path: "/api/settings/ortho-privacy/me", methods: ["GET", "HEAD"] },
];

function matches(rulePath: string, pathname: string): boolean {
  // الجذر صفحةٌ بعينها لا بادئةٌ لكل شيء.
  if (rulePath === "/") return pathname === "/";
  if (rulePath.endsWith("/")) return pathname.startsWith(rulePath);
  const ruleParts = rulePath.split("/");
  const parts = pathname.replace(/\/+$/, "").split("/");
  if (ruleParts.length !== parts.length) return false;
  return ruleParts.every((part, index) => (part === "[id]" ? /^\d+$/.test(parts[index]) : part === parts[index]));
}

/**
 * هل يصل الدور المقيَّد إلى هذا المسار بهذا الفعل؟ للأدوار الأخرى دائمًا نعم —
 * حراستها في مساراتها كما كانت.
 */
export function restrictedRouteAllowed(role: string | null | undefined, pathname: string, method: Method, rawAccess?: unknown): boolean {
  if (!isGatedRole(role)) return true;
  const verb = method.toUpperCase();
  if (role === "assistant") {
    return ASSISTANT_RULES.some((rule) => matches(rule.path, pathname) && (rule.methods ?? READ).includes(verb));
  }
  const access: FinanceAccess = financeAccessFor(role, rawAccess);
  // Financial references follow patient-ledger authority, including normalized trailing slashes.
  if (!access.viewPatientLedger && matches("/api/patients/[id]/treatment-financial-context", pathname)) return false;
  if (matches("/api/invoices/archive", pathname) || matches("/api/invoices/[id]/archive", pathname)
      || matches("/api/patients/[id]/statement", pathname)) {
    return access.viewPatientLedger && READ.includes(verb);
  }
  if (role === "cashier") {
    if (pathname === "/api/shifts" && (verb === "POST" || verb === "PATCH") && !access.operateShift) return false;
    if ((pathname === "/api/payments" || pathname === "/api/payments/attempts/retire" || pathname === "/api/insurance/payments") && verb === "POST" && !access.collectPayments) return false;
    if ((pathname === "/api/expenses" || pathname === "/api/expenses/quote"
      || /^\/api\/expenses\/\d+\/attachments$/.test(pathname)) && verb === "POST" && !access.createExpenses) return false;
    if ((!access.viewPatientLedger) && (/^\/api\/patients\/\d+\/ledger$/.test(pathname)
      || /^\/api\/patients\/\d+\/(arrival-panel|legacy-balance-arrangement)$/.test(pathname)
      // (OP-02) كشف الحساب المطبوع (وكشف العائلة) فيه أرصدة المريض واتفاقه — بصلاحية كشف الحساب نفسها.
      || /^\/print\/(statement|family-statement)\/\d+$/.test(pathname)
      || pathname === "/api/finance/debts" || pathname === "/api/plans")) return false;
  } else {
    if (!access.viewPatientLedger && (/^\/api\/patients\/\d+\/ledger$/.test(pathname)
      || /^\/api\/patients\/\d+\/legacy-balance-arrangement$/.test(pathname)
      || /^\/print\/(statement|family-statement)\/\d+$/.test(pathname)
      || pathname === "/api/finance/debts" || pathname === "/api/plans")) return false;
    if (!access.viewReports && (pathname === "/reports" || pathname.startsWith("/api/reports")
      || pathname === "/finance/reports" || pathname === "/finance/accounting" || pathname.startsWith("/finance/insurance")
      || pathname === "/api/accounting" || pathname === "/api/finance/report"
      || pathname === "/api/insurance/receivables" || pathname === "/api/insurance/payments")) return false;
    if (!access.viewSuppliers && (pathname.startsWith("/finance/parties") || pathname === "/finance/lab-accounting"
      || matches("/print/party/[id]", pathname)
      || pathname === "/api/parties" || pathname === "/api/payables" || pathname === "/api/finance/lab-accounting")) return false;
    if (!access.viewCommissions && (pathname === "/finance/commissions" || pathname === "/api/finance/commissions"
      || /^\/print\/commission-statement\/\d+$/.test(pathname))) return false;
    if (!access.viewReconciliation && (pathname === "/finance/reconciliation" || pathname === "/api/finance/reconciliation"
      || pathname === "/api/finance/lab-reconciliation")) return false;
  }
  return RULES[role].some((rule) => matches(rule.path, pathname) && (rule.methods ?? READ).includes(verb));
}

/** للقائمة الجانبية: هل تُعرض هذه الصفحة للدور؟ */
export function pageVisibleToRole(role: string | null | undefined, href: string, rawAccess?: unknown): boolean {
  return restrictedRouteAllowed(role, href, "GET", rawAccess);
}

export const RESTRICTED_ROUTE_DENIED = "هذا القسم خارج صلاحيات دورك.";
