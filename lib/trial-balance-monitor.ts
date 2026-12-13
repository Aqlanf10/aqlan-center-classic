import { readStaffEntryMode, staffLifecycleLockKey } from "./legacy-staff-schema.mjs";
import { hasLiveCapability } from "./staff-access-server";
import { withFinancialReadSnapshot } from "./financial-read-snapshot";
import { createHash } from "node:crypto";
import {
  CLINIC_TIME_ZONE,
  ensureSchema,
  getPool,
  journalEntries,
  recordAudit,
  usesSharedLocalDatabaseConnection,
  type DbClient,
} from "./db";
import {
  isBalanced,
  LEDGER_CURRENCIES,
  trialBalance,
  type JournalEntry,
} from "./accounting";
import { accountingPeriod, LEDGER_HISTORY_START } from "./accounting-reports";
import { JournalReadIntegrityError } from "./journal-read-integrity";
import {
  CURRENCY_LABEL,
  FinancialCurrencyIntegrityError,
  formatMoney,
  isCurrency,
  type Currency,
} from "./money";
import { clinicDateString } from "./schedule";
import { createTask } from "./hr";
import { sessionCredentialVersion, type SessionPayload } from "./auth";

/**
 * المراقبة اليومية التلقائية لتوازن الميزانية والقيود المحاسبية (Trial Balance Monitor).
 *
 * المبدأ المحاسبي الحاكم في المركز:
 *  - كل عملة (`YER` / `SAR` / `USD`) دفترٌ مستقلّ بذاته؛ لا تُجمع مبالغ عملتين أبدًا.
 *  - التوازن يُفحص على أربع طبقات متتالية:
 *    1) القيود اليدوية الخام في القاعدة (`journal_manual` + `journal_manual_lines`) قبل اشتقاق الدفتر.
 *    2) سلامة اشتقاق الدفتر الكامل (`journalEntries`) وكشف أي تعارض في ربط المصروفات أو عملات التسوية.
 *    3) توازن كل قيد محاسبي مفرد (`isBalanced`) داخل كل عملة.
 *    4) توازن ميزان المراجعة التراكمي (`debitMinor === creditMinor`) والميزانية العمومية (`differenceMinor === 0`) لكل عملة.
 *  - عند اكتشاف أي خلل: يُسجَّل أثرٌ فوري في `audit_log`، وتُنشأ مهمة إدارية عاجلة خاصة بكل مدير نشط،
 *    ويُرفع التنبيه الفوري في واجهة المدير (`AppShell` + شاشة المحاسبة + لوحة القيادة).
 */

export type TrialBalanceAnomalyKind =
  | "unbalanced_manual_entry"
  | "unbalanced_entry"
  | "journal_integrity_error"
  | "trial_balance_mismatch"
  | "balance_sheet_mismatch";

export interface TrialBalanceAnomaly {
  kind: TrialBalanceAnomalyKind;
  reference: string;
  source: string;
  date: string | null;
  currency: Currency | null;
  debitMinor: number | null;
  creditMinor: number | null;
  differenceMinor: number | null;
  message: string;
}

export interface TrialBalanceCurrencyProof {
  currency: Currency;
  debitMinor: number;
  creditMinor: number;
  differenceMinor: number;
  sheetDifferenceMinor: number;
  accountCount: number;
  balanced: boolean;
}

export interface RawManualJournalLineRow {
  id: number;
  entryDate: string;
  description: string;
  accountCode: string | null;
  currency: string | null;
  amountMinor: number | null;
  side: string | null;
}

export interface TrialBalanceCheckReport {
  clinicDay: string;
  checkedAt: string;
  balanced: boolean;
  entryCount: number;
  currencies: TrialBalanceCurrencyProof[];
  anomalies: TrialBalanceAnomaly[];
  anomalyFingerprint: string | null;
  summary: string;
}

export interface TrialBalanceVerificationOutcome extends TrialBalanceCheckReport {
  trigger: "auto" | "manual" | "cron" | "status";
  dailyCheckRecorded: boolean;
  lastDailyCheckAt: string | null;
  adminAlerted: boolean;
  alertedAdminCount: number;
}

function buildAnomalyFingerprint(anomalies: readonly TrialBalanceAnomaly[]): string | null {
  if (anomalies.length === 0) return null;
  const canonical = anomalies
    .map((item) => [
      item.kind,
      item.reference,
      item.source,
      item.currency ?? "-",
      item.debitMinor ?? "-",
      item.creditMinor ?? "-",
      item.differenceMinor ?? "-",
      item.message,
    ].join("|"))
    .sort()
    .join("\n");
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 24);
}

function formatJournalIntegrityError(error: unknown): TrialBalanceAnomaly {
  if (error instanceof JournalReadIntegrityError) {
    const label = error.reason === "ambiguous_expense_category"
      ? `تعارض في ربط فئة المصروف المرجعي (${error.reference}) يحجب توازن الدفتر`
      : `قيد غير متوازن في المصدر (${error.source} · ${error.reference})`;
    return {
      kind: "journal_integrity_error",
      reference: error.reference,
      source: error.source,
      date: null,
      currency: null,
      debitMinor: null,
      creditMinor: null,
      differenceMinor: null,
      message: label,
    };
  }
  if (error instanceof FinancialCurrencyIntegrityError) {
    return {
      kind: "journal_integrity_error",
      reference: `${error.entity}:${error.identifier}`,
      source: error.entity,
      date: null,
      currency: null,
      debitMinor: null,
      creditMinor: null,
      differenceMinor: null,
      message: error.message,
    };
  }
  const detail = error instanceof Error && error.message
    ? error.message
    : "تعذّرت قراءة القيود المشتقة بسبب خلل في سلامة الربط المحاسبي.";
  return {
    kind: "journal_integrity_error",
    reference: "ledger-read",
    source: "ledger",
    date: null,
    currency: null,
    debitMinor: null,
    creditMinor: null,
    differenceMinor: null,
    message: detail,
  };
}

/**
 * فحصٌ خالص لتوازن القيود وميزان المراجعة والميزانية العمومية لكل عملة على حدة.
 * لا يجمع مبالغ عملتين أبدًا (متوافق تمامًا مع حارس `scan:money`).
 */
export function verifyLedgerEquilibrium(input: {
  clinicDay: string;
  checkedAt?: string;
  rawManualRows?: readonly RawManualJournalLineRow[];
  entries?: readonly JournalEntry[] | null;
  journalReadError?: unknown;
}): TrialBalanceCheckReport {
  const checkedAt = input.checkedAt ?? new Date().toISOString();
  const anomalies: TrialBalanceAnomaly[] = [];
  const seenUnbalancedRefs = new Set<string>();

  // ١) فحص القيود اليدوية الخام في القاعدة مباشرةً (يكشف كل قيد يدوي معطوب حتى لو أوقف أولها اشتقاق الدفتر).
  if (input.rawManualRows && input.rawManualRows.length > 0) {
    const grouped = new Map<number, { date: string; description: string; lines: RawManualJournalLineRow[] }>();
    for (const row of input.rawManualRows) {
      const existing = grouped.get(row.id) ?? {
        date: row.entryDate,
        description: row.description,
        lines: [],
      };
      if (row.accountCode !== null) {
        existing.lines.push(row);
      }
      grouped.set(row.id, existing);
    }

    for (const [entryId, manual] of grouped.entries()) {
      const ref = `JM-${entryId}`;
      if (manual.lines.length < 2) {
        seenUnbalancedRefs.add(`${ref}:*`);
        anomalies.push({
          kind: "unbalanced_manual_entry",
          reference: ref,
          source: "manual",
          date: manual.date,
          currency: null,
          debitMinor: null,
          creditMinor: null,
          differenceMinor: null,
          message: `القيد اليدوي ${ref} (${manual.description}) بلا أسطر مكتملة (أقل من طرفين).`,
        });
        continue;
      }

      const invalidLine = manual.lines.find(
        (line) => !isCurrency(line.currency)
          || line.amountMinor === null
          || !Number.isSafeInteger(line.amountMinor)
          || line.amountMinor <= 0
          || (line.side !== "debit" && line.side !== "credit"),
      );
      if (invalidLine) {
        seenUnbalancedRefs.add(`${ref}:*`);
        anomalies.push({
          kind: "unbalanced_manual_entry",
          reference: ref,
          source: "manual",
          date: manual.date,
          currency: isCurrency(invalidLine.currency) ? invalidLine.currency : null,
          debitMinor: null,
          creditMinor: null,
          differenceMinor: null,
          message: `القيد اليدوي ${ref} (${manual.description}) يحتوي على سطر بمبلغ أو عملة أو طرف غير صالح.`,
        });
        continue;
      }

      for (const currency of LEDGER_CURRENCIES) {
        let debitMinor = 0;
        let creditMinor = 0;
        let countInCurrency = 0;
        for (const line of manual.lines) {
          if (line.currency !== currency || line.amountMinor === null) continue;
          countInCurrency += 1;
          if (line.side === "debit") debitMinor += line.amountMinor;
          else if (line.side === "credit") creditMinor += line.amountMinor;
        }
        if (countInCurrency > 0 && debitMinor !== creditMinor) {
          const diff = debitMinor - creditMinor;
          seenUnbalancedRefs.add(`${ref}:${currency}`);
          anomalies.push({
            kind: "unbalanced_manual_entry",
            reference: ref,
            source: "manual",
            date: manual.date,
            currency,
            debitMinor,
            creditMinor,
            differenceMinor: diff,
            message: `القيد اليدوي ${ref} (${manual.description}) غير متوازن بعملة ${CURRENCY_LABEL[currency]} — المدين ${formatMoney(debitMinor, currency)} مقابل الدائن ${formatMoney(creditMinor, currency)}.`,
          });
        }
      }
    }
  }

  // ٢) إن تعذّر اشتقاق الدفتر بسبب خطأ سلامة، نسجّله كخلل صريح ليصل تنبيهه فورًا للمدير.
  if (input.journalReadError !== undefined && input.journalReadError !== null) {
    anomalies.push(formatJournalIntegrityError(input.journalReadError));
  }

  const entries = input.entries ? [...input.entries] : [];

  // ٣) فحص توازن كل قيد محاسبي مفرد داخل كل عملة.
  for (const entry of entries) {
    const entryBalanced = isBalanced(entry);
    for (const currency of LEDGER_CURRENCIES) {
      let debitMinor = 0;
      let creditMinor = 0;
      let hasCurrency = false;
      for (const line of entry.lines) {
        if (line.currency !== currency) continue;
        hasCurrency = true;
        if (line.side === "debit") debitMinor += line.amountMinor;
        else creditMinor += line.amountMinor;
      }
      if (hasCurrency && debitMinor !== creditMinor) {
        const key = `${entry.reference}:${currency}`;
        if (!seenUnbalancedRefs.has(key) && !seenUnbalancedRefs.has(`${entry.reference}:*`)) {
          seenUnbalancedRefs.add(key);
          anomalies.push({
            kind: "unbalanced_entry",
            reference: entry.reference,
            source: entry.source,
            date: entry.date,
            currency,
            debitMinor,
            creditMinor,
            differenceMinor: debitMinor - creditMinor,
            message: `القيد ${entry.reference} (${entry.description}) غير متوازن بعملة ${CURRENCY_LABEL[currency]} — المدين ${formatMoney(debitMinor, currency)} مقابل الدائن ${formatMoney(creditMinor, currency)}.`,
          });
        }
      }
    }
    if (!entryBalanced && !seenUnbalancedRefs.has(`${entry.reference}:*`)) {
      const anyCurrencyRecorded = LEDGER_CURRENCIES.some((c) => seenUnbalancedRefs.has(`${entry.reference}:${c}`));
      if (!anyCurrencyRecorded) {
        seenUnbalancedRefs.add(`${entry.reference}:*`);
        anomalies.push({
          kind: "unbalanced_entry",
          reference: entry.reference,
          source: entry.source,
          date: entry.date,
          currency: null,
          debitMinor: null,
          creditMinor: null,
          differenceMinor: null,
          message: `القيد ${entry.reference} (${entry.description}) يفشل في شرط التوازن المحاسبي.`,
        });
      }
    }
  }

  // ٤) ميزان المراجعة التراكمي والميزانية العمومية لكل عملة على حدة.
  const cumulativeBalances = entries.length > 0 ? trialBalance(entries) : [];
  const periodReport = entries.length > 0 && anomalies.length === 0
    ? accountingPeriod(entries, LEDGER_HISTORY_START, input.clinicDay)
    : null;

  const currencies: TrialBalanceCurrencyProof[] = [];
  for (const currency of LEDGER_CURRENCIES) {
    let debitMinor = 0;
    let creditMinor = 0;
    let accountCount = 0;
    for (const row of cumulativeBalances) {
      if (row.currency !== currency) continue;
      accountCount += 1;
      debitMinor += row.debitMinor;
      creditMinor += row.creditMinor;
    }
    const differenceMinor = debitMinor - creditMinor;
    const statement = periodReport?.statements.find((item) => item.currency === currency);
    const sheetDifferenceMinor = statement ? statement.sheet.differenceMinor : 0;
    const currencyBalanced = differenceMinor === 0 && sheetDifferenceMinor === 0;

    currencies.push({
      currency,
      debitMinor,
      creditMinor,
      differenceMinor,
      sheetDifferenceMinor,
      accountCount,
      balanced: currencyBalanced,
    });

    if (differenceMinor !== 0) {
      anomalies.push({
        kind: "trial_balance_mismatch",
        reference: `TB-${currency}`,
        source: "trial_balance",
        date: input.clinicDay,
        currency,
        debitMinor,
        creditMinor,
        differenceMinor,
        message: `ميزان المراجعة لعملة ${CURRENCY_LABEL[currency]} غير متوازن بفرق ${formatMoney(Math.abs(differenceMinor), currency)}.`,
      });
    }
    if (sheetDifferenceMinor !== 0) {
      anomalies.push({
        kind: "balance_sheet_mismatch",
        reference: `BS-${currency}`,
        source: "balance_sheet",
        date: input.clinicDay,
        currency,
        debitMinor: null,
        creditMinor: null,
        differenceMinor: sheetDifferenceMinor,
        message: `الميزانية العمومية لعملة ${CURRENCY_LABEL[currency]} غير متوازنة بفرق ${formatMoney(Math.abs(sheetDifferenceMinor), currency)}.`,
      });
    }
  }

  const balanced = anomalies.length === 0;
  const anomalyFingerprint = buildAnomalyFingerprint(anomalies);
  const affectedCurrencies = Array.from(
    new Set(anomalies.map((item) => item.currency).filter((c): c is Currency => c !== null)),
  );

  const summary = balanced
    ? `ميزان المراجعة والقيود المحاسبية متوازنة في جميع العملات (${entries.length} قيدًا حتى ${input.clinicDay}).`
    : affectedCurrencies.length > 0
      ? `رُصد عدم توازن محاسبي في (${affectedCurrencies.map((c) => CURRENCY_LABEL[c]).join("، ")}) — عدد الاختلالات: ${anomalies.length}.`
      : `رُصد خلل في سلامة القيود المحاسبية يمنع توازن الميزان — عدد الاختلالات: ${anomalies.length}.`;

  return {
    clinicDay: input.clinicDay,
    checkedAt,
    balanced,
    entryCount: entries.length,
    currencies,
    anomalies,
    anomalyFingerprint,
    summary,
  };
}

async function fetchRawManualJournalRows(asOfDate: string, q: Pick<DbClient, "query">): Promise<RawManualJournalLineRow[]> {
  const { rows } = await q.query<{
    id: number;
    entry_date: Date | string;
    description: string;
    account_code: string | null;
    currency: string | null;
    amount_minor: string | number | null;
    side: string | null;
  }>(
    `SELECT m.id, m.entry_date, m.description,
            l.account_code, l.currency, l.amount_minor, l.side
       FROM journal_manual m
       LEFT JOIN journal_manual_lines l ON l.entry_id = m.id
      WHERE m.entry_date <= $1::date
      ORDER BY m.id ASC, l.id ASC`,
    [asOfDate],
  );
  return rows.map((row) => ({
    id: Number(row.id),
    entryDate: row.entry_date instanceof Date
      ? row.entry_date.toISOString().slice(0, 10)
      : String(row.entry_date).slice(0, 10),
    description: String(row.description ?? ""),
    accountCode: row.account_code,
    currency: row.currency,
    amountMinor: row.amount_minor === null || row.amount_minor === undefined ? null : Number(row.amount_minor),
    side: row.side,
  }));
}

async function computeLiveTrialBalanceReport(clinicDay: string, q: Pick<DbClient, "query">): Promise<TrialBalanceCheckReport> {
  const rawManualRows = await fetchRawManualJournalRows(clinicDay, q);
  let entries: JournalEntry[] | null = null;
  let journalReadError: unknown = null;
  try {
    entries = await journalEntries(LEDGER_HISTORY_START, clinicDay, q as DbClient);
  } catch (error) {
    journalReadError = error;
  }
  return verifyLedgerEquilibrium({
    clinicDay,
    rawManualRows,
    entries,
    journalReadError,
  });
}

async function readDailyAuditStatus(clinicDay: string, anomalyFingerprint: string | null, pool: Pick<DbClient, "query">): Promise<{
  dailyCheckDone: boolean;
  lastDailyCheckAt: string | null;
  alreadyAlerted: boolean;
}> {
  const [checkRes, alertRes] = await Promise.all([
    pool.query<{ created_at: Date; today_done: boolean }>(
      `SELECT created_at,
              ((created_at AT TIME ZONE $2)::date = $1::date) AS today_done
         FROM audit_log
        WHERE action = 'accounting.trial_balance.check'
        ORDER BY id DESC
        LIMIT 1`,
      [clinicDay, CLINIC_TIME_ZONE],
    ),
    anomalyFingerprint
      ? pool.query<{ id: string }>(
          `SELECT id
             FROM audit_log
            WHERE action = 'accounting.trial_balance.imbalance'
              AND entity = 'trial_balance'
              AND entity_id = $1
              AND details->>'anomalyFingerprint' = $2
            LIMIT 1`,
          [clinicDay, anomalyFingerprint],
        )
      : Promise.resolve({ rows: [] as { id: string }[] }),
  ]);

  const latest = checkRes.rows[0];
  let dailyCheckDone = Boolean(latest?.today_done);
  if (!dailyCheckDone && latest) {
    const todayRes = await pool.query<{ id: string }>(
      `SELECT id
         FROM audit_log
        WHERE action = 'accounting.trial_balance.check'
          AND entity = 'trial_balance'
          AND entity_id = $1
        LIMIT 1`,
      [clinicDay],
    );
    dailyCheckDone = todayRes.rows.length > 0;
  }

  return {
    dailyCheckDone,
    lastDailyCheckAt: latest ? latest.created_at.toISOString() : null,
    alreadyAlerted: alertRes.rows.length > 0,
  };
}

async function notifyActiveAdminsOfImbalance(report: TrialBalanceCheckReport): Promise<number> {
  if (report.balanced || !report.anomalyFingerprint) return 0;
  const { rows: admins } = await getPool().query<{
    id: number;
    username: string;
    password_hash: string;
  }>(
    `SELECT id, username, password_hash
       FROM users
      WHERE role = 'admin' AND is_active = TRUE
      ORDER BY id ASC`,
  );

  const lines = report.anomalies
    .slice(0, 5)
    .map((item, idx) => `${idx + 1}. ${item.message}`)
    .join("\n");
  const description = [
    report.summary,
    lines,
    "افتح شاشة المحاسبة (/finance/accounting) لمراجعة ميزان المراجعة وتصحيح القيد فورًا.",
  ].filter(Boolean).join("\n\n");

  let alerted = 0;
  for (const admin of admins) {
    const adminSession: SessionPayload = {
      userId: Number(admin.id),
      username: admin.username,
      role: "admin",
      expiresAt: Date.now() + 3_600_000,
      credentialVersion: sessionCredentialVersion(admin.password_hash),
    };
    if (!await hasLiveCapability(adminSession, "reports.financial.view")) continue;
    const clientRequestId = `tb-alert-${report.clinicDay}-${admin.id}-${report.anomalyFingerprint.slice(0, 16)}`;
    try {
      const taskResult = await createTask(
        {
          title: `تنبيه محاسبي عاجل: عدم توازن في الميزانية (${report.clinicDay})`,
          description,
          priority: "urgent",
          plannedFor: "today",
          isPrivate: true,
          assigneeStaffId: null,
          dueAt: null,
          clientRequestId,
        },
        adminSession,
      );
      if (taskResult.ok) alerted += 1;
    } catch {
      // لا نحجب سجل التدقيق أو استجابة التنبيه إن تعذّر إنشاء المهمة الإدارية لحسابٍ بعينه.
    }
  }
  return alerted;
}

/**
 * قراءة حالة توازن الميزانية الحالية دون تسجيل أثر كتابة (لمحاسب القراءة فقط).
 */
export async function readTrialBalanceMonitorStatus(q?: Pick<DbClient, "query">): Promise<TrialBalanceVerificationOutcome> {
  if (!q) return withFinancialReadSnapshot(getPool(), readTrialBalanceMonitorStatus, usesSharedLocalDatabaseConnection());
  const clinicDay = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const report = await computeLiveTrialBalanceReport(clinicDay, q);
  const status = await readDailyAuditStatus(clinicDay, report.anomalyFingerprint, q);
  return {
    ...report,
    trigger: "status",
    dailyCheckRecorded: status.dailyCheckDone,
    lastDailyCheckAt: status.lastDailyCheckAt,
    adminAlerted: status.alreadyAlerted,
    alertedAdminCount: 0,
  };
}

/**
 * تشغيل الفحص اليومي التلقائي أو اليدوي لتوازن الميزانية مع التنبيه الفوري للمدير عند أي خلل.
 */
export async function runTrialBalanceVerification(options: {
  trigger: "auto" | "manual" | "cron";
  actor: string;
  actorRole?: string | null;
}): Promise<{ busy: true } | { busy: false; result: TrialBalanceVerificationOutcome }> {
  await ensureSchema();
  const client = await getPool().connect();
  let locked = false;
  let lifecycleLocked = false;
  let discard = false;
  const lifecycleKey = staffLifecycleLockKey();
  try {
    try {
      await client.query("SELECT pg_advisory_lock_shared(hashtextextended($1,0))", [lifecycleKey]);
      lifecycleLocked = true;
    } catch (error) {
      discard = true;
      throw error;
    }
    if (await readStaffEntryMode(client) !== "legacy") throw new Error("TRIAL_BALANCE_LEGACY_SCHEDULER_UNAVAILABLE");
    const lockRes = await client.query<{ locked: boolean }>(
      `SELECT pg_try_advisory_lock(hashtext('trial_balance_daily_monitor')) AS locked`,
    );
    locked = Boolean(lockRes.rows[0]?.locked);
    if (!locked) {
      if (options.trigger === "cron") return { busy: true };
      const fallback = await readTrialBalanceMonitorStatus();
      return { busy: false, result: fallback };
    }

    const clinicDay = clinicDateString(new Date(), CLINIC_TIME_ZONE);
    const report = await computeLiveTrialBalanceReport(clinicDay, client);
    const prior = await readDailyAuditStatus(clinicDay, report.anomalyFingerprint, client);

    const shouldRecordCheck = !prior.dailyCheckDone
      || options.trigger === "manual"
      || options.trigger === "cron";

    let lastDailyCheckAt = prior.lastDailyCheckAt;
    if (shouldRecordCheck) {
      await recordAudit({
        action: "accounting.trial_balance.check",
        entity: "trial_balance",
        entityId: clinicDay,
        entityLabel: report.balanced ? `متوازن (${clinicDay})` : `غير متوازن (${clinicDay})`,
        details: {
          اليوم: clinicDay,
          المشغّل: options.trigger,
          الحالة: report.balanced ? "متوازن" : "غير متوازن",
          عدد_القيود: report.entryCount,
          عدد_الاختلالات: report.anomalies.length,
          العملات: report.currencies.map((c) => ({
            currency: c.currency,
            debitMinor: c.debitMinor,
            creditMinor: c.creditMinor,
            differenceMinor: c.differenceMinor,
            sheetDifferenceMinor: c.sheetDifferenceMinor,
            balanced: c.balanced,
          })),
        },
        actor: options.actor,
        actorRole: options.actorRole ?? null,
      });
      lastDailyCheckAt = report.checkedAt;
    }

    let adminAlerted = prior.alreadyAlerted;
    let alertedAdminCount = 0;
    if (!report.balanced && !prior.alreadyAlerted) {
      alertedAdminCount = await notifyActiveAdminsOfImbalance(report);
      await recordAudit({
        action: "accounting.trial_balance.imbalance",
        entity: "trial_balance",
        entityId: clinicDay,
        entityLabel: report.summary,
        details: {
          اليوم: clinicDay,
          المشغّل: options.trigger,
          anomalyFingerprint: report.anomalyFingerprint,
          الملخص: report.summary,
          الاختلالات: report.anomalies.slice(0, 20),
          عدد_المديرين_المنبهين: alertedAdminCount,
        },
        actor: options.actor,
        actorRole: options.actorRole ?? null,
      });
      adminAlerted = true;
    }

    return {
      busy: false,
      result: {
        ...report,
        trigger: options.trigger,
        dailyCheckRecorded: prior.dailyCheckDone || shouldRecordCheck,
        lastDailyCheckAt,
        adminAlerted,
        alertedAdminCount,
      },
    };
  } finally {
    try {
      if (locked) {
        const released = await client.query("SELECT pg_advisory_unlock(hashtext('trial_balance_daily_monitor')) AS released");
        if (released.rows[0]?.released !== true) discard = true;
      }
      if (lifecycleLocked) {
        const released = await client.query("SELECT pg_advisory_unlock_shared(hashtextextended($1,0)) AS released", [lifecycleKey]);
        if (released.rows[0]?.released !== true) discard = true;
      }
    } catch { discard = true; }
    client.release(discard);
  }
}
