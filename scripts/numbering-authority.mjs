#!/usr/bin/env node
/**
 * أداة السجل الدائم المستقل لأرقام ملفات المرضى على قاعدة نظيفة ومعزولة (numbering_authority / numbering_bridge).
 *
 * مبادئ السلامة الصارمة:
 *  - لا تعمل هذه الأداة تلقائيًا أبدًا أثناء إقلاع التطبيق (`ensureSchema`) ولا تغيّر الهجرات التاريخية (0001..0107).
 *  - لا ترفع قفل قاعدة Studio المحجوزة بهجرة 0104 (ترفض `install-clinic-bridge` إذا كان قفل Studio قائمًا).
 *  - أوامر التهيئة المحلية (`provision-local`, `install-clinic-bridge`, `rollback-clinic-bridge`)
 *    ترفض أي اتصال غير محلي (Loopback فقط) وأي مؤشرات Railway أو إنتاج.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;

const AUTHORITY_SCHEMA_PATH = fileURLToPath(
  new URL("../schema/numbering-authority.sql", import.meta.url),
);
const ALLOCATOR_SQL_PATH = fileURLToPath(
  new URL("../lib/restore/staging-numbering-bridge-allocator.sql", import.meta.url),
);

const LINEAGE_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const PG_ROLE_ID_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const PG_RESERVED_ROLES = new Set([
  "public",
  "none",
  "current_user",
  "session_user",
  "current_role",
  "user",
]);

export function isValidPgRoleIdentifier(value) {
  return (
    typeof value === "string" &&
    PG_ROLE_ID_RE.test(value) &&
    !PG_RESERVED_ROLES.has(value) &&
    !value.startsWith("pg_")
  );
}

export function quotePgIdent(identifier) {
  if (!isValidPgRoleIdentifier(identifier)) {
    throw new Error(`معرّف دور PostgreSQL غير صالح: ${String(identifier)}`);
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

function isLoopbackOnlyUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = (parsed.hostname || "").toLowerCase();
    const socketHost = parsed.searchParams.get("host") || "";
    if (host.includes(".rlwy.net") || host.includes(".railway.internal")) {
      return false;
    }
    if (socketHost.startsWith("/")) return true;
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    const emptyHostMatch = /^postgres(?:ql)?:\/\/(?:[^/?#@]*@)?(\/.*)$/i.exec(rawUrl);
    if (!emptyHostMatch) return false;
    try {
      const parsed = new URL(`postgresql://localhost${emptyHostMatch[1]}`);
      return (parsed.searchParams.get("host") || "").startsWith("/");
    } catch {
      return false;
    }
  }
}

function assertNoProductionMarkers(env) {
  if (
    env.DATABASE_ENVIRONMENT === "production" ||
    env.RAILWAY_PROJECT_ID ||
    env.RAILWAY_ENVIRONMENT_ID
  ) {
    throw new Error("رفض أمان: لا يُسمح بتشغيل أوامر تهيئة الترقيم المعزولة في سياق الإنتاج أو Railway.");
  }
}

const DBLINK_SSL_MODES = new Set(["disable", "prefer", "require", "verify-ca", "verify-full"]);

function sslModeFromUrl(rawUrl) {
  const match = /[?&]sslmode=([a-z-]+)/i.exec(rawUrl);
  return match ? match[1].toLowerCase() : null;
}

function readTrustedRootCa(env = process.env) {
  const inline = (env.PGSSL_ROOT_CERT_PEM || "").trim();
  if (inline) {
    if (
      !inline.startsWith("-----BEGIN CERTIFICATE-----") ||
      !inline.endsWith("-----END CERTIFICATE-----")
    ) {
      throw new Error(
        "PGSSL_ROOT_CERT_PEM مضبوط لكن محتواه ليس شهادة PEM صالحة — التحقق الكامل لن يُخفَّض بصمت.",
      );
    }
    return `${inline}\n`;
  }
  const certPath = (env.PGSSL_ROOT_CERT || "").trim();
  if (!certPath) return null;
  try {
    return readFileSync(certPath, "utf8");
  } catch (error) {
    throw new Error(
      `PGSSL_ROOT_CERT مضبوط إلى «${certPath}» لكن تعذّرت قراءته (${error instanceof Error ? error.message : "خطأ غير معروف"}).`,
    );
  }
}

export function sslConfigFor(rawUrl, env = process.env) {
  const sslmode = sslModeFromUrl(rawUrl);
  if (sslmode === "disable") {
    if (isLoopbackOnlyUrl(rawUrl)) return false;
    const isProd =
      env.NODE_ENV === "production" ||
      env.DATABASE_ENVIRONMENT === "production" ||
      Boolean(env.RAILWAY_PROJECT_ID) ||
      Boolean(env.RAILWAY_ENVIRONMENT_ID);
    if (isProd) {
      throw new Error("رفض أمان TLS: sslmode=disable على مضيف بعيد في بيئة إنتاج أو Railway مرفوض.");
    }
    return false;
  }
  if (isLoopbackOnlyUrl(rawUrl)) return false;

  const ca = readTrustedRootCa(env);
  if (ca) {
    return { rejectUnauthorized: true, ca: [ca] };
  }
  if (sslmode === "verify-full" || sslmode === "verify-ca") {
    throw new Error(
      `sslmode=${sslmode} يطلب التحقق من الشهادة، لكن PGSSL_ROOT_CERT_PEM و PGSSL_ROOT_CERT غير مضبوطين.`,
    );
  }
  return { rejectUnauthorized: false };
}

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[arg.slice(2)] = next;
          i += 1;
        } else {
          flags[arg.slice(2)] = "true";
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { command: positional[0] ?? "help", flags };
}

async function withClient(connectionString, work) {
  const client = new Client({
    connectionString,
    ssl: sslConfigFor(connectionString),
    connectionTimeoutMillis: 5000,
    statement_timeout: 20000,
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

export function buildDblinkBridgeSql({ host, port, database, lineage, generation, sslmode }) {
  if (!LINEAGE_ID_RE.test(String(lineage || "")) || !LINEAGE_ID_RE.test(String(generation || ""))) {
    throw new Error("معرّفا السلالة والجيل غير صالحين لجسر الترقيم.");
  }
  const esc = (val) => String(val).replaceAll("'", "''");
  if (sslmode !== undefined && sslmode !== null && sslmode !== "") {
    if (!DBLINK_SSL_MODES.has(sslmode)) {
      throw new Error(`وضع TLS غير صالح لجسر dblink: ${String(sslmode)}`);
    }
  }
  const serverOptions = [
    `host '${esc(host)}'`,
    `port '${esc(port)}'`,
    `dbname '${esc(database)}'`,
    `connect_timeout '3'`,
    `options '-csearch_path=pg_catalog -cstatement_timeout=10000 -clock_timeout=5000'`,
  ];
  if (sslmode) {
    serverOptions.push(`sslmode '${esc(sslmode)}'`);
  }
  return `
    CREATE SCHEMA IF NOT EXISTS numbering_transport;
    CREATE SCHEMA IF NOT EXISTS numbering_bridge;
    CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA numbering_transport;
    REVOKE ALL ON SCHEMA numbering_transport, numbering_bridge FROM PUBLIC;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA numbering_transport FROM PUBLIC;
    REVOKE ALL ON FOREIGN DATA WRAPPER dblink_fdw FROM PUBLIC;
    DROP SERVER IF EXISTS numbering_reservation_ledger CASCADE;
    CREATE SERVER numbering_reservation_ledger FOREIGN DATA WRAPPER dblink_fdw
      OPTIONS (
        ${serverOptions.join(",\n        ")}
      );
    REVOKE ALL ON FOREIGN SERVER numbering_reservation_ledger FROM PUBLIC;
    GRANT USAGE ON FOREIGN SERVER numbering_reservation_ledger TO recovery_numbering_bridge;
    GRANT USAGE ON SCHEMA numbering_transport, numbering_bridge TO recovery_numbering_bridge;
    GRANT EXECUTE ON FUNCTION numbering_transport.dblink(text, text) TO recovery_numbering_bridge;

    CREATE OR REPLACE FUNCTION numbering_transport.call_ledger(sql_query text)
      RETURNS TABLE(p text, n bigint)
    LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $ledger$
      SELECT r.p, r.n
        FROM numbering_transport.dblink('numbering_reservation_ledger', $1) AS r(p text, n bigint);
    $ledger$;
    ALTER FUNCTION numbering_transport.call_ledger(text) OWNER TO recovery_numbering_bridge;
    REVOKE ALL ON FUNCTION numbering_transport.call_ledger(text) FROM PUBLIC, recovery_app;
    GRANT EXECUTE ON FUNCTION numbering_transport.call_ledger(text) TO recovery_numbering_bridge;

    CREATE OR REPLACE FUNCTION numbering_bridge.active_choice()
      RETURNS TABLE(active_prefix text, active_first bigint)
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
    BEGIN
      SELECT r.p, r.n INTO STRICT active_prefix, active_first
        FROM numbering_transport.call_ledger(
          format('SELECT * FROM numbering_authority.active_choice(%L::text, %L::text)', '${esc(lineage)}', '${esc(generation)}')
        ) AS r;
      IF active_prefix IS NULL OR active_prefix COLLATE "C" !~ '^[A-Z]{1,6}$'
         OR active_first IS NULL
         OR active_first NOT BETWEEN (CASE WHEN active_prefix = 'P' THEN 7000 ELSE 1 END)
                                 AND repeat('9', 19 - length(active_prefix))::bigint THEN
        RAISE EXCEPTION 'Invalid independent numbering choice' USING ERRCODE = '55000';
      END IF;
      RETURN NEXT;
    END;
    $body$;

    CREATE OR REPLACE FUNCTION numbering_bridge.next_available(requested_prefix text) RETURNS bigint
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
    DECLARE
      confirmed text;
      next_number bigint;
      max_plus_one numeric;
    BEGIN
      IF requested_prefix IS NULL OR requested_prefix COLLATE "C" !~ '^[A-Z]{1,6}$' THEN
        RAISE EXCEPTION 'Invalid reservation prefix' USING ERRCODE = '22003';
      END IF;
      SELECT r.p, r.n INTO STRICT confirmed, next_number
        FROM numbering_transport.call_ledger(
          format('SELECT * FROM numbering_authority.next_available(%L::text, %L::text, %L::text)', '${esc(lineage)}', '${esc(generation)}', requested_prefix)
        ) AS r;
      max_plus_one := repeat('9', 19 - length(requested_prefix))::numeric + 1;
      IF confirmed IS NULL OR confirmed COLLATE "C" IS DISTINCT FROM requested_prefix
         OR next_number IS NULL
         OR next_number::numeric NOT BETWEEN (CASE WHEN confirmed = 'P' THEN 7000 ELSE 1 END)::numeric AND max_plus_one THEN
        RAISE EXCEPTION 'Invalid independent next number' USING ERRCODE = '55000';
      END IF;
      RETURN next_number;
    END;
    $body$;

    CREATE OR REPLACE FUNCTION numbering_bridge.select_prefix(requested_prefix text, requested_first bigint) RETURNS text
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
    DECLARE
      confirmed text;
      confirmed_first bigint;
      local_matches boolean := false;
    BEGIN
      IF requested_prefix = 'P' THEN
        SELECT EXISTS (
          SELECT FROM public.patient_numbering_policy p
           WHERE p.singleton AND coalesce(p.prefix, 'P') COLLATE "C" = 'P' AND p.minimum_next = requested_first
        ) INTO STRICT local_matches;
      ELSE
        SELECT EXISTS (
          SELECT FROM public.patient_numbering_policy p
          JOIN public.patient_number_series s ON s.prefix COLLATE "C" = p.prefix COLLATE "C"
           WHERE p.singleton
             AND p.prefix COLLATE "C" = requested_prefix
             AND s.starting_number = requested_first
        ) INTO STRICT local_matches;
      END IF;
      IF NOT local_matches THEN
        RAISE EXCEPTION 'Expected a corresponding local settings change' USING ERRCODE = '55000';
      END IF;
      SELECT r.p, r.n INTO STRICT confirmed, confirmed_first
        FROM numbering_transport.call_ledger(
          format('SELECT * FROM numbering_authority.select_prefix(%L::text, %L::text, %L::text, %L::bigint)', '${esc(lineage)}', '${esc(generation)}', requested_prefix, requested_first)
        ) AS r;
      IF confirmed IS NULL OR confirmed COLLATE "C" IS DISTINCT FROM requested_prefix
         OR confirmed_first IS NULL OR confirmed_first IS DISTINCT FROM requested_first THEN
        RAISE EXCEPTION 'Unconfirmed independent choice' USING ERRCODE = '55000';
      END IF;
      RETURN confirmed;
    END;
    $body$;

    CREATE OR REPLACE FUNCTION numbering_bridge.committed_consumed(requested_prefix text) RETURNS bigint
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
    DECLARE
      high bigint;
      ambiguous boolean;
      too_large boolean;
      prefix_max bigint;
    BEGIN
      IF requested_prefix IS NULL OR requested_prefix COLLATE "C" !~ '^[A-Z]{1,6}$' THEN
        RAISE EXCEPTION 'Invalid numbering series' USING ERRCODE = '22023';
      END IF;
      prefix_max := repeat('9', 19 - length(requested_prefix))::bigint;
      WITH identifiers AS (
        SELECT patient_number FROM public.patients
        UNION ALL SELECT patient_number FROM public.retired_patient_numbers
      ), projected AS (
        SELECT public.aqlan_managed_canonical_prefix(patient_number) AS series,
               ltrim(regexp_replace(patient_number, '[^0-9]', '', 'g'), '0') AS digits,
               patient_number
        FROM identifiers
      )
      SELECT coalesce(max(CASE WHEN length(digits) BETWEEN 1 AND 18 THEN digits::bigint END), 0),
        coalesce(bool_or(series IS NULL AND
          (requested_prefix <> 'P' OR octet_length(patient_number) <> length(patient_number))), false),
        coalesce(bool_or(length(digits) > 18 OR (series = requested_prefix AND length(digits) BETWEEN 1 AND 18 AND digits::bigint > prefix_max)), false)
        INTO high, ambiguous, too_large
        FROM projected WHERE series = requested_prefix OR series IS NULL;
      IF ambiguous THEN RAISE EXCEPTION 'Unreconciled historical patient number' USING ERRCODE = '55000'; END IF;
      IF too_large THEN RAISE EXCEPTION 'Historical number exceeds authority range' USING ERRCODE = '2200H'; END IF;
      RETURN high;
    END;
    $body$;

    CREATE OR REPLACE FUNCTION numbering_bridge.reserve(requested_prefix text, last_consumed bigint, pending_next bigint)
      RETURNS TABLE(confirmed_prefix text, reserved_number bigint)
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
    DECLARE
      local_prefix text;
      local_first bigint;
      prefix_max bigint;
      effective_consumed bigint;
    BEGIN
      SELECT coalesce(p.prefix, 'P'), coalesce(p.minimum_next, 7000)
        INTO local_prefix, local_first
        FROM public.patient_numbering_policy p WHERE p.singleton;
      IF NOT FOUND THEN local_prefix := 'P'; local_first := 7000; END IF;
      IF local_prefix COLLATE "C" IS DISTINCT FROM requested_prefix THEN
        RAISE EXCEPTION 'Unexpected local numbering choice' USING ERRCODE = '55000';
      END IF;
      IF local_prefix <> 'P' THEN
        SELECT s.starting_number INTO local_first
          FROM public.patient_number_series s
         WHERE s.prefix COLLATE "C" = local_prefix;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'missing patient number series' USING ERRCODE = '55000';
        END IF;
      END IF;
      IF last_consumed IS NULL OR last_consumed < 0 OR pending_next IS NULL OR pending_next <= last_consumed THEN
        RAISE EXCEPTION 'Outside the reservation range' USING ERRCODE = '22003';
      END IF;
      prefix_max := repeat('9', 19 - length(requested_prefix))::bigint;
      IF requested_prefix = 'P' THEN
        effective_consumed := LEAST(last_consumed, numbering_bridge.committed_consumed('P'));
      ELSE
        effective_consumed := LEAST(last_consumed, numbering_bridge.committed_consumed(requested_prefix));
      END IF;
      SELECT r.p, r.n INTO STRICT confirmed_prefix, reserved_number
        FROM numbering_transport.call_ledger(
          format(
            'SELECT * FROM numbering_authority.reserve_patient_number(%L::text, %L::text, %L::text, %L::bigint, %L::bigint, %L::bigint) WHERE current_setting(''synchronous_commit'') = ''on''',
            '${esc(lineage)}', '${esc(generation)}', requested_prefix, local_first, effective_consumed, pending_next
          )
        ) AS r;
      IF confirmed_prefix IS NULL OR confirmed_prefix COLLATE "C" IS DISTINCT FROM requested_prefix
         OR reserved_number IS NULL OR pending_next IS NULL OR reserved_number < pending_next
         OR reserved_number NOT BETWEEN (CASE WHEN confirmed_prefix = 'P' THEN 7000 ELSE 1 END) AND prefix_max THEN
        RAISE EXCEPTION 'Unconfirmed independent reservation' USING ERRCODE = '55000';
      END IF;
      RETURN NEXT;
    END;
    $body$;

    ALTER FUNCTION numbering_bridge.active_choice() OWNER TO recovery_numbering_bridge;
    ALTER FUNCTION numbering_bridge.next_available(text) OWNER TO recovery_numbering_bridge;
    ALTER FUNCTION numbering_bridge.select_prefix(text, bigint) OWNER TO recovery_numbering_bridge;
    ALTER FUNCTION numbering_bridge.committed_consumed(text) OWNER TO recovery_numbering_bridge;
    ALTER FUNCTION numbering_bridge.reserve(text, bigint, bigint) OWNER TO recovery_numbering_bridge;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA numbering_bridge FROM PUBLIC;
    GRANT USAGE ON SCHEMA numbering_bridge TO recovery_app;
    GRANT EXECUTE ON FUNCTION
      numbering_bridge.active_choice(),
      numbering_bridge.next_available(text),
      numbering_bridge.select_prefix(text, bigint),
      numbering_bridge.committed_consumed(text)
    TO recovery_app;
  `;
}

async function runProvisionLocal(flags) {
  assertNoProductionMarkers(process.env);
  const bootstrapUrl = String(flags["bootstrap-url"] || process.env.NUMBERING_AUTHORITY_BOOTSTRAP_URL || "").trim();
  if (!bootstrapUrl || !isLoopbackOnlyUrl(bootstrapUrl)) {
    throw new Error("أمر provision-local يتطلّب رابط قاعدة محلية فارغة على Loopback فقط (--bootstrap-url).");
  }
  const lineage = String(flags.lineage || "").trim();
  const generation = String(flags.generation || "").trim();
  const initialWatermark = BigInt(flags["initial-p-watermark"] ?? "0");
  const firstNumber = BigInt(flags["first-number"] ?? "7000");
  const completeCustomHistory = flags["complete-custom-history"] !== "false";

  if (!LINEAGE_ID_RE.test(lineage) || !LINEAGE_ID_RE.test(generation)) {
    throw new Error("معرّفات --lineage و --generation يجب أن تتكوّن من 16 إلى 128 خانة [A-Za-z0-9_-].");
  }

  const suffix = randomBytes(6).toString("hex");
  const operatorRole = flags["operator-role"] || `numbering_op_${suffix}`;
  const reserverRole = flags["reserver-role"] || `numbering_res_${suffix}`;
  if (
    !isValidPgRoleIdentifier(operatorRole) ||
    !isValidPgRoleIdentifier(reserverRole) ||
    operatorRole === reserverRole
  ) {
    throw new Error("أسماء أدوار السجل المستقل غير صالحة.");
  }
  const quotedOperator = quotePgIdent(operatorRole);
  const quotedReserver = quotePgIdent(reserverRole);
  const operatorPass = randomBytes(24).toString("hex");
  const reserverPass = randomBytes(24).toString("hex");
  const schemaSql = await readFile(AUTHORITY_SCHEMA_PATH, "utf8");

  await withClient(bootstrapUrl, async (client) => {
    const {
      rows: [check],
    } = await client.query(`
      SELECT
        current_database() AS current_db,
        (SELECT count(*)::int
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')) AS public_tables,
        pg_catalog.to_regnamespace('numbering_authority') IS NOT NULL AS has_authority
    `);
    if (check.public_tables > 0) {
      throw new Error("قاعدة السجل المستقل يجب أن تكون فارغة ومنفصلة تمامًا عن جداول العيادة (public).");
    }
    if (!check.has_authority) {
      await client.query(schemaSql);
    }
    const quotedDb = `"${String(check.current_db).replaceAll('"', '""')}"`;
    await client.query(
      `CREATE ROLE ${quotedOperator} LOGIN PASSWORD '${operatorPass}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS IN ROLE numbering_operator`,
    );
    await client.query(
      `CREATE ROLE ${quotedReserver} LOGIN PASSWORD '${reserverPass}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS IN ROLE numbering_reserver`,
    );
    await client.query(`ALTER ROLE ${quotedReserver} SET synchronous_commit = on`);
    await client.query(`GRANT CONNECT ON DATABASE ${quotedDb} TO ${quotedOperator}, ${quotedReserver}`);
  });

  const buildRoleUrl = (username, password) => {
    const parsed = new URL(bootstrapUrl);
    parsed.username = username;
    parsed.password = password;
    return parsed.toString();
  };

  const operatorUrl = buildRoleUrl(operatorRole, operatorPass);
  const reserverUrl = buildRoleUrl(reserverRole, reserverPass);

  await withClient(operatorUrl, async (opClient) => {
    await opClient.query(
      "SELECT numbering_authority.enroll_lineage($1, $2, $3::bigint, $4::bigint, $5)",
      [lineage, generation, initialWatermark.toString(), firstNumber.toString(), completeCustomHistory],
    );
  });

  const result = {
    ok: true,
    lineage,
    generation,
    operatorUrl,
    reserverUrl,
    operatorRole,
    reserverRole,
  };
  if (flags.json === "true") {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    console.log("✓ جُهِّزت قاعدة السجل الدائم المستقل لأرقام المرضى بنجاح.");
  }
}

async function runInstallClinicBridge(flags) {
  assertNoProductionMarkers(process.env);
  const clinicUrl = String(flags["clinic-url"] || "").trim();
  const reserverUrl = String(flags["reserver-url"] || "").trim();
  const lineage = String(flags.lineage || "").trim();
  const generation = String(flags.generation || "").trim();

  if (!clinicUrl || !isLoopbackOnlyUrl(clinicUrl) || !reserverUrl || !isLoopbackOnlyUrl(reserverUrl)) {
    throw new Error("أمر install-clinic-bridge مخصّص لقواعد الفحص المحلية المعزولة (Loopback فقط).");
  }
  if (!LINEAGE_ID_RE.test(lineage) || !LINEAGE_ID_RE.test(generation)) {
    throw new Error("مرّر --lineage و --generation صالحين.");
  }

  const parsedReserver = new URL(reserverUrl);
  const authHost = parsedReserver.hostname || "127.0.0.1";
  const authPort = parsedReserver.port || "5432";
  const authDb = parsedReserver.pathname.replace(/^\//, "");
  const authUser = decodeURIComponent(parsedReserver.username);
  const authPass = decodeURIComponent(parsedReserver.password);
  const reserverSslMode = sslModeFromUrl(reserverUrl) ?? undefined;
  const syncChoiceFromAuthority = flags["sync-choice-from-authority"] === "true";

  if (!isValidPgRoleIdentifier(authUser) || !authPass) {
    throw new Error("بيانات اعتماد دور الحجز في --reserver-url غير صالحة.");
  }
  if (new URL(clinicUrl).pathname.replace(/^\//, "") === authDb && new URL(clinicUrl).port === authPort) {
    throw new Error("يجب أن تكون قاعدة السجل المستقل منفصلة عن قاعدة العيادة.");
  }

  const allocatorSql = await readFile(ALLOCATOR_SQL_PATH, "utf8");

  await withClient(clinicUrl, async (client) => {
    const {
      rows: [ext],
    } = await client.query(`
      SELECT
        EXISTS (SELECT 1 FROM pg_catalog.pg_available_extensions WHERE name = 'dblink') AS has_dblink,
        pg_catalog.to_regclass('public.patient_numbering_policy') IS NOT NULL AS has_policy,
        pg_catalog.to_regclass('public.patient_number_series') IS NOT NULL AS has_series,
        pg_catalog.to_regclass('public.patient_number_writer') IS NOT NULL AS has_writer,
        pg_catalog.to_regclass('public.retired_patient_numbers') IS NOT NULL AS has_retired,
        current_user AS app_user,
        coalesce((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false) AS app_is_super
    `);
    if (!ext.has_dblink) {
      throw new Error("إضافة PostgreSQL dblink مطلوبة لربط الجسر المستقل في قاعدة العيادة.");
    }
    if (!ext.has_policy || !ext.has_series || !ext.has_writer || !ext.has_retired) {
      throw new Error("يلزم تشغيل الهجرات المعتمدة (0001..0107) على قاعدة التجربة أولًا قبل تثبيت جسر الترقيم.");
    }

    const appUser = ext.app_user;
    const appIsSuper = Boolean(ext.app_is_super);
    if (!isValidPgRoleIdentifier(appUser)) {
      throw new Error("مستخدم اتصال قاعدة العيادة غير متوافق مع تهيئة الجسر.");
    }
    const quotedAppUser = quotePgIdent(appUser);

    await client.query("BEGIN");
    try {
      // Never lift the Studio 0104 hold on upgraded Studio installations.
      const { rows: [writerRow] } = await client.query(`
        SELECT state, instance_id::text AS instance_id, archive_writer::text AS archive_writer
          FROM public.patient_number_writer
         WHERE singleton
         FOR UPDATE
      `);
      if (writerRow && writerRow.state !== "active") {
        throw Object.assign(
          new Error("قاعدة البيانات محجوزة بحالة وقف الترقيم (0104/استعادة)؛ هذا الجسر مخصّص للقاعدة التجريبية النظيفة فقط ولا يرفع قفل Studio."),
          { code: "55000" },
        );
      }

      await client.query(`
        DO $roles$
        BEGIN
          IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'recovery_numbering_bridge') THEN
            CREATE ROLE recovery_numbering_bridge NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
          END IF;
          IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'recovery_app') THEN
            CREATE ROLE recovery_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
          END IF;
        END;
        $roles$;
        GRANT recovery_app TO ${quotedAppUser};
      `);
      await client.query("LOCK TABLE public.patients IN ACCESS EXCLUSIVE MODE");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('patient_import'))");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('patient_numbering'))");

      // Establish canonical prefix helper BEFORE bridge functions call it.
      await client.query(`
        CREATE OR REPLACE FUNCTION public.aqlan_managed_canonical_prefix(stored text) RETURNS text
        LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
        AS $body$
          SELECT CASE WHEN octet_length(stored) <= 20
                       AND stored COLLATE "C" ~ '^[A-Z]{1,6}-([0-9]{5}|[1-9][0-9]{5,17})$'
                       AND split_part(stored, '-', 2) <> '00000'
                      THEN split_part(stored, '-', 1) END;
        $body$;
      `);

      await client.query(
        buildDblinkBridgeSql({
          host: authHost,
          port: authPort,
          database: authDb,
          lineage,
          generation,
          sslmode: reserverSslMode,
        }),
      );
      await client.query("SELECT set_config('aqlan.reserver_password', $1, true)", [authPass]);
      await client.query(`
        DO $mapping$
        BEGIN
          EXECUTE format(
            'CREATE USER MAPPING FOR recovery_numbering_bridge SERVER numbering_reservation_ledger OPTIONS (user %L, password %L)',
            '${authUser.replaceAll("'", "''")}',
            current_setting('aqlan.reserver_password')
          );
        END;
        $mapping$;
      `);

      await client.query("SAVEPOINT aqlan_dblink_auth_probe");
      try {
        await client.query("SET LOCAL ROLE recovery_numbering_bridge");
        await client.query(
          `SELECT * FROM numbering_transport.call_ledger($sql$SELECT 'OK'::text, 1::bigint$sql$)`,
        );
        await client.query("RESET ROLE");
        await client.query("RELEASE SAVEPOINT aqlan_dblink_auth_probe");
      } catch (probeErr) {
        await client.query("ROLLBACK TO SAVEPOINT aqlan_dblink_auth_probe");
        await client.query("RESET ROLE");
        if (probeErr && probeErr.code === "2F003" && appIsSuper) {
          await client.query("SELECT set_config('aqlan.reserver_password', $1, true)", [authPass]);
          await client.query(`
            DO $mapping_super$
            BEGIN
              EXECUTE format(
                'CREATE USER MAPPING FOR %I SERVER numbering_reservation_ledger OPTIONS (user %L, password %L)',
                '${appUser.replaceAll("'", "''")}',
                '${authUser.replaceAll("'", "''")}',
                current_setting('aqlan.reserver_password')
              );
            END;
            $mapping_super$;
            ALTER FUNCTION numbering_transport.call_ledger(text) OWNER TO ${quotedAppUser};
            GRANT USAGE ON FOREIGN SERVER numbering_reservation_ledger TO ${quotedAppUser};
            REVOKE ALL ON FUNCTION numbering_transport.call_ledger(text) FROM PUBLIC, recovery_app;
            GRANT EXECUTE ON FUNCTION numbering_transport.call_ledger(text) TO recovery_numbering_bridge;
          `);
          await client.query("SET LOCAL ROLE recovery_numbering_bridge");
          const {
            rows: [verified],
          } = await client.query(`
            SELECT p = 'OK' AND n = 1 AS ok
              FROM numbering_transport.call_ledger(
                $sql$SELECT CASE WHEN session_user = '${authUser.replaceAll("'", "''")}' THEN 'OK' ELSE session_user END::text, 1::bigint$sql$
              )
          `);
          await client.query("RESET ROLE");
          await client.query("RELEASE SAVEPOINT aqlan_dblink_auth_probe");
          if (!verified?.ok) {
            throw new Error("تعذّر التحقق من هوية دور الحجز المستقل عبر الجسر المحلي.");
          }
        } else {
          throw probeErr;
        }
      }

      await client.query(`
        ALTER FUNCTION public.aqlan_managed_canonical_prefix(text) OWNER TO recovery_numbering_bridge;
        GRANT EXECUTE ON FUNCTION public.aqlan_managed_canonical_prefix(text) TO recovery_app, recovery_numbering_bridge, ${quotedAppUser};
        GRANT USAGE ON SCHEMA public TO recovery_numbering_bridge;
        GRANT SELECT, INSERT, UPDATE ON public.patients TO recovery_numbering_bridge;
        GRANT SELECT, INSERT, UPDATE ON public.patient_number_series TO recovery_numbering_bridge;
        GRANT SELECT ON public.retired_patient_numbers, public.patient_numbering_policy, public.patient_number_writer TO recovery_numbering_bridge;
        GRANT SELECT, UPDATE ON SEQUENCE public.patient_number_seq TO recovery_numbering_bridge;
        GRANT EXECUTE ON FUNCTION public.aqlan_assert_number_writer() TO recovery_numbering_bridge;
      `);

      const {
        rows: [binding],
      } = await client.query(`
        SELECT chosen.active_prefix,
               chosen.active_first::text AS active_first,
               (
                 chosen.active_prefix COLLATE "C" = coalesce(p.prefix, 'P')
                 AND (
                   (chosen.active_prefix = 'P' AND chosen.active_first = coalesce(p.minimum_next, 7000))
                   OR (
                     chosen.active_prefix <> 'P'
                     AND EXISTS (
                       SELECT 1 FROM public.patient_number_series s
                        WHERE s.prefix COLLATE "C" = chosen.active_prefix
                          AND s.starting_number = chosen.active_first
                     )
                   )
                 )
               ) AS matches
          FROM numbering_bridge.active_choice() chosen
          LEFT JOIN public.patient_numbering_policy p ON p.singleton
      `);

      if (!binding?.matches) {
        if (!syncChoiceFromAuthority) {
          throw Object.assign(new Error("إعدادات الترقيم المحلية تختلف عن اختيار السجل الدائم المستقل."), {
            code: "55000",
          });
        }
        const {
          rows: [preCoverage],
        } = await client.query(`
          SELECT
            numbering_bridge.next_available('P') > numbering_bridge.committed_consumed('P') AS p_rows_covered,
            numbering_bridge.next_available(chosen.active_prefix) > numbering_bridge.committed_consumed(chosen.active_prefix) AS active_rows_covered,
            (numbering_bridge.next_available('P') - 1)::text AS p_reserved_through,
            (numbering_bridge.next_available(chosen.active_prefix) - 1)::text AS active_reserved_through
          FROM numbering_bridge.active_choice() chosen
        `);
        if (!preCoverage?.p_rows_covered || !preCoverage?.active_rows_covered) {
          throw Object.assign(new Error("السجل الدائم المستقل متأخر عن أعلى رقم صادر محليًا عند مزامنة الاختيار."), {
            code: "55000",
          });
        }

        const pReserved = BigInt(preCoverage.p_reserved_through);
        if (pReserved >= 1n) {
          await client.query(
            `SELECT pg_catalog.setval('public.patient_number_seq'::regclass, greatest(last_value, $1::bigint), true)
               FROM public.patient_number_seq`,
            [pReserved.toString()],
          );
        }

        if (binding.active_prefix !== "P") {
          const activeReserved = BigInt(preCoverage.active_reserved_through);
          await client.query(
            `INSERT INTO public.patient_number_series (prefix, starting_number, last_issued)
             VALUES ($1, $2::bigint, $3::bigint)
             ON CONFLICT (prefix) DO UPDATE
               SET starting_number = greatest(public.patient_number_series.starting_number, EXCLUDED.starting_number),
                   last_issued = greatest(public.patient_number_series.last_issued, EXCLUDED.last_issued)`,
            [binding.active_prefix, binding.active_first, activeReserved.toString()],
          );
          await client.query(
            `INSERT INTO public.patient_numbering_policy (singleton, minimum_next, version, prefix)
             VALUES (true, 7000, 2, $1)
             ON CONFLICT (singleton) DO UPDATE
               SET prefix = EXCLUDED.prefix,
                   version = public.patient_numbering_policy.version + 1`,
            [binding.active_prefix],
          );
        } else {
          await client.query(
            `INSERT INTO public.patient_numbering_policy (singleton, minimum_next, version, prefix)
             VALUES (true, $1::bigint, 2, 'P')
             ON CONFLICT (singleton) DO UPDATE
               SET prefix = 'P',
                   minimum_next = CASE
                     WHEN public.patient_numbering_policy.prefix = 'P'
                       THEN greatest(public.patient_numbering_policy.minimum_next + 1, $1::bigint)
                     ELSE greatest(public.patient_numbering_policy.minimum_next, $1::bigint)
                   END,
                   version = public.patient_numbering_policy.version + 1`,
            [binding.active_first],
          );
        }
      } else if (syncChoiceFromAuthority) {
        const {
          rows: [syncMarks],
        } = await client.query(`
          SELECT
            (numbering_bridge.next_available('P') - 1)::text AS p_reserved_through,
            chosen.active_prefix,
            chosen.active_first::text AS active_first,
            (numbering_bridge.next_available(chosen.active_prefix) - 1)::text AS active_reserved_through
          FROM numbering_bridge.active_choice() chosen
        `);
        if (BigInt(syncMarks.p_reserved_through) >= 1n) {
          await client.query(
            `SELECT pg_catalog.setval('public.patient_number_seq'::regclass, greatest(last_value, $1::bigint), true)
               FROM public.patient_number_seq`,
            [syncMarks.p_reserved_through],
          );
        }
        if (syncMarks.active_prefix !== "P") {
          await client.query(
            `UPDATE public.patient_number_series
                SET last_issued = greatest(last_issued, $2::bigint)
              WHERE prefix COLLATE "C" = $1`,
            [syncMarks.active_prefix, syncMarks.active_reserved_through],
          );
        }
      }

      await client.query(allocatorSql);
      await client.query(`
        ALTER FUNCTION public.aqlan_allocate_patient_number() OWNER TO recovery_numbering_bridge;
        REVOKE ALL ON FUNCTION public.aqlan_allocate_patient_number() FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.aqlan_allocate_patient_number() TO recovery_app, ${quotedAppUser};
        GRANT USAGE ON SCHEMA numbering_bridge TO ${quotedAppUser};
        GRANT EXECUTE ON FUNCTION
          numbering_bridge.active_choice(),
          numbering_bridge.next_available(text),
          numbering_bridge.select_prefix(text, bigint),
          numbering_bridge.committed_consumed(text),
          numbering_bridge.local_consumed(text)
        TO ${quotedAppUser};
      `);

      const {
        rows: [coverage],
      } = await client.query(`
        SELECT
          numbering_bridge.next_available('P') > numbering_bridge.committed_consumed('P') AS p_rows_covered,
          numbering_bridge.next_available(chosen.active_prefix) > numbering_bridge.committed_consumed(chosen.active_prefix)
            AND (
              chosen.active_prefix = 'P'
              OR numbering_bridge.next_available(chosen.active_prefix) > numbering_bridge.local_consumed(chosen.active_prefix)
            ) AS active_covered,
          chosen.active_prefix AS active_prefix
        FROM numbering_bridge.active_choice() chosen
      `);
      if (!coverage?.p_rows_covered) {
        throw Object.assign(new Error("السجل الدائم المستقل متأخر عن أعلى رقم صادر محليًا لبادئة P."), {
          code: "55000",
        });
      }
      if (!coverage?.active_covered) {
        throw Object.assign(
          new Error(`السجل الدائم المستقل متأخر عن أعلى رقم صادر محليًا للبادئة الفعالة (${coverage?.active_prefix ?? "?"}).`),
          { code: "55000" },
        );
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });

  if (flags.json === "true") {
    process.stdout.write(`${JSON.stringify({ ok: true, lineage, generation })}\n`);
  } else {
    console.log(`✓ رُبطت قاعدة التجربة النظيفة بالسجل الدائم المستقل (جيل: ${generation}).`);
  }
}

async function runCutoverGeneration(flags) {
  assertNoProductionMarkers(process.env);
  const operatorUrl = String(flags["operator-url"] || process.env.NUMBERING_AUTHORITY_OPERATOR_URL || "").trim();
  const lineage = String(flags.lineage || "").trim();
  const newGeneration = String(flags.generation || "").trim();
  if (!operatorUrl || !LINEAGE_ID_RE.test(lineage) || !LINEAGE_ID_RE.test(newGeneration)) {
    throw new Error("مرّر --operator-url و --lineage و --generation صالحين لتنفيذ التحويل.");
  }

  const previousGeneration = await withClient(operatorUrl, async (client) => {
    const {
      rows: [row],
    } = await client.query("SELECT numbering_authority.switch_generation($1, $2) AS previous", [
      lineage,
      newGeneration,
    ]);
    return row.previous;
  });

  const payload = { ok: true, lineage, previousGeneration, activeGeneration: newGeneration };
  if (flags.json === "true") {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } else {
    console.log(`✓ حُوِّل السجل الدائم المستقل من الجيل (${previousGeneration}) إلى (${newGeneration}) وأُقفل الجيل السابق.`);
  }
}

async function runRollbackClinicBridge(flags) {
  assertNoProductionMarkers(process.env);
  const clinicUrl = String(flags["clinic-url"] || "").trim();
  if (!clinicUrl || !isLoopbackOnlyUrl(clinicUrl)) {
    throw new Error("أمر rollback-clinic-bridge مخصّص لقواعد الفحص المحلية المعزولة (Loopback فقط).");
  }

  await withClient(clinicUrl, async (client) => {
    const {
      rows: [ownerInfo],
    } = await client.query(`SELECT current_user AS app_user`);
    const appUser = ownerInfo.app_user;
    if (!isValidPgRoleIdentifier(appUser)) {
      throw new Error("مستخدم اتصال القاعدة غير صالح للتراجع.");
    }
    const quotedAppUser = quotePgIdent(appUser);

    await client.query("BEGIN");
    try {
      await client.query("LOCK TABLE public.patients IN ACCESS EXCLUSIVE MODE");
      await client.query("DROP TRIGGER IF EXISTS patient_number_bridge_claim_guard ON public.patients");
      await client.query("DROP SCHEMA IF EXISTS numbering_bridge CASCADE");
      await client.query("DROP SCHEMA IF EXISTS numbering_transport CASCADE");
      await client.query(`
        CREATE OR REPLACE FUNCTION public.aqlan_allocate_patient_number() RETURNS text LANGUAGE plpgsql AS $orig$
        DECLARE series text; number numeric;
        BEGIN
          IF current_setting('transaction_isolation') <> 'read committed' THEN
            RAISE EXCEPTION 'patient numbering requires READ COMMITTED' USING ERRCODE='25000';
          END IF;
          PERFORM pg_advisory_xact_lock_shared(hashtext('patient_import'));
          PERFORM pg_advisory_xact_lock(hashtext('patient_numbering'));
          PERFORM public.aqlan_assert_number_writer();
          SELECT prefix INTO series FROM public.patient_numbering_policy WHERE singleton;
          IF coalesce(series,'P')='P' THEN
            number := public.aqlan_patient_number_next();
            IF number>9223372036854775807 THEN RAISE EXCEPTION 'patient number sequence exhausted' USING ERRCODE='2200H'; END IF;
            IF number>(SELECT last_value FROM public.patient_number_seq) THEN PERFORM setval('public.patient_number_seq',number::bigint,false); END IF;
            number := nextval('public.patient_number_seq');
            RETURN 'P-' || lpad(number::text,greatest(5,length(number::text)),'0');
          END IF;
          number := public.aqlan_series_next(series);
          IF number>9223372036854775807 THEN RAISE EXCEPTION 'patient number sequence exhausted' USING ERRCODE='2200H'; END IF;
          UPDATE public.patient_number_series SET last_issued=number WHERE prefix=series;
          IF NOT FOUND THEN RAISE EXCEPTION 'missing patient number series'; END IF;
          RETURN series || '-' || lpad(number::text,greatest(5,length(number::text)),'0');
        END $orig$;
        ALTER FUNCTION public.aqlan_allocate_patient_number() OWNER TO ${quotedAppUser};
        DROP FUNCTION IF EXISTS public.aqlan_managed_canonical_prefix(text);
      `);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });

  if (flags.json === "true") {
    process.stdout.write(`${JSON.stringify({ ok: true, rolledBack: true })}\n`);
  } else {
    console.log("✓ تم التراجع عن جسر الترقيم المستقل وإعادة دالة الترقيم المحلية (0103).");
  }
}

async function runStatus(flags) {
  const operatorUrl = String(flags["operator-url"] || process.env.NUMBERING_AUTHORITY_OPERATOR_URL || "").trim();
  const lineage = String(flags.lineage || "").trim();
  if (!operatorUrl || !LINEAGE_ID_RE.test(lineage)) {
    throw new Error("مرّر --operator-url و --lineage صالحين.");
  }
  const summary = await withClient(operatorUrl, async (client) => {
    const { rows } = await client.query("SELECT * FROM numbering_authority.lineage_summary($1)", [lineage]);
    return rows[0] ?? null;
  });
  process.stdout.write(`${JSON.stringify({ ok: Boolean(summary), lineage, summary })}\n`);
}

function printHelp() {
  console.log(
    [
      "أداة السجل الدائم المستقل لأرقام المرضى على قاعدة نظيفة ومعزولة",
      "",
      "الأوامر:",
      "  1) node scripts/numbering-authority.mjs provision-local --bootstrap-url <url> --lineage <id> --generation <id> [--initial-p-watermark <n>] [--json]",
      "  2) node scripts/numbering-authority.mjs install-clinic-bridge --clinic-url <url> --reserver-url <url> --lineage <id> --generation <id> [--sync-choice-from-authority] [--json]",
      "  3) node scripts/numbering-authority.mjs cutover-generation --operator-url <url> --lineage <id> --generation <newGen> [--json]",
      "  4) node scripts/numbering-authority.mjs rollback-clinic-bridge --clinic-url <url> [--json]",
      "  5) node scripts/numbering-authority.mjs status --operator-url <url> --lineage <id>",
    ].join("\n"),
  );
}

async function main() {
  const { command, flags } = parseFlags(process.argv.slice(2));
  if (command === "help" || command === "-h" || command === "--help" || flags.help === "true") {
    printHelp();
    return;
  }
  if (command === "provision-local") return runProvisionLocal(flags);
  if (command === "install-clinic-bridge") return runInstallClinicBridge(flags);
  if (command === "cutover-generation") return runCutoverGeneration(flags);
  if (command === "rollback-clinic-bridge") return runRollbackClinicBridge(flags);
  if (command === "status") return runStatus(flags);
  throw new Error(`أمر غير معروف: ${command}. استخدم --help لعرض الأوامر.`);
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((error) => {
    const safeMessage = error instanceof Error ? error.message : "فشل تنفيذ أمر أداة السجل المستقل.";
    console.error(`خطأ: ${safeMessage}`);
    process.exit(1);
  });
}
