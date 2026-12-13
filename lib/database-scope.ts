type RailwayEnvironment = Readonly<Record<string, string | undefined>>;

/** Reference and demonstration fixtures are confined to local test storage. */
export function allowLocalSeed(environment: RailwayEnvironment = process.env): boolean {
  if (environment.SKIP_SEED === "true" || environment.NODE_ENV === "production"
    || environment.RAILWAY_PROJECT_ID || environment.RAILWAY_SERVICE_ID || environment.RAILWAY_ENVIRONMENT) return false;
  if (environment.NODE_ENV !== "test" && environment.ENABLE_LOCAL_SEED !== "true") return false;
  if (environment.USE_LOCAL_DB === "true") return true;
  const connection = [environment.DATABASE_URL, environment.POSTGRES_URL, environment.POSTGRES_PRISMA_URL,
    environment.POSTGRES_URL_NON_POOLING].find(value => value?.trim());
  if (!connection) return false;
  try {
    const target = new URL(connection);
    return ["postgres:", "postgresql:"].includes(target.protocol)
      && ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)
      && ![...target.searchParams.keys()].some(key => ["host", "hostaddr", "service"].includes(key));
  } catch { return false; }
}
export function allowLocalDemoData(environment: RailwayEnvironment = process.env): boolean {
  return environment.USE_LOCAL_DB === "true" && allowLocalSeed(environment);
}

/** Recognize the disposable build database independently of its generated password. */
export function isCiPlaceholderDatabase(value: string, environment: RailwayEnvironment = process.env): boolean {
  try {
    const url = new URL(value);
    const isolatedHttpFixture = url.pathname === "/aqlan_sec_http"
      && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      && environment.CI === "false" && Boolean(environment.SECURITY_HTTP_TEST_SEED)
      && !environment.RAILWAY_PROJECT_ID && !environment.RAILWAY_SERVICE_ID
      && !environment.RAILWAY_ENVIRONMENT
      && ![...url.searchParams.keys()].some(key => ["host", "hostaddr", "service"].includes(key));
    return url.pathname === "/aqlan_center_ci" || (url.username === "ci" && !isolatedHttpFixture);
  } catch { return false; }
}

/**
 * Legacy Aqlan Center Mini Railway project ID — strictly BLOCKED on this trial branch
 * so this branch can never connect to Mini or production databases.
 */
export const AQLAN_CENTER_MINI_RAILWAY_PROJECT_ID =
  "7f3b5a7b-4508-4b7f-be3d-ad268fc5675a";

/**
 * Legacy Aqlan Center Mini logical database name — strictly BLOCKED on this trial branch.
 */
export const AQLAN_CENTER_MINI_DATABASE_NAME = "aqlan_center_mini_v2";

/** Default isolated logical database name for the OrthoCore trial environment. */
export const AQLAN_TRIAL_DEFAULT_DATABASE_NAME = "aqlan_center_trial";

const SAFE_PG_IDENTIFIER = /^[a-z][a-z0-9_]*$/;
const FORBIDDEN_TRIAL_DATABASE_NAMES = new Set([
  AQLAN_CENTER_MINI_DATABASE_NAME,
  "railway",
  "postgres",
  "aqlan_center_prod",
  "aqlan_center_production",
]);

export type DatabaseProjectScope =
  | "local"
  | "correct-project"
  | "wrong-project"
  | "unconfigured-project";

export function effectiveTrialProjectId(
  environment: RailwayEnvironment = process.env,
): string | null {
  const configured = environment.AQLAN_TRIAL_RAILWAY_PROJECT_ID?.trim();
  if (!configured) return null;
  if (configured === AQLAN_CENTER_MINI_RAILWAY_PROJECT_ID) return null;
  return configured;
}

export function effectiveTrialDatabaseName(
  environment: RailwayEnvironment = process.env,
): string {
  const configured = environment.AQLAN_TRIAL_DATABASE_NAME?.trim();
  const name = configured || AQLAN_TRIAL_DEFAULT_DATABASE_NAME;
  if (!SAFE_PG_IDENTIFIER.test(name)) {
    throw new Error("اسم قاعدة بيانات التجارب (AQLAN_TRIAL_DATABASE_NAME) غير صالح.");
  }
  if (FORBIDDEN_TRIAL_DATABASE_NAMES.has(name.toLowerCase())) {
    throw new Error(
      "تم رفض اسم قاعدة البيانات: لا يُسمح لفرع التجارب بالاتصال بقاعدة Mini أو القاعدة الافتراضية railway.",
    );
  }
  return name;
}

export function databaseProjectScope(
  environment: RailwayEnvironment = process.env,
): DatabaseProjectScope {
  const currentProjectId = environment.RAILWAY_PROJECT_ID?.trim();

  // Local development and CI do not have Railway's runtime identity. Their
  // DATABASE_URL is supplied explicitly and is allowed to point at a disposable
  // test database.
  if (!currentProjectId) return "local";

  // Never allow Mini's Railway project on this trial branch, even if misconfigured.
  if (currentProjectId === AQLAN_CENTER_MINI_RAILWAY_PROJECT_ID) {
    return "wrong-project";
  }

  const expectedTrialProjectId = effectiveTrialProjectId(environment);
  if (!expectedTrialProjectId) {
    return "unconfigured-project";
  }

  return currentProjectId === expectedTrialProjectId
    ? "correct-project"
    : "wrong-project";
}

export function assertCorrectDatabaseProject(
  environment: RailwayEnvironment = process.env,
): void {
  const scope = databaseProjectScope(environment);
  if (scope === "unconfigured-project") {
    throw new Error(
      "تم إيقاف الاتصال بقاعدة البيانات: يجب ضبط مشروع التجارب AQLAN_TRIAL_RAILWAY_PROJECT_ID وAQLAN_TRIAL_DATABASE_NAME صراحةً لتشغيل بيئة التجارب.",
    );
  }
  if (scope === "wrong-project") {
    throw new Error(
      "تم إيقاف الاتصال بقاعدة البيانات: هذا الفرع معزول لبيئة التجارب فقط وممنوع من الاتصال بمشروع Aqlan Center Mini أو أي مشروع آخر.",
    );
  }
}

function hasExplicitTrustedCa(environment: RailwayEnvironment): boolean {
  return Boolean(
    environment.PGSSL_ROOT_CERT_PEM?.trim()
    || environment.PGSSL_ROOT_CERT?.trim(),
  );
}

/**
 * node-postgres replaces an explicit `ssl` object when the connection URI itself
 * contains sslmode/sslcert/sslkey/sslrootcert. Inside the known Railway project,
 * once a trusted CA is configured, TLS policy must come from lib/db-tls.ts rather
 * than from URI query parameters. `sslmode=disable` is deliberately preserved so
 * the production TLS guard can reject it instead of silently stripping it.
 */
function removePgSslOverridesWhenUsingTrustedCa(
  target: URL,
  environment: RailwayEnvironment,
): void {
  if (!hasExplicitTrustedCa(environment)) return;

  const sslmode = target.searchParams.get("sslmode")?.toLowerCase();
  if (sslmode === "disable") return;

  target.searchParams.delete("sslmode");
  target.searchParams.delete("sslcert");
  target.searchParams.delete("sslkey");
  target.searchParams.delete("sslrootcert");
}

export function databaseUrlForProject(
  rawConnectionString: string,
  environment: RailwayEnvironment = process.env,
): string {
  if (databaseProjectScope(environment) === "local") {
    return rawConnectionString;
  }

  assertCorrectDatabaseProject(environment);
  const trialDbName = effectiveTrialDatabaseName(environment);
  const target = new URL(rawConnectionString);
  if (target.protocol !== "postgres:" && target.protocol !== "postgresql:") {
    throw new Error("رابط قاعدة البيانات ليس رابط PostgreSQL صالحًا.");
  }
  target.pathname = `/${trialDbName}`;
  removePgSslOverridesWhenUsingTrustedCa(target, environment);
  return target.toString();
}
