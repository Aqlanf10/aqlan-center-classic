import {
  commissionPolicyResolver,
  loadCommissionPolicyTimelines,
  type DbClient,
} from "./db";
import {
  parseDoctorCommissionConfig,
  type CommissionBasis,
  type DoctorCommissionConfig,
} from "./doctor-permissions";

export type EffectiveCommissionPolicyMode =
  | "percentage"
  | "by_category"
  | "custom_service"
  | "fixed";

export interface DoctorEffectiveCommissionPolicyView {
  readonly doctorPartyId: number;
  readonly status: "resolved" | "conflict";
  readonly mode: EffectiveCommissionPolicyMode;
  readonly modeLabelAr: string;
  readonly generalPercent: number;
  readonly customServiceCount: number;
  readonly categoryRateCount: number;
  readonly basis: CommissionBasis;
  readonly basisLabelAr: string;
  readonly deductLabCost: boolean;
  readonly deductMaterialCost: boolean;
  readonly effectiveFrom: string | null;
  readonly source: "commission_timeline" | "party_baseline" | "conflict";
  readonly legacyPartyPercent: number;
  readonly legacyZeroShadowed: boolean;
  readonly summaryAr: string;
  readonly conflictReasons: readonly string[];
  readonly conflictMessageAr: string | null;
}

const CONFLICT_REASON_LABEL: Record<string, string> = {
  multiple_conflicting_user_configs:
    "يوجد أكثر من حساب مرتبط بنفس جهة الطبيب بإعدادات عمولة مختلفة.",
  contract_rate_mismatch:
    "نسبة العمولة في عقد الموارد البشرية النشط لا تطابق السياسة السارية في سجل العمولات.",
  unrecorded_user_vs_party_conflict:
    "إعداد العمولة المخزن على الحساب يتعارض مع نسبة الجهة غير الصفرية دون قيد حاسم في السجل المؤرخ.",
  user_config_out_of_sync_with_timeline:
    "إعداد العمولة المخزن على الحساب لا يطابق آخر سياسة مسجلة في السجل المؤرخ للجهة.",
};

function parseStoredRawConfig(raw: unknown): DoctorCommissionConfig | null {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = (
      typeof raw === "string"
        ? raw.trim()
          ? JSON.parse(raw)
          : null
        : raw
    ) as Partial<DoctorCommissionConfig> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (typeof parsed.defaultPercent !== "number" || !Number.isFinite(parsed.defaultPercent)) return null;
    return parseDoctorCommissionConfig(parsed);
  } catch {
    return null;
  }
}

function classifyMode(config: DoctorCommissionConfig | null): {
  mode: EffectiveCommissionPolicyMode;
  modeLabelAr: string;
  customServiceCount: number;
  categoryRateCount: number;
} {
  if (!config) {
    return {
      mode: "percentage",
      modeLabelAr: "نسبة عامة",
      customServiceCount: 0,
      categoryRateCount: 0,
    };
  }
  const customCount = Math.max(
    config.customServiceRates?.length ?? 0,
    Object.keys(config.serviceRates ?? {}).length,
  );
  const categoryCount = Object.keys(config.categoryRates ?? {}).length;

  if (config.calculationMode === "fixed") {
    return {
      mode: "fixed",
      modeLabelAr: "مبلغ ثابت",
      customServiceCount: customCount,
      categoryRateCount: 0,
    };
  }
  if (customCount > 0) {
    return {
      mode: "custom_service",
      modeLabelAr: "حسب الخدمة + نسبة عامة",
      customServiceCount: customCount,
      categoryRateCount: config.calculationMode === "by_category" ? categoryCount : 0,
    };
  }
  if (config.calculationMode === "by_category") {
    return {
      mode: "by_category",
      modeLabelAr: "حسب التصنيف + نسبة عامة",
      customServiceCount: 0,
      categoryRateCount: categoryCount,
    };
  }
  return {
    mode: "percentage",
    modeLabelAr: "نسبة عامة",
    customServiceCount: 0,
    categoryRateCount: 0,
  };
}

function normalizedConfigFingerprint(cfg: DoctorCommissionConfig): string {
  return JSON.stringify({
    calculationMode: cfg.calculationMode,
    defaultPercent: cfg.defaultPercent,
    fixedAmountPerVisitMinor:
      cfg.calculationMode === "fixed" ? cfg.fixedAmountPerVisitMinor ?? 0 : 0,
    basis: cfg.basis,
    deductLabCost: Boolean(cfg.deductLabCost),
    deductMaterialCost: Boolean(cfg.deductMaterialCost),
    categoryRates:
      cfg.calculationMode === "by_category"
        ? Object.entries(cfg.categoryRates ?? {}).sort(([a], [b]) => a.localeCompare(b))
        : [],
    serviceRates: Object.entries(cfg.serviceRates ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    customCount: cfg.customServiceRates?.length ?? 0,
  });
}

/**
 * Loads the governing commission policy view for every doctor party from the EXACT
 * same source used by `commissionReport` (`loadCommissionPolicyTimelines` + `commissionPolicyResolver`).
 *
 * - Never copies `40%` into `parties.commission_percent`.
 * - Recognizes `parties.commission_percent = 0` under an active `doctor_commission_history`
 *   policy as an unpopulated legacy default (`legacyZeroShadowed: true`) and displays the
 *   actual governing policy.
 * - Detects genuine conflicts (e.g. active HR contract rate mismatch, multiple accounts on the
 *   same doctor party with conflicting configs, or out-of-sync account config vs timeline)
 *   and surfaces them for human review without auto-zeroing or auto-resolving.
 */
export async function loadDoctorEffectiveCommissionPoliciesWith(
  q: Pick<DbClient, "query">,
  asOfIso = new Date().toISOString(),
): Promise<Map<number, DoctorEffectiveCommissionPolicyView>> {
  const timelines = await loadCommissionPolicyTimelines(q as unknown as DbClient);
  const resolver = commissionPolicyResolver(timelines);

  const { rows: doctorParties } = await q.query<{
    id: number;
    commission_percent: string | number;
  }>("SELECT id, commission_percent FROM parties WHERE kind = 'doctor' ORDER BY id");

  if (doctorParties.length === 0) {
    return new Map();
  }

  const { rows: linkedUsers } = await q.query<{
    id: number;
    party_id: number;
    commission_config: string | null;
  }>(
    "SELECT id, party_id, commission_config FROM users WHERE party_id IS NOT NULL ORDER BY id",
  );

  const { rows: historyRows } = await q.query<{
    party_id: number;
    effective_from: Date | string;
    source: string;
    percent: string | number;
    config: DoctorCommissionConfig | string | null;
  }>(
    `SELECT DISTINCT ON (party_id)
            party_id, effective_from, source, percent, config
       FROM doctor_commission_history
      WHERE effective_from <= $1::timestamptz
      ORDER BY party_id, effective_from DESC, id DESC`,
    [asOfIso],
  );

  const { rows: [regRow] } = await q.query<{
    has_contracts: boolean;
    has_party_links: boolean;
  }>(
    `SELECT to_regclass('public.hr_contracts') IS NOT NULL AS has_contracts,
            to_regclass('public.hr_staff_party_links') IS NOT NULL AS has_party_links`,
  );

  const contractRatesByParty = new Map<number, number[]>();
  if (regRow?.has_contracts) {
    const contractSql = regRow.has_party_links
      ? `SELECT COALESCE(c.doctor_party_id, l.party_id, u.party_id) AS party_id,
                c.commission_rate_percent::float8 AS rate
           FROM hr_contracts c
           JOIN hr_staff s ON s.id = c.staff_id
           LEFT JOIN hr_staff_party_links l ON l.staff_id = s.id AND l.closed_at IS NULL
           LEFT JOIN users u ON u.id = s.user_id
          WHERE c.status IN ('active', 'approved')
            AND c.commission_rate_percent IS NOT NULL`
      : `SELECT COALESCE(c.doctor_party_id, u.party_id) AS party_id,
                c.commission_rate_percent::float8 AS rate
           FROM hr_contracts c
           JOIN hr_staff s ON s.id = c.staff_id
           LEFT JOIN users u ON u.id = s.user_id
          WHERE c.status IN ('active', 'approved')
            AND c.commission_rate_percent IS NOT NULL`;
    const { rows: contractRows } = await q.query<{ party_id: number | null; rate: number }>(contractSql);
    for (const row of contractRows) {
      if (!row.party_id) continue;
      const list = contractRatesByParty.get(Number(row.party_id)) ?? [];
      list.push(Number(row.rate));
      contractRatesByParty.set(Number(row.party_id), list);
    }
  }

  const usersByParty = new Map<number, Array<{ id: number; config: DoctorCommissionConfig | null }>>();
  for (const u of linkedUsers) {
    const partyId = Number(u.party_id);
    const list = usersByParty.get(partyId) ?? [];
    list.push({ id: Number(u.id), config: parseStoredRawConfig(u.commission_config) });
    usersByParty.set(partyId, list);
  }

  const latestHistoryByParty = new Map<
    number,
    { effectiveFromIso: string; source: string; percent: number; hasConfig: boolean }
  >();
  for (const h of historyRows) {
    const effectiveFromIso =
      h.effective_from instanceof Date
        ? h.effective_from.toISOString()
        : new Date(String(h.effective_from)).toISOString();
    latestHistoryByParty.set(Number(h.party_id), {
      effectiveFromIso,
      source: h.source,
      percent: Number(h.percent),
      hasConfig: h.config !== null && h.config !== undefined,
    });
  }

  const out = new Map<number, DoctorEffectiveCommissionPolicyView>();
  for (const party of doctorParties) {
    const partyId = Number(party.id);
    const legacyPartyPercent = Number(party.commission_percent ?? 0);
    const resolved = resolver(partyId, asOfIso);
    const resolvedConfig = (resolved?.config as DoctorCommissionConfig | null | undefined) ?? null;
    const generalPercent = resolvedConfig
      ? Number(resolvedConfig.defaultPercent)
      : Number(resolved?.percent ?? legacyPartyPercent);
    const basis: CommissionBasis = resolvedConfig?.basis === "invoiced" ? "invoiced" : "collected_cash";
    const basisLabelAr = basis === "invoiced" ? "على الفوترة" : "على التحصيل";
    const deductLabCost = Boolean(resolvedConfig?.deductLabCost);
    const deductMaterialCost = Boolean(resolvedConfig?.deductMaterialCost);
    const { mode, modeLabelAr, customServiceCount, categoryRateCount } = classifyMode(resolvedConfig);

    const latestHistory = latestHistoryByParty.get(partyId) ?? null;
    const partyUsers = usersByParty.get(partyId) ?? [];
    const nonNullUserConfigs = partyUsers
      .map((u) => u.config)
      .filter((cfg): cfg is DoctorCommissionConfig => cfg !== null);

    const conflictReasons: string[] = [];
    if (nonNullUserConfigs.length > 1) {
      const fingerprints = new Set(nonNullUserConfigs.map(normalizedConfigFingerprint));
      if (fingerprints.size > 1) {
        conflictReasons.push("multiple_conflicting_user_configs");
      }
    }

    if (nonNullUserConfigs.length === 1) {
      const singleUserCfg = nonNullUserConfigs[0]!;
      if (!latestHistory && legacyPartyPercent > 0 && legacyPartyPercent !== singleUserCfg.defaultPercent) {
        conflictReasons.push("unrecorded_user_vs_party_conflict");
      } else if (
        latestHistory
        && resolvedConfig
        && normalizedConfigFingerprint(singleUserCfg) !== normalizedConfigFingerprint(resolvedConfig)
      ) {
        conflictReasons.push("user_config_out_of_sync_with_timeline");
      } else if (
        latestHistory
        && !resolvedConfig
        && singleUserCfg.defaultPercent !== generalPercent
      ) {
        conflictReasons.push("user_config_out_of_sync_with_timeline");
      }
    }

    const contractRates = contractRatesByParty.get(partyId) ?? [];
    if (contractRates.some((rate) => Math.abs(rate - generalPercent) > 1e-6)) {
      conflictReasons.push("contract_rate_mismatch");
    }

    const legacyZeroShadowed =
      conflictReasons.length === 0
      && legacyPartyPercent === 0
      && resolvedConfig !== null
      && generalPercent > 0;

    const status = conflictReasons.length > 0 ? "conflict" : "resolved";
    const deductionsAr: string[] = [];
    if (deductLabCost) deductionsAr.push("بعد خصم المعمل");
    if (deductMaterialCost) deductionsAr.push("بعد خصم المواد");

    const summaryAr =
      status === "conflict"
        ? "تعارض في سياسة العمولة يحتاج مراجعة"
        : `${modeLabelAr} ${generalPercent}% · ${basisLabelAr}${
            deductionsAr.length > 0 ? ` · ${deductionsAr.join(" و")}` : ""
          }`;

    const conflictMessageAr =
      conflictReasons.length > 0
        ? conflictReasons.map((code) => CONFLICT_REASON_LABEL[code] ?? code).join(" ")
        : null;

    out.set(partyId, {
      doctorPartyId: partyId,
      status,
      mode,
      modeLabelAr,
      generalPercent,
      customServiceCount,
      categoryRateCount,
      basis,
      basisLabelAr,
      deductLabCost,
      deductMaterialCost,
      effectiveFrom: latestHistory?.effectiveFromIso ?? null,
      source:
        status === "conflict"
          ? "conflict"
          : latestHistory
            ? "commission_timeline"
            : "party_baseline",
      legacyPartyPercent,
      legacyZeroShadowed,
      summaryAr,
      conflictReasons,
      conflictMessageAr,
    });
  }

  return out;
}
