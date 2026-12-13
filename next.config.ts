import type { NextConfig } from "next";
import { HSTS_HEADER, STATIC_SECURITY_HEADERS } from "./lib/csp";

/**
 * ترويسات الأمن الثابتة على كل المسارات (P2/S2) — من المصدر الواحد
 * lib/csp.ts الذي تقرأه اختبارات الانحدار أيضًا (S17): تختفي الترويسة
 * من هنا = يفشل CI، لا أن تمر صامتة.
 *
 * CSP بـnonce **ليست هنا**: الترويسات الثابتة لا تستطيع توليد nonce لكل
 * طلب — مسؤولية proxy.ts (S3)، وهذه هي بقية الطبقة الثابتة.
 */
const isProduction = process.env.NODE_ENV === "production";
const DEV_EXCLUDED_HEADERS = new Set([
  "X-Frame-Options",
  "Cross-Origin-Opener-Policy",
  "Cross-Origin-Resource-Policy",
]);
const staticHeaders: Array<{ key: string; value: string }> = STATIC_SECURITY_HEADERS
  .filter((header) => isProduction || !DEV_EXCLUDED_HEADERS.has(header.key))
  .map((header) =>
    !isProduction && header.key === "Referrer-Policy"
      ? { key: header.key, value: "strict-origin-when-cross-origin" }
      : { key: header.key, value: header.value },
  );

const devAllowedOrigins: string[] = [
  "**.run.app",
  "*.run.app",
  "**.usercontent.goog",
  "*.usercontent.goog",
  "**.google.com",
  "*.google.com",
  "127.0.0.1",
];
if (!isProduction && process.env.APP_URL) {
  try {
    const appHost = new URL(process.env.APP_URL).hostname.toLowerCase();
    if (appHost && !devAllowedOrigins.includes(appHost)) {
      devAllowedOrigins.push(appHost);
    }
  } catch {
    // ignore malformed APP_URL
  }
}

// HSTS في الإنتاج فقط: الترويسة تُقيّم عند تحميل الإعداد وقت التشغيل،
// وstandalone server يعمل بproduction فتظهر — والتطوير المحلي بHTTP
// لا يظهرها (ترويسة HTTPS على اتصال HTTP يربك أدوات التطوير بلا فائدة).
// القيمة محافظة عمدًا: بلا preload وبلا includeSubDomains — الأولى قرار
// لا رجعة فيه على مستوى النطاق، والثانية تنتظر إثبات ملكية كل النطاقات
// الفرعية — ولا واحد منهما متحقق اليوم.
if (isProduction) {
  staticHeaders.push({ key: HSTS_HEADER.key, value: HSTS_HEADER.value });
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
  turbopack: {},
  webpack(config, { isServer, webpack }) {
    if (!isServer) {
      // PptxGenJS dynamically loads these modules only on its Node.js path.
      config.plugins.push(new webpack.IgnorePlugin({
        checkResource(resource: string, context: string) {
          return /^node:(fs|https)$/.test(resource) &&
            /[/\\]pptxgenjs[/\\]dist$/.test(context);
        },
      }));
    }
    return config;
  },
  ...(!isProduction ? { allowedDevOrigins: devAllowedOrigins } : {}),
  /**
   * حزم خارجية على الخادم: محرّك PGlite المدمج يحمّل ملف WASM من node_modules
   * وقت التشغيل بمسار محسوب من موضع الحزمة نفسها. حين يُحزم داخل بناء Next.js
   * يتحول المسار إلى كائن URL فيسقط تحميل المحرك بخطأ مسارٍ في الإنتاج وحده —
   * التطوير يعمل والنشر يتعطل، وهو أخطر نوعٍ من الأخطاء. إعلانها خارجية يجعل
   * البناء يستدعيها من node_modules كما هي فيعمل المحرك في الحالتين.
   */
  serverExternalPackages: ["@electric-sql/pglite"],
  /**
   * بناء مستقل: يُخرج `server.js` ومعه أدنى ما يلزم من الاعتماديات فقط.
   *
   * بلا هذا تحتاج صورة النشر `node_modules` كاملة — مئات الميغابايتات وآلاف الملفات
   * التي لا يقرأها التشغيل أصلًا، فيبطؤ كل نشر وتتّسع مساحة الهجوم بلا مقابل.
   */
  output: "standalone",

  /**
   * The backup/restore filesystem traces can discover project-root files that
   * are never imported by the application. Keep only this temporary, CI-only
   * braces mitigation/review material out of those server-route traces.
   * Next 16.3 resolves these values from the project root; "/**" covers both
   * nested routes and "/".
   * Never exclude node_modules/braces: an actual runtime dependency must still
   * be visible to the independent post-build runtime-absence verifier.
   * Retire these exclusions with the local fork after a verified upstream fix.
   */
  outputFileTracingIncludes: { "/*": ["./migrations/*.sql"] },
  outputFileTracingExcludes: {
    "/**": [
      "./vendor/braces/**/*",
      "./vendor/braces-3.0.3-local.tgz",
      "./vendor/upstream/braces-3.0.3.tgz",
      "./vendor/braces-provenance.json",
      "./vendor/braces-security.patch",
      "./vendor/braces-review-evidence.json",
      "./vendor/braces-integration-evidence.json",
      "./scripts/dependency-review/**/*",
      "./scripts/dependency-security/**/*",
      // Independently authenticated operator tooling is not application runtime.
      "./scripts/staff-enrollment/**/*",
      "./scripts/ci-audit.mjs",
      "./scripts/verify-braces-exception.mjs",
      "./scripts/verify-braces-runtime.mjs",
      "./lib/braces-exception-pins.mjs",
      "./lib/scoped-braces-exception.mjs",
      "./.dependency-audit/**/*",
    ],
  },

  /**
   * (P2/S2) لا نعلن تقنية الخادم في كل رد — X-Powered-By: Next.js
   * بصمة مجانية لفاحص الإصدارات. إزالتها هنا تُثبت باختبار HTTP (S14).
   */
  poweredByHeader: false,

  /**
   * (P2/S8) سقف جسم الطلب في طبقة الـproxy — تجريبي (experimental) بحسب
   * توثيق Next نفسه، **ليس الحارس الوحيد ولا الأول**: القارئ المحدود
   * (lib/http-body.ts) وسقف Content-Length المعلن في proxy.ts هما الحكم،
   * وهذا طبقة إضافية فحسب. القيمة فوق سقف رفع المستندات (25MB) بلا
   * تضخيم يبطل غايته.
   */
  typescript: {
    ignoreBuildErrors: process.env.SKIP_BUILD_TYPECHECK === "1",
  },

  experimental: {
    proxyClientMaxBodySize: 32 * 1024 * 1024,
    cpus: 1,
    memoryBasedWorkersCount: true,
    webpackMemoryOptimizations: true,
    serverSourceMaps: true,
  },

  async headers() {
    return [
      {
        // كل المسارات بما فيها الأصول الساكنة — nosniff والاحتواء لا يضران
        // ملفًّا ثابتًا، والحماية هنا أوسع لا أضيق.
        source: "/(.*)",
        headers: staticHeaders,
      },
    ];
  },
};

export default nextConfig;
