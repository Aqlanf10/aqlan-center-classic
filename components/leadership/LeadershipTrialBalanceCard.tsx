"use client";

import { useState } from "react";
import { Icon } from "@/components/Icon";
import { CURRENCY_LABEL, formatMoney, isCurrency, type Currency } from "@/lib/money";
import { SourceState } from "./LeadershipOverview";
import { useLeadershipRead } from "./useLeadershipRead";
import styles from "./leadership.module.css";

interface DecodedCurrencyProof {
  currency: Currency;
  debitMinor: number;
  creditMinor: number;
  differenceMinor: number;
  sheetDifferenceMinor: number;
  balanced: boolean;
}

interface DecodedAnomaly {
  reference: string;
  message: string;
}

interface DecodedTrialBalanceStatus {
  clinicDay: string;
  checkedAt: string;
  lastDailyCheckAt: string | null;
  balanced: boolean;
  entryCount: number;
  summary: string;
  currencies: DecodedCurrencyProof[];
  anomalies: DecodedAnomaly[];
}

function decodeTrialBalanceStatus(raw: unknown): DecodedTrialBalanceStatus | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  if (typeof source.clinicDay !== "string" || typeof source.balanced !== "boolean") return null;
  if (typeof source.entryCount !== "number" || typeof source.summary !== "string") return null;
  if (!Array.isArray(source.currencies) || !Array.isArray(source.anomalies)) return null;

  const currencies: DecodedCurrencyProof[] = [];
  for (const item of source.currencies) {
    if (!item || typeof item !== "object") return null;
    const row = item as Record<string, unknown>;
    if (!isCurrency(row.currency)) return null;
    if (
      typeof row.debitMinor !== "number"
      || typeof row.creditMinor !== "number"
      || typeof row.differenceMinor !== "number"
      || typeof row.sheetDifferenceMinor !== "number"
      || typeof row.balanced !== "boolean"
    ) {
      return null;
    }
    currencies.push({
      currency: row.currency,
      debitMinor: row.debitMinor,
      creditMinor: row.creditMinor,
      differenceMinor: row.differenceMinor,
      sheetDifferenceMinor: row.sheetDifferenceMinor,
      balanced: row.balanced,
    });
  }

  const anomalies: DecodedAnomaly[] = [];
  for (const item of source.anomalies) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.reference === "string" && typeof row.message === "string") {
      anomalies.push({ reference: row.reference, message: row.message });
    }
  }

  return {
    clinicDay: source.clinicDay,
    checkedAt: typeof source.checkedAt === "string" ? source.checkedAt : "",
    lastDailyCheckAt: typeof source.lastDailyCheckAt === "string" ? source.lastDailyCheckAt : null,
    balanced: source.balanced,
    entryCount: source.entryCount,
    summary: source.summary,
    currencies,
    anomalies,
  };
}

export default function LeadershipTrialBalanceCard({ allowManual = true }: { allowManual?: boolean }) {
  const read = useLeadershipRead(
    "/api/accounting/trial-balance-check",
    decodeTrialBalanceStatus,
  );
  const [runningManual, setRunningManual] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);

  const runNow = async () => {
    setRunningManual(true);
    setManualError(null);
    try {
      const response = await fetch("/api/accounting/trial-balance-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const payload = (await response.json()) as { message?: string };
      if (!response.ok) {
        throw new Error(payload?.message ?? "تعذّر إجراء الفحص الفوري.");
      }
      read.refresh();
    } catch (err) {
      setManualError(err instanceof Error ? err.message : "تعذّر إجراء الفحص الفوري.");
    } finally {
      setRunningManual(false);
    }
  };

  return (
    <section className={styles.panel} data-testid="leadership-trial-balance">
      <div className={styles.sectionHeading}>
        <div>
          <p className={styles.eyebrow}>رقابة محاسبية يومية تلقائية · لكل عملة على حدة</p>
          <h2>فحص توازن الميزانية والقيود المحاسبية</h2>
          {read.data && <p className={styles.sourceLine}>{read.data.summary}</p>}
        </div>
        <div className={styles.inlineLinks}>
          {allowManual && <button
            type="button"
            className={styles.smallButton}
            disabled={read.loading || runningManual}
            onClick={() => void runNow()}
          >
            <Icon name="check" className="h-4 w-4" />
            <span>{runningManual ? "جارٍ الفحص…" : "فحص التوازن الآن"}</span>
          </button>}
          <a className={styles.textLink} href="/finance/accounting">
            فتح الدفاتر المحاسبية
          </a>
        </div>
      </div>

      <SourceState {...read} onRetry={read.refresh} />
      {manualError && (
        <div role="alert" className={styles.error}>
          {manualError}
        </div>
      )}

      {read.data && (
        <>
          <div className={styles.breakdownStrip}>
            {read.data.currencies.map((item) => (
              <div
                key={item.currency}
                className={`${styles.breakdownCell} ${!item.balanced ? styles.breakdownCellAccent : ""}`}
              >
                <span>
                  {CURRENCY_LABEL[item.currency]} (<bdi>{item.currency}</bdi>)
                </span>
                <strong>{item.balanced ? "متوازن" : "غير متوازن"}</strong>
                <p className={styles.sourceLine}>
                  مدين: <bdi>{formatMoney(item.debitMinor, item.currency)}</bdi> · دائن:{" "}
                  <bdi>{formatMoney(item.creditMinor, item.currency)}</bdi>
                </p>
              </div>
            ))}
          </div>

          {!read.data.balanced && read.data.anomalies.length > 0 && (
            <ul className={styles.evidenceList}>
              {read.data.anomalies.slice(0, 5).map((anomaly, index) => (
                <li key={`${anomaly.reference}-${index}`} className={styles.evidenceRow}>
                  <div className={styles.rowTitle}>
                    <strong>{anomaly.reference}</strong>
                    <span className={styles.attention}>يتطلب مراجعة فورية</span>
                  </div>
                  <p>{anomaly.message}</p>
                </li>
              ))}
            </ul>
          )}

          <p className={styles.footnote}>
            تاريخ اليوم المحاسبي: <bdi>{read.data.clinicDay}</bdi> · إجمالي القيود المفحوصة:{" "}
            <bdi>{read.data.entryCount.toLocaleString("en")}</bdi>
            {read.data.lastDailyCheckAt
              ? ` · آخر تثبيت يومي في سجل التدقيق: ${new Date(read.data.lastDailyCheckAt).toLocaleTimeString("ar-YE", { hour: "2-digit", minute: "2-digit" })}`
              : ""}
            . لا تُجمع مبالغ عملتين أبدًا.
          </p>
        </>
      )}
    </section>
  );
}
