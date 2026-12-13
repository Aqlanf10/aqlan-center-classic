import fs from "node:fs";

/**
 * قرار TLS لاتصال PostgreSQL (P1.19 + P1-FIX-9 + Final Production Gate).
 *
 * الحالات:
 *  ١) sslmode=disable محليًا/CI فقط.
 *  ٢) sslmode=disable على مضيف بعيد في الإنتاج = رفض فوري.
 *  ٣) شهادة جذر موثوقة عبر PGSSL_ROOT_CERT_PEM (PEM مباشر، مناسب للمنصات)
 *     أو PGSSL_ROOT_CERT (مسار ملف) = تشفير + تحقق كامل.
 *  ٤) بعيد بلا CA = تشفير بلا تحقق مع تحذير صريح.
 */

export interface TlsDecision {
  mode: "disabled" | "verified" | "encrypted-unverified";
  ssl: false | { rejectUnauthorized: boolean; ca?: string[]; servername?: string };
  warning: string | null;
}

export type TlsOptions = {
  rootCertPath?: string;
  rootCertPem?: string;
  productionRuntime?: boolean;
  servername?: string;
};

function isLocalHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

function isProductionTlsContext(options: { productionRuntime?: boolean } = {}): boolean {
  if (options.productionRuntime === true) return true;
  if (options.productionRuntime === false) return false;
  return (
    process.env.NODE_ENV === "production"
    || process.env.DATABASE_ENVIRONMENT === "production"
    || Boolean(process.env.RAILWAY_PROJECT_ID)
    || Boolean(process.env.RAILWAY_SERVICE_ID)
  );
}

/** يفكّ مضيف/منفذ قاعدة من رابط postgresql:// — لعرض هوية الهدف بلا كلمة سر. */
export function parseDatabaseHost(connectionString: string): { host: string; port: string; database: string; user: string } | null {
  try {
    const url = new URL(connectionString);
    return {
      host: url.hostname,
      port: url.port || "5432",
      database: url.pathname.replace(/^\//, "") || "(افتراضي)",
      user: url.username || "(افتراضي)",
    };
  } catch {
    return null;
  }
}

export function sslModeFromUrl(connectionString: string): string | null {
  const match = /[?&]sslmode=([a-z-]+)/i.exec(connectionString);
  return match ? match[1].toLowerCase() : null;
}

function normalizeInlineRootCertPem(raw: string): string {
  const pem = raw.trim();
  if (!pem.startsWith("-----BEGIN CERTIFICATE-----") || !pem.endsWith("-----END CERTIFICATE-----")) {
    throw new Error("PGSSL_ROOT_CERT_PEM مضبوط لكن محتواه ليس شهادة PEM صالحة — التحقق الكامل لن يُخفَّض بصمت.");
  }
  return `${pem}\n`;
}

function trustedRootCa(options: TlsOptions): string | null {
  const inline = options.rootCertPem ?? process.env.PGSSL_ROOT_CERT_PEM;
  if (inline?.trim()) return normalizeInlineRootCertPem(inline);

  const rootCertPath = options.rootCertPath ?? process.env.PGSSL_ROOT_CERT;
  if (!rootCertPath?.trim()) return null;

  try {
    return fs.readFileSync(rootCertPath.trim(), "utf8");
  } catch (error) {
    throw new Error(
      `PGSSL_ROOT_CERT مضبوط إلى «${rootCertPath}» لكن تعذّرت قراءته `
      + `(${error instanceof Error ? error.message : "خطأ غير معروف"}). `
      + "الاتصال بقاعدة بعيدة بلا تحقق شهادة مرفوض — أصلح مسار CA أو أزل المتغير ليعمل وضع التشفير-بلا-تحقق مع التحذير.",
    );
  }
}

const PG_CONNECTION_STRING_SSL_PARAMS = [
  "sslmode",
  "ssl",
  "sslrootcert",
  "sslcert",
  "sslkey",
  "sslcrl",
  "uselibpqcompat",
] as const;

/**
 * يزيل معاملات SSL من نص الرابط بعد اتخاذ قرار `decideTls` حتى لا يقوم محلل
 * `pg-connection-string` باستبدال كائن `{ rejectUnauthorized: true, ca }` الصريح.
 */
export function stripPgSslQueryParams(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    let mutated = false;
    for (const key of [...url.searchParams.keys()]) {
      if ((PG_CONNECTION_STRING_SSL_PARAMS as readonly string[]).includes(key.toLowerCase())) {
        url.searchParams.delete(key);
        mutated = true;
      }
    }
    return mutated ? url.toString() : connectionString;
  } catch {
    return connectionString;
  }
}

export function decideTls(connectionString: string, options: TlsOptions = {}): TlsDecision {
  const lowered = connectionString.toLowerCase();
  const sslmode = sslModeFromUrl(connectionString);
  const host = parseDatabaseHost(connectionString)?.host ?? "";
  const explicitServername = options.servername?.trim() || undefined;
  const effectiveLocal = !explicitServername && isLocalHost(host);

  if (sslmode === "disable") {
    if (effectiveLocal || !lowered.includes("://")) {
      return { mode: "disabled", ssl: false, warning: null };
    }
    if (isProductionTlsContext(options)) {
      throw new Error(
        "سياسة TLS للإنتاج (P1): sslmode=disable على مضيف بعيد في سياق إنتاج مرفوض — "
        + "قاعدة الإنتاج لا تُدار عبر قناة مفتوحة. احذف sslmode=disable من الرابط أو "
        + "اضبط CA موثوقًا عبر PGSSL_ROOT_CERT_PEM أو PGSSL_ROOT_CERT.",
      );
    }
    return {
      mode: "disabled",
      ssl: false,
      warning:
        "تنبيه: sslmode=disable على مضيف بعيد خارج سياق الإنتاج — قناة غير مشفّرة "
        + "(تطوير/اختبار فقط). صنّف الهدف بDATABASE_ENVIRONMENT قبل أي استخدام جدي.",
    };
  }
  if (effectiveLocal) {
    return { mode: "disabled", ssl: false, warning: null };
  }

  const ca = trustedRootCa(options);
  if (sslmode === "no-verify" && (ca || isProductionTlsContext(options))) {
    throw new Error(
      "سياسة TLS للإنتاج (P0): sslmode=no-verify مرفوض في سياق الإنتاج أو عند تفعيل شهادة الجذر — "
      + "لا يُسمح بتجاوز التحقق من سلسلة الشهادة أو هوية الخادم.",
    );
  }

  if (ca) {
    return {
      mode: "verified",
      ssl: explicitServername
        ? { rejectUnauthorized: true, ca: [ca], servername: explicitServername }
        : { rejectUnauthorized: true, ca: [ca] },
      warning: null,
    };
  }

  if (sslmode === "verify-full" || sslmode === "verify-ca") {
    throw new Error(
      `sslmode=${sslmode} في رابط الاتصال يطلب التحقق من الشهادة، لكن لا PGSSL_ROOT_CERT_PEM ولا PGSSL_ROOT_CERT مضبوط. `
      + "لا يُتعطَّل التحقق حين يُطلب صراحةً — اضبط شهادة الجذر ثم أعد المحاولة.",
    );
  }

  return {
    mode: "encrypted-unverified",
    ssl: explicitServername
      ? { rejectUnauthorized: false, servername: explicitServername }
      : { rejectUnauthorized: false },
    warning:
      "تنبيه أمني (مخاطرة متبقية معلنة): اتصال PostgreSQL بعيد مشفَّر لكن بلا التحقق "
      + "من سلسلة الشهادة (rejectUnauthorized=false — قابل لانتحال الخادم داخل الشبكة). "
      + "لتفعيل التحقق الكامل اضبط PGSSL_ROOT_CERT_PEM أو PGSSL_ROOT_CERT بشهادة جذر تثق بها.",
  };
}

export function sslForConnection(
  connectionString: string,
  options?: TlsOptions,
): false | { rejectUnauthorized: boolean; ca?: string[]; servername?: string } {
  const decision = decideTls(connectionString, options);
  if (decision.warning) console.warn(`[db-tls] ${decision.warning}`);
  return decision.ssl;
}

export function pgTlsClientConfig(
  connectionString: string,
  options?: TlsOptions,
): {
  connectionString: string;
  ssl: TlsDecision["ssl"];
  mode: TlsDecision["mode"];
  warning: string | null;
} {
  const decision = decideTls(connectionString, options);
  return {
    connectionString: stripPgSslQueryParams(connectionString),
    ssl: decision.ssl,
    mode: decision.mode,
    warning: decision.warning,
  };
}
