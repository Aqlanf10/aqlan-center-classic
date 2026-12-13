/**
 * M2 slice 95 (G4-1, G4-2, G4-6, G4-8; contract section 15):
 * Canonical historical onboarding, pre-system balance arrangements, pre-system
 * treatment agreements and multi-line historical documents on real PostgreSQL 18.
 */
const activeBearer = { token: null as string | null };
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => ({
    get: (name: string) =>
      name.toLowerCase() === "authorization" && activeBearer.token ? `Bearer ${activeBearer.token}` : null,
  }),
}));

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertRealPostgresUrl, stubPostgresEnv } from "./_setup";
import { openCanonicalInventoryDatabase, type CanonicalInventoryDatabase } from "./_canonical-inventory-fixture";
import { syntheticClaims, syntheticSign } from "./_canonical-ready-fixture";

assertRealPostgresUrl();
stubPostgresEnv();
vi.stubEnv("SESSION_SECRET", "synthetic-canonical-historical-onboarding-secret-95");

const db = await import("../../lib/db");
const slice95 = await import("../../lib/canonical-historical-onboarding");
const documentsDb = await import("../../lib/legacy-treatment-document-db");
const schedules = await import("../../lib/debt-installments-db");
const { clinicDateString } = await import("../../lib/schedule");

const legacyRoute = await import("../../app/api/patients/[id]/legacy/route");
const onboardingRoute = await import("../../app/api/patients/[id]/legacy-onboarding/route");
const arrangementRoute = await import("../../app/api/patients/[id]/legacy-balance-arrangement/route");
const treatmentsRoute = await import("../../app/api/patients/[id]/legacy-treatments/route");
const voidRoute = await import("../../app/api/patients/[id]/legacy-treatments/[agreementId]/void/route");
const docsRoute = await import("../../app/api/patients/[id]/historical-documents/route");
const docsPreviewRoute = await import("../../app/api/patients/[id]/historical-documents/preview/route");
const docsCorrectRoute = await import("../../app/api/patients/[id]/historical-documents/[documentId]/correct/route");

const ACCOUNTS = {
  owner: { username: "SYN-S95-OWNER", role: "admin" },
  clinicalAll: {
    username: "SYN-S95-CLIN-ALL",
    role: "admin",
    doctor: true,
    patientScope: "all",
    grants: {
      "clinical.plans.view": true,
      "finance.invoices.view": true,
      "finance.payments.view": true,
    },
  },
  clinicalOwn: {
    username: "SYN-S95-CLIN-OWN",
    role: "doctor",
    doctor: true,
    patientScope: "own",
    grants: {},
  },
  ledgerReader: {
    username: "SYN-S95-LEDGER",
    role: "doctor",
    doctor: true,
    patientScope: "all",
    grants: { "finance.patient-ledger.view": true },
  },
  legacyRecorder: {
    username: "SYN-S95-LEG-REC",
    role: "doctor",
    doctor: true,
    patientScope: "all",
    grants: { "finance.legacy.record": true },
  },
  legacyOpener: {
    username: "SYN-S95-LEG-OPEN",
    role: "reception",
    patientScope: "all",
    grants: { "finance.patient-ledger.view": true, "finance.legacy.record": true, "finance.opening-balances.manage": true },
  },
  legacyVoider: {
    username: "SYN-S95-LEG-VOID",
    role: "reception",
    patientScope: "all",
    grants: { "finance.legacy.record": true, "finance.legacy.void": true },
  },
  historyRecorder: {
    username: "SYN-S95-HIST-REC",
    role: "reception",
    patientScope: "all",
    grants: { "patients.history.record": true },
  },
  historyPricer: {
    username: "SYN-S95-HIST-PRICE",
    role: "reception",
    patientScope: "all",
    grants: { "patients.history.record": true, "finance.discounts.apply": true },
  },
  historyOverrider: {
    username: "SYN-S95-HIST-OVR",
    role: "reception",
    patientScope: "all",
    grants: {
      "patients.history.record": true,
      "finance.patient-ledger.view": true,
      "finance.discounts.apply": true,
      "finance.discounts.override": true,
      "finance.price-increases.apply": true,
      "finance.opening-balances.manage": true,
    },
  },
  historyCorrector: {
    username: "SYN-S95-HIST-CORR",
    role: "reception",
    patientScope: "all",
    grants: { "patients.history.record": true, "patients.history.correct": true },
  },
  ownWriter: {
    username: "SYN-S95-OWN-WRITER",
    role: "doctor",
    doctor: true,
    patientScope: "own",
    grants: {
      "finance.patient-ledger.view": true,
      "finance.legacy.record": true,
      "finance.legacy.void": true,
      "finance.opening-balances.manage": true,
      "patients.history.record": true,
      "patients.history.correct": true,
    },
  },
  revokable: {
    username: "SYN-S95-REVOKE",
    role: "reception",
    patientScope: "all",
    grants: {
      "finance.patient-ledger.view": true,
      "finance.legacy.record": true,
      "finance.legacy.void": true,
      "patients.history.record": true,
      "patients.history.correct": true,
    },
  },
} as const;

type Key = keyof typeof ACCOUNTS;
let fx: CanonicalInventoryDatabase<Key>;
let seq = 0;
let endoServiceId = 0;
let crownServiceId = 0;
let orthoServiceId = 0;

const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> =>
  (await fx.pool.query(sql, args)).rows as T[];

async function withBearer<T>(key: Key, run: () => Promise<T>): Promise<T> {
  activeBearer.token = syntheticSign(await syntheticClaims(fx.pool, "public", fx.ids[key], 600_000));
  try {
    return await run();
  } finally {
    activeBearer.token = null;
  }
}

async function createPatient(primaryDoctorId: number | null = null): Promise<number> {
  const num = `SYN-S95-${++seq}`;
  return (
    await q<{ id: number }>(
      "INSERT INTO patients(patient_number, full_name, birth_date, primary_doctor_id) VALUES ($1, $2, '1992-04-10', $3) RETURNING id",
      [num, `Synthetic Slice95 ${num}`, primaryDoctorId],
    )
  )[0].id;
}

const terms = (amountMinor: number, dueDate = "2027-02-15") =>
  amountMinor > 0
    ? { mode: "installments" as const, installments: [{ dueDate, amountMinor, kind: "installment" as const }] }
    : { mode: "full" as const, installments: [] };

/**
 * Deterministically tests the post-patient-lock scope check:
 * 1. Holds `UPDATE patients SET primary_doctor_id = NULL WHERE id = $1` inside an open tx.
 * 2. Launches `writer()`, which passes the early unlocked look (READ COMMITTED snapshot before commit
 *    still sees the old `primary_doctor_id`) and blocks on `SELECT ... FROM patients WHERE id = $1 FOR NO KEY UPDATE`.
 * 3. Polls `pg_locks` until a waiter appears on the transaction lock, then commits the removal.
 * 4. Verifies `writer()` wakes up, re-proves ownership after lock, and fails closed as missing (404).
 */
async function runScopeRemovalRace<T>(patientId: number, writer: () => Promise<T>): Promise<unknown> {
  const appPool = db.getPool();
  const locker = await appPool.connect();
  try {
    await locker.query("BEGIN");
    const { rows: [tx] } = await locker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await locker.query("UPDATE patients SET primary_doctor_id = NULL WHERE id = $1", [patientId]);

    const pending = writer().then(
      (val) => ({ resolved: val }),
      (err: unknown) => ({ rejected: err }),
    );

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const { rows } = await appPool.query<{ waiting: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_locks blocked
           JOIN pg_stat_activity act ON act.pid = blocked.pid
           WHERE NOT blocked.granted AND $1 = ANY(pg_blocking_pids(blocked.pid))
         ) AS waiting`,
        [tx.pid],
      );
      if (rows[0]?.waiting) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    await locker.query("COMMIT");
    const outcome = await pending;
    if ("resolved" in outcome) throw new Error(`Expected scope refusal after lock wait, got ${JSON.stringify(outcome.resolved)}`);
    return outcome.rejected;
  } catch (err) {
    await locker.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    locker.release();
  }
}

beforeAll(async () => {
  fx = await openCanonicalInventoryDatabase(db, ACCOUNTS, "owner");
  endoServiceId = (
    await q<{ id: number }>(
      "INSERT INTO services(name, category, price_minor, price_usd_minor, price_configured, is_active) VALUES ('SYN S95 Root Canal', 'rct', 55000, 55000, TRUE, TRUE) RETURNING id",
    )
  )[0].id;
  crownServiceId = (
    await q<{ id: number }>(
      "INSERT INTO services(name, category, price_minor, price_usd_minor, price_configured, is_active) VALUES ('SYN S95 Crown', 'crown', 100000, 100000, TRUE, TRUE) RETURNING id",
    )
  )[0].id;
  orthoServiceId = (
    await q<{ id: number }>(
      "INSERT INTO services(name, category, price_minor, price_configured, is_active) VALUES ('SYN S95 Orthodontics', 'ortho', 210000, TRUE, TRUE) RETURNING id",
    )
  )[0].id;
  await db.openShift({ openedBy: ACCOUNTS.owner.username, opening: { YER: 0, SAR: 0, USD: 0 } });
  await q(
    `INSERT INTO settings(key, value) VALUES
       ('finance.rate.SAR', '140'),
       ('finance.rate.USD', '530'),
       ('workflow.doctor_financial_view', 'true'),
       ('finance.reception_adds_opening_balance', 'false'),
       ('billing.max_discount_percent', '10')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  );
}, 180_000);

afterAll(async () => {
  await fx?.close();
});

describe("15.1 Four historical GET reads — strict clinical allowlist vs finance.patient-ledger.view", () => {
  let ownedPatientId = 0;
  let foreignPatientId = 0;
  let orthoCaseId = 0;

  beforeAll(async () => {
    ownedPatientId = await createPatient(fx.parties.clinicalOwn!);
    foreignPatientId = await createPatient(null);

    // 1. Seed imported legacy archive with unmistakable sentinel money values
    const [lt] = await q<{ id: number }>(
      `INSERT INTO legacy_treatments
         (patient_id, legacy_number, treated_on, doctor_name, service, currency, price_minor, rate, paid_minor, remaining_minor, imported_by)
       VALUES ($1, 901, '2024-06-15', 'د. تاريخي', 'تاج خزفي قديم', 'SAR', 612345, 143.25, 234567, 377778, 'SYN-S95-IMPORT')
       RETURNING id`,
      [ownedPatientId],
    );
    await q(
      `INSERT INTO legacy_payments
         (patient_id, legacy_treatment_id, legacy_number, paid_on, currency, amount_minor, rate, method, cash_box, imported_by)
       VALUES
         ($1, $2, 801, '2024-06-15', 'SAR', 234567, 143.25, 'cash', 'صندوق قديم', 'SYN-S95-IMPORT'),
         ($1, NULL, 802, '2024-07-01', 'SAR', 445566, 143.25, 'cash', 'دفعة يتيمة', 'SYN-S95-IMPORT')`,
      [ownedPatientId, lt.id],
    );

    // 2. Seed open legacy ortho case + standalone pre-system ortho agreement (creating opening + bridging ortho case)
    orthoCaseId = (
      await q<{ id: number }>(
        `INSERT INTO ortho_cases (patient_id, created_by, baseline_kind, baseline_recorded_at, legacy_financial_mode, arches, status)
         VALUES ($1, 'SYN-S95-OWNER', 'legacy', NOW(), 'opening_balance', 'both', 'active')
         RETURNING id`,
        [ownedPatientId],
      )
    )[0].id;

    await slice95.commandCanonicalLegacyTreatmentCreate(await fx.session("owner"), ownedPatientId, {
      serviceId: orthoServiceId,
      scope: "both",
      currency: "YER",
      agreedAmount: "765432",
      previouslyPaidAmount: "123456",
      historicalAsOf: "2025-02-01",
      idempotencyKey: "syn-s95-read-seed-agreement",
    });

    // 3. Seed multi-line historical document on the same patient with distinct sentinel values
    const docDraft = {
      patientId: ownedPatientId,
      currency: "YER",
      items: [
        { serviceId: endoServiceId, quantity: 1, price: "55000", catalogPriceMinor: 55000, toothCode: 16 },
        { serviceId: crownServiceId, quantity: 1, price: "100000", catalogPriceMinor: 100000, toothCode: 26 },
      ],
      discount: "5000",
      discountReason: "خصم تاريخي موثق",
      previouslyPaidAmount: "40000",
      historicalAsOf: "2025-03-10",
      note: "اتفاق تاريخي متعدد",
      idempotencyKey: "syn-s95-read-seed-doc",
      repaymentTerms: terms(110000),
      repaymentRemainingMinor: 110000,
      repaymentVersion: 0,
      repaymentSourceHash: null,
    };
    const ownerSession = await fx.session("owner");
    const seedPreview = await slice95.readCanonicalHistoricalDocumentPreview(ownerSession, ownedPatientId, docDraft);
    await slice95.commandCanonicalHistoricalDocumentCreate(ownerSession, ownedPatientId, {
      ...docDraft,
      repaymentTerms: terms(seedPreview.remainingMinor),
      repaymentRemainingMinor: seedPreview.remainingMinor,
      repaymentVersion: seedPreview.scheduleVersion,
      repaymentSourceHash: seedPreview.sourceHash,
    });
  });

  it("strips every money field, currency, payment and financial source when finance.patient-ledger.view is absent — even with admin role, plans/invoices/payments view and workflow.doctor_financial_view=true", async () => {
    const resLegacy = await withBearer("clinicalAll", () =>
      legacyRoute.GET(new Request(`http://test.invalid/api/patients/${ownedPatientId}/legacy`), {
        params: Promise.resolve({ id: String(ownedPatientId) }),
      }),
    );
    expect(resLegacy.status).toBe(200);
    const bodyLegacy = await resLegacy.json();
    expect(bodyLegacy).toEqual({
      financialIncluded: false,
      treatments: [
        {
          id: expect.any(Number),
          legacyNumber: 901,
          sourceKind: "legacy_import",
          historicalAsOf: null,
          treatedOn: "2024-06-15",
          doctorName: "د. تاريخي",
          service: "تاج خزفي قديم",
        },
      ],
    });
    const rawLegacy = JSON.stringify(bodyLegacy);
    for (const forbidden of ["612345", "234567", "377778", "445566", "143.25", "SAR", "priceMinor", "paidMinor", "remainingMinor", "orphanPayments", "payments"]) {
      expect(rawLegacy).not.toContain(forbidden);
    }

    const resOnboarding = await withBearer("clinicalAll", () =>
      onboardingRoute.GET(
        new Request(`http://test.invalid/api/patients/${ownedPatientId}/legacy-onboarding?caseId=${orthoCaseId}`),
        { params: Promise.resolve({ id: String(ownedPatientId) }) },
      ),
    );
    expect(resOnboarding.status).toBe(200);
    const bodyOnboarding = await resOnboarding.json();
    expect(bodyOnboarding.onboarding).toMatchObject({
      caseId: orthoCaseId,
      legacy: true,
      complete: false,
      financialReference: { state: "restricted", sources: [], clinicalCaseIds: [], hasRecordedSchedule: false },
    });
    expect(bodyOnboarding.onboarding.steps.map((s: { key: string }) => s.key)).toEqual(["baseline"]);

    const resTreatments = await withBearer("clinicalAll", () =>
      treatmentsRoute.GET(new Request(`http://test.invalid/api/patients/${ownedPatientId}/legacy-treatments`), {
        params: Promise.resolve({ id: String(ownedPatientId) }),
      }),
    );
    expect(resTreatments.status).toBe(200);
    const bodyTreatments = await resTreatments.json();
    expect(bodyTreatments.financialIncluded).toBe(false);
    expect(bodyTreatments.access).toEqual({ add: false, edit: false, void: false });
    expect(bodyTreatments.agreements).toHaveLength(1);
    expect(Object.keys(bodyTreatments.agreements[0]).sort()).toEqual([
      "caseId",
      "caseTitle",
      "coverageSite",
      "coverageState",
      "createdAt",
      "createdBy",
      "documentId",
      "historicalAsOf",
      "id",
      "note",
      "patientId",
      "planId",
      "planItemId",
      "serviceId",
      "serviceName",
      "specialty",
      "specialtyLabel",
      "status",
      "toothCode",
      "voidReason",
      "voidedAt",
      "voidedBy",
    ]);
    const rawTreatments = JSON.stringify(bodyTreatments);
    for (const forbidden of ["765432", "123456", "641976", "YER", "currency", "agreedMinor", "previouslyPaidMinor", "remainingMinor", "openingEffect", "openingHistoryId"]) {
      expect(rawTreatments).not.toContain(forbidden);
    }

    const resDocs = await withBearer("clinicalAll", () =>
      docsRoute.GET(new Request(`http://test.invalid/api/patients/${ownedPatientId}/historical-documents`), {
        params: Promise.resolve({ id: String(ownedPatientId) }),
      }),
    );
    expect(resDocs.status).toBe(200);
    const bodyDocs = await resDocs.json();
    expect(bodyDocs.financialIncluded).toBe(false);
    expect(bodyDocs.canCorrect).toBe(false);
    expect(bodyDocs.documents).toHaveLength(1);
    expect(Object.keys(bodyDocs.documents[0]).sort()).toEqual([
      "createdBy",
      "historicalAsOf",
      "history",
      "id",
      "lines",
      "note",
      "patientId",
      "reason",
      "revisionId",
      "version",
    ]);
    expect(Object.keys(bodyDocs.documents[0].lines[0]).sort()).toEqual([
      "agreementId",
      "caseId",
      "description",
      "doctorId",
      "planId",
      "planItemId",
      "serviceId",
      "site",
      "toothCode",
    ]);
    const rawDocs = JSON.stringify(bodyDocs);
    for (const forbidden of [
      "155000",
      "150000",
      "110000",
      "40000",
      "YER",
      "currency",
      "idempotencyKey",
      "totalMinor",
      "discountMinor",
      "discountReason",
      "agreedMinor",
      "previouslyPaidMinor",
      "remainingMinor",
      "unitPriceMinor",
      "netMinor",
      "repayment",
      "sourceHash",
      "openingPrincipalMinor",
      "openingCollectedMinor",
      "openingRemainingMinor",
      "accountDueMinor",
      "scheduleVersion",
      "correctionAvailable",
      "correctionMessage",
    ]) {
      expect(rawDocs).not.toContain(forbidden);
    }
  });

  it("returns the full financial payload with finance.patient-ledger.view and for the protected owner, and derives display controls strictly from grants", async () => {
    for (const actor of ["ledgerReader", "owner"] as const) {
      const s = await fx.session(actor);
      const legacy = await slice95.readCanonicalPatientLegacyArchive(s, ownedPatientId);
      expect(legacy.financialIncluded).toBe(true);
      if (legacy.financialIncluded) {
        expect(legacy.treatments[0]).toMatchObject({ priceMinor: 612345, paidMinor: 234567, remainingMinor: 377778, currency: "SAR" });
        expect(legacy.orphanPayments).toEqual([expect.objectContaining({ legacyNumber: 802, amountMinor: 445566, currency: "SAR" })]);
      }

      const onboarding = await slice95.readCanonicalPatientLegacyOnboarding(s, ownedPatientId, String(orthoCaseId));
      expect(onboarding.onboarding?.financialReference.state).toBe("linked");
      expect(onboarding.onboarding?.financialReference.sources.length).toBeGreaterThan(0);

      const treatments = await slice95.readCanonicalPatientLegacyTreatments(s, ownedPatientId);
      expect(treatments.financialIncluded).toBe(true);
      expect(treatments.agreements[0]).toMatchObject({ agreedMinor: 765432, previouslyPaidMinor: 123456, remainingMinor: 641976, currency: "YER" });

      const docs = await slice95.readCanonicalPatientHistoricalDocuments(s, ownedPatientId);
      expect(docs.financialIncluded).toBe(true);
      expect(docs.documents[0]).toMatchObject({ currency: "YER", agreedMinor: 150000, previouslyPaidMinor: 40000, remainingMinor: 110000 });
    }

    expect((await slice95.readCanonicalPatientLegacyTreatments(await fx.session("legacyRecorder"), ownedPatientId)).access).toEqual({
      add: true,
      edit: false,
      void: false,
    });
    expect((await slice95.readCanonicalPatientLegacyTreatments(await fx.session("legacyOpener"), ownedPatientId)).access).toEqual({
      add: true,
      edit: true,
      void: false,
    });
    expect((await slice95.readCanonicalPatientLegacyTreatments(await fx.session("legacyVoider"), ownedPatientId)).access).toEqual({
      add: true,
      edit: false,
      void: true,
    });
    expect((await slice95.readCanonicalPatientHistoricalDocuments(await fx.session("historyCorrector"), ownedPatientId)).canCorrect).toBe(true);
  });

  it("treats own-scope outside patients identically to missing patients (404) and enforces immediate capability revocation", async () => {
    const ownSession = await fx.session("clinicalOwn");
    expect((await slice95.readCanonicalPatientLegacyArchive(ownSession, ownedPatientId)).financialIncluded).toBe(false);

    for (const target of [foreignPatientId, 2_147_483_000]) {
      for (const read of [
        () => slice95.readCanonicalPatientLegacyArchive(ownSession, target),
        () => slice95.readCanonicalPatientLegacyOnboarding(ownSession, target, null),
        () => slice95.readCanonicalPatientLegacyTreatments(ownSession, target),
        () => slice95.readCanonicalPatientHistoricalDocuments(ownSession, target),
      ]) {
        await expect(read()).rejects.toMatchObject({ code: "patient_not_found" });
      }
    }

    // Revocation: remove finance.patient-ledger.view -> money disappears; remove patientScope -> 403 RECORD_SCOPE_DENIED
    await fx.setGrants("revokable", {}, { patientScope: "all" });
    try {
      const stripped = await slice95.readCanonicalPatientLegacyArchive(await fx.session("revokable"), ownedPatientId);
      expect(stripped.financialIncluded).toBe(false);
      await fx.setGrants("revokable", {}, { patientScope: "none" });
      await expect(slice95.readCanonicalPatientLegacyArchive(await fx.session("revokable"), ownedPatientId)).rejects.toMatchObject({
        message: expect.stringMatching(/RECORD_SCOPE_DENIED$/),
      });
    } finally {
      await fx.setGrants("revokable", ACCOUNTS.revokable.grants, { patientScope: "all" });
    }
  });
});

describe("15.2 Pre-system balance arrangements (POST & PATCH /api/patients/[id]/legacy-balance-arrangement)", () => {
  it("creates and cancels arrangements with in-transaction audits; refuses view grants/labels; enforces own scope and lock race", async () => {
    const patientId = await createPatient(fx.parties.ownWriter!);
    const foreignId = await createPatient(null);
    const today = clinicDateString(new Date(), db.CLINIC_TIME_ZONE);
    await db.setPatientOpeningBalance({
      patientId,
      currency: "YER",
      amountMinor: 200_000,
      asOfDate: "2025-01-01",
      note: "SYN opening",
      createdBy: ACCOUNTS.owner.username,
    });
    await db.setPatientOpeningBalance({
      patientId: foreignId,
      currency: "YER",
      amountMinor: 200_000,
      asOfDate: "2025-01-01",
      note: "SYN foreign opening",
      createdBy: ACCOUNTS.owner.username,
    });

    // View grants & admin label refused (403)
    const deniedPost = await withBearer("clinicalAll", () =>
      arrangementRoute.POST(
        new Request(`http://test.invalid/api/patients/${patientId}/legacy-balance-arrangement`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ currency: "YER", cadence: "per_visit", installmentAmount: "50000" }),
        }),
        { params: Promise.resolve({ id: String(patientId) }) },
      ),
    );
    expect(deniedPost.status).toBe(403);
    await expect(
      slice95.commandCanonicalLegacyBalanceArrangementCreate(await fx.session("ledgerReader"), patientId, {
        currency: "YER",
        cadence: "per_visit",
        installmentAmount: "50000",
      }),
    ).rejects.toMatchObject({ message: expect.stringMatching(/CAPABILITY_DENIED$/) });

    // Create + in-tx audit via HTTP route
    const createdRes = await withBearer("legacyRecorder", () =>
      arrangementRoute.POST(
        new Request(`http://test.invalid/api/patients/${patientId}/legacy-balance-arrangement`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ currency: "YER", cadence: "monthly", installmentAmount: "50000", firstDueDate: today, note: "قسط شهري" }),
        }),
        { params: Promise.resolve({ id: String(patientId) }) },
      ),
    );
    expect(createdRes.status).toBe(201);
    const created = await createdRes.json();
    expect(created).toMatchObject({ currency: "YER", cadence: "monthly", installmentMinor: 50_000, createdBy: ACCOUNTS.legacyRecorder.username });
    const createAudits = await q(
      "SELECT actor, actor_role FROM audit_log WHERE action = 'legacy_balance_arrangement.create' AND entity_id = $1",
      [String(patientId)],
    );
    expect(createAudits).toEqual([{ actor: ACCOUNTS.legacyRecorder.username, actor_role: "doctor" }]);

    // Cancel + in-tx audit via HTTP route
    const cancelRes = await withBearer("legacyRecorder", () =>
      arrangementRoute.PATCH(
        new Request(`http://test.invalid/api/patients/${patientId}/legacy-balance-arrangement`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ arrangementId: created.id, reason: "تعديل خطة التحصيل" }),
        }),
        { params: Promise.resolve({ id: String(patientId) }) },
      ),
    );
    expect(cancelRes.status).toBe(200);
    const cancelAudits = await q(
      "SELECT actor FROM audit_log WHERE action = 'legacy_balance_arrangement.cancel' AND entity_id = $1",
      [String(patientId)],
    );
    expect(cancelAudits).toEqual([{ actor: ACCOUNTS.legacyRecorder.username }]);

    // own outside reads like missing (404)
    const ownSession = await fx.session("ownWriter");
    await expect(
      slice95.commandCanonicalLegacyBalanceArrangementCreate(ownSession, foreignId, {
        currency: "YER",
        cadence: "per_visit",
        installmentAmount: "25000",
      }),
    ).rejects.toMatchObject({ status: 404, code: "patient_not_found" });
    await expect(
      slice95.commandCanonicalLegacyBalanceArrangementCancel(ownSession, foreignId, {
        arrangementId: 999999,
        reason: "خارج النطاق",
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    // Patient-scope lock race: patient leaves ownWriter's scope during the patient lock wait
    const racePatient = await createPatient(fx.parties.ownWriter!);
    await db.setPatientOpeningBalance({
      patientId: racePatient,
      currency: "YER",
      amountMinor: 100_000,
      asOfDate: "2025-01-01",
      note: "SYN race",
      createdBy: ACCOUNTS.owner.username,
    });
    const raceErr = await runScopeRemovalRace(racePatient, () =>
      slice95.commandCanonicalLegacyBalanceArrangementCreate(ownSession, racePatient, {
        currency: "YER",
        cadence: "per_visit",
        installmentAmount: "25000",
      }),
    );
    expect(raceErr).toMatchObject({ status: 404, code: "patient_not_found" });
    expect(await q("SELECT 1 FROM legacy_balance_arrangements WHERE patient_id = $1", [racePatient])).toEqual([]);
    expect(
      await q("SELECT 1 FROM audit_log WHERE action = 'legacy_balance_arrangement.create' AND entity_id = $1", [String(racePatient)]),
    ).toEqual([]);
  });
});

describe("15.2 Pre-system treatment agreements (preview, create, void preview, void)", () => {
  it("supports preview, first opening regardless of reception toggle, finance.opening-balances.manage gate, repaymentTerms, replay, ordinary & manager_authorized void, scope race and revocation", async () => {
    const patientId = await createPatient(fx.parties.ownWriter!);
    const foreignId = await createPatient(null);

    const firstBody = {
      serviceId: crownServiceId,
      toothCode: 16,
      currency: "YER",
      agreedAmount: "100000",
      previouslyPaidAmount: "20000",
      historicalAsOf: "2025-01-15",
      idempotencyKey: "syn-s95-leg-treat-1",
      repaymentTerms: terms(80000),
      repaymentRemainingMinor: 80000,
    };

    // Preview on read-only snapshot writes nothing
    const preview1 = await slice95.readCanonicalLegacyTreatmentPreview(await fx.session("legacyRecorder"), patientId, firstBody);
    expect(preview1).toMatchObject({
      refusal: null,
      replayed: false,
      preview: { opening: { effect: "created", afterMinor: 80000 } },
    });
    expect(await q("SELECT 1 FROM legacy_treatment_agreements WHERE patient_id = $1", [patientId])).toEqual([]);

    // First opening succeeds for legacyRecorder (doctor role, reception toggle=false) with repaymentTerms via branded actor
    const created1 = await slice95.commandCanonicalLegacyTreatmentCreate(await fx.session("legacyRecorder"), patientId, firstBody);
    expect(created1).toMatchObject({ replayed: false, agreement: { remainingMinor: 80000, openingEffect: "created", status: "live" } });
    expect((await schedules.listDebtRepayments(patientId, "2026-11-08"))[0]).toMatchObject({ remainingMinor: 80000 });

    // Idempotent replay returns replayed: true (HTTP 200)
    const replayRes = await withBearer("legacyRecorder", () =>
      treatmentsRoute.POST(
        new Request(`http://test.invalid/api/patients/${patientId}/legacy-treatments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(firstBody),
        }),
        { params: Promise.resolve({ id: String(patientId) }) },
      ),
    );
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toMatchObject({ replayed: true, agreement: { id: created1.agreement.id } });

    // Second unpaid agreement: refused without finance.opening-balances.manage, accepted with it
    const secondBody = {
      serviceId: crownServiceId,
      toothCode: 26,
      currency: "YER",
      agreedAmount: "100000",
      previouslyPaidAmount: "0",
      historicalAsOf: "2025-01-20",
      idempotencyKey: "syn-s95-leg-treat-2",
    };
    const previewDenied = await slice95.readCanonicalLegacyTreatmentPreview(await fx.session("legacyRecorder"), patientId, secondBody);
    expect(previewDenied).toMatchObject({ refusal: "opening_edit_forbidden", preview: null });
    await expect(
      slice95.commandCanonicalLegacyTreatmentCreate(await fx.session("legacyRecorder"), patientId, secondBody),
    ).rejects.toMatchObject({ status: 403, code: "opening_edit_forbidden" });

    const previewAllowed = await slice95.readCanonicalLegacyTreatmentPreview(await fx.session("legacyOpener"), patientId, secondBody);
    expect(previewAllowed).toMatchObject({ refusal: null, preview: { opening: { effect: "increased" } } });
    const created2 = await slice95.commandCanonicalLegacyTreatmentCreate(await fx.session("legacyOpener"), patientId, secondBody);
    expect(created2).toMatchObject({ replayed: false, agreement: { openingEffect: "increased", remainingMinor: 100000 } });

    // Adjacent grants & admin label refused on create and void
    for (const actor of ["clinicalAll", "ledgerReader", "historyRecorder"] as const) {
      await expect(
        slice95.commandCanonicalLegacyTreatmentCreate(await fx.session(actor), patientId, firstBody),
      ).rejects.toMatchObject({ message: expect.stringMatching(/CAPABILITY_DENIED$/) });
    }
    for (const actor of ["clinicalAll", "legacyRecorder", "historyCorrector"] as const) {
      await expect(
        slice95.readCanonicalLegacyTreatmentVoidPreview(await fx.session(actor), String(patientId), String(created2.agreement.id), ["ordinary"]),
      ).rejects.toMatchObject({ message: expect.stringMatching(/CAPABILITY_DENIED$/) });
      await expect(
        slice95.commandCanonicalLegacyTreatmentVoid(await fx.session(actor), String(patientId), String(created2.agreement.id), {
          reason: "رفض صلاحية مجاورة",
        }),
      ).rejects.toMatchObject({ message: expect.stringMatching(/CAPABILITY_DENIED$/) });
    }

    // Ordinary void (no collections yet): reception-labelled legacyVoider voids created1 cleanly
    const voidPreviewOrd = await slice95.readCanonicalLegacyTreatmentVoidPreview(
      await fx.session("legacyVoider"),
      String(patientId),
      String(created1.agreement.id),
      ["ordinary"],
    );
    expect(voidPreviewOrd.preview).toMatchObject({ canVoid: true, openingPrincipalBeforeMinor: 180000, openingPrincipalAfterMinor: 100000 });
    const voidedOrd = await slice95.commandCanonicalLegacyTreatmentVoid(
      await fx.session("legacyVoider"),
      String(patientId),
      String(created1.agreement.id),
      { reason: "تصحيح اتفاق غير محصل", mode: "ordinary", previewToken: voidPreviewOrd.preview.previewToken },
    );
    expect(voidedOrd.agreement.status).toBe("void");
    expect(await q("SELECT billing_status FROM plan_items WHERE id = $1", [created1.agreement.planItemId])).toEqual([
      { billing_status: "needs_financial_review" },
    ]);

    // Add another agreement (#3) so total opening is 200,000, collect 50,000 -> ordinary void refuses, manager_authorized succeeds!
    const created3 = await slice95.commandCanonicalLegacyTreatmentCreate(await fx.session("legacyOpener"), patientId, {
      serviceId: endoServiceId,
      toothCode: 36,
      currency: "YER",
      agreedAmount: "100000",
      previouslyPaidAmount: "0",
      historicalAsOf: "2025-01-25",
      idempotencyKey: "syn-s95-leg-treat-3",
    });
    await db.recordPayment({
      patientId,
      invoiceId: null,
      openingCurrency: "YER",
      kind: "payment",
      amountMinor: 50000,
      currency: "YER",
      baseCurrency: "YER",
      exchangeRate: 1,
      method: "cash",
      note: null,
      createdBy: ACCOUNTS.owner.username,
    });

    await expect(
      slice95.commandCanonicalLegacyTreatmentVoid(await fx.session("legacyVoider"), String(patientId), String(created3.agreement.id), {
        reason: "محاولة إبطال عادي بعد التحصيل",
        mode: "ordinary",
      }),
    ).rejects.toMatchObject({ status: 409, code: "opening_collected", reason: "opening_collected" });

    const mgrPreviewRes = await withBearer("legacyVoider", () =>
      voidRoute.GET(
        new Request(`http://test.invalid/api/patients/${patientId}/legacy-treatments/${created3.agreement.id}/void?mode=manager_authorized`),
        { params: Promise.resolve({ id: String(patientId), agreementId: String(created3.agreement.id) }) },
      ),
    );
    expect(mgrPreviewRes.status).toBe(200);
    const mgrPreview = (await mgrPreviewRes.json()).preview;
    expect(mgrPreview).toMatchObject({ canVoid: true, netCollectionsMinor: 50000, openingPrincipalAfterMinor: 100000 });

    const mgrVoidRes = await withBearer("legacyVoider", () =>
      voidRoute.POST(
        new Request(`http://test.invalid/api/patients/${patientId}/legacy-treatments/${created3.agreement.id}/void`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            reason: "إبطال بصلاحية finance.legacy.void مع وجود تحصيل مغطى",
            mode: "manager_authorized",
            previewToken: mgrPreview.previewToken,
          }),
        }),
        { params: Promise.resolve({ id: String(patientId), agreementId: String(created3.agreement.id) }) },
      ),
    );
    expect(mgrVoidRes.status).toBe(200);
    expect((await mgrVoidRes.json()).agreement.status).toBe("void");

    // own outside reads like missing (404)
    const ownSession = await fx.session("ownWriter");
    await expect(slice95.readCanonicalLegacyTreatmentPreview(ownSession, foreignId, firstBody)).rejects.toMatchObject({
      status: 404,
      code: "no_patient",
    });
    await expect(slice95.commandCanonicalLegacyTreatmentCreate(ownSession, foreignId, firstBody)).rejects.toMatchObject({
      status: 404,
      code: "no_patient",
    });
    await expect(slice95.readCanonicalLegacyTreatmentVoidPreview(ownSession, String(foreignId), "1", ["ordinary"])).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
    await expect(
      slice95.commandCanonicalLegacyTreatmentVoid(ownSession, String(foreignId), "1", { reason: "خارج النطاق" }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    // Scope removal lock race on create and void
    const raceCreatePatient = await createPatient(fx.parties.ownWriter!);
    const createRaceErr = await runScopeRemovalRace(raceCreatePatient, () =>
      slice95.commandCanonicalLegacyTreatmentCreate(ownSession, raceCreatePatient, {
        ...firstBody,
        idempotencyKey: "syn-s95-race-treat-create",
      }),
    );
    expect(createRaceErr).toMatchObject({ status: 404, code: "no_patient" });
    expect(await q("SELECT 1 FROM legacy_treatment_agreements WHERE patient_id = $1", [raceCreatePatient])).toEqual([]);

    const raceVoidPatient = await createPatient(fx.parties.ownWriter!);
    const seededForVoidRace = await slice95.commandCanonicalLegacyTreatmentCreate(ownSession, raceVoidPatient, {
      ...firstBody,
      idempotencyKey: "syn-s95-race-treat-seed",
    });
    const voidRaceErr = await runScopeRemovalRace(raceVoidPatient, () =>
      slice95.commandCanonicalLegacyTreatmentVoid(ownSession, String(raceVoidPatient), String(seededForVoidRace.agreement.id), {
        reason: "سباق سحب النطاق أثناء الإبطال",
      }),
    );
    expect(voidRaceErr).toMatchObject({ status: 404, code: "not_found" });
    expect(await q("SELECT status FROM legacy_treatment_agreements WHERE id = $1", [seededForVoidRace.agreement.id])).toEqual([
      { status: "live" },
    ]);

    // Revocation
    await fx.setGrants("revokable", {}, { patientScope: "all" });
    try {
      await expect(
        slice95.commandCanonicalLegacyTreatmentCreate(await fx.session("revokable"), patientId, firstBody),
      ).rejects.toMatchObject({ message: expect.stringMatching(/CAPABILITY_DENIED$/) });
      await expect(
        slice95.commandCanonicalLegacyTreatmentVoid(await fx.session("revokable"), String(patientId), String(created2.agreement.id), {
          reason: "سحب الصلاحية",
        }),
      ).rejects.toMatchObject({ message: expect.stringMatching(/CAPABILITY_DENIED$/) });
    } finally {
      await fx.setGrants("revokable", ACCOUNTS.revokable.grants, { patientScope: "all" });
    }
  });
});

describe("15.2 Multi-line historical documents (preview, create with G4-1 price grants, correct)", () => {
  const buildDoc = (
    patientId: number,
    key: string,
    overrides: Partial<{
      endoPrice: string;
      orthoPrice: string;
      discount: string;
      discountReason: string | null;
      priceReason: string | null;
      previouslyPaidAmount: string;
      remainingMinor: number;
      repaymentVersion: number;
      repaymentSourceHash: string | null;
    }> = {},
  ) => {
    const endoPrice = overrides.endoPrice ?? "55000";
    const orthoPrice = overrides.orthoPrice ?? "210000";
    const discount = overrides.discount ?? "0";
    const paid = overrides.previouslyPaidAmount ?? "65000";
    const total = Number(endoPrice) + Number(orthoPrice);
    const remaining = overrides.remainingMinor ?? total - Number(discount) - Number(paid);
    return {
      patientId,
      currency: "YER",
      items: [
        {
          serviceId: endoServiceId,
          quantity: 1,
          price: endoPrice,
          catalogPriceMinor: 55000,
          toothCode: 16,
          ...(overrides.priceReason ? { priceReason: overrides.priceReason } : {}),
        },
        { serviceId: orthoServiceId, quantity: 1, price: orthoPrice, catalogPriceMinor: 210000, scope: "both" },
      ],
      discount,
      discountReason: overrides.discountReason ?? null,
      previouslyPaidAmount: paid,
      historicalAsOf: "2025-05-01",
      note: null,
      idempotencyKey: key,
      repaymentTerms: terms(remaining),
      repaymentRemainingMinor: remaining,
      repaymentVersion: overrides.repaymentVersion ?? 0,
      repaymentSourceHash: overrides.repaymentSourceHash ?? null,
    };
  };

  it("enforces G4-1 price grants on preview & create, existing-opening guard, idempotency replay, correction authority, scope race and revocation", async () => {
    const pCatalog = await createPatient(fx.parties.ownWriter!);
    const foreignId = await createPatient(null);

    // 1. Catalogue prices: historyRecorder (patients.history.record alone) previews, creates, and replays
    const catalogCmd = buildDoc(pCatalog, "syn-s95-doc-catalog-1");
    const previewRes = await withBearer("historyRecorder", () =>
      docsPreviewRoute.POST(
        new Request(`http://test.invalid/api/patients/${pCatalog}/historical-documents/preview`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(catalogCmd),
        }),
        { params: Promise.resolve({ id: String(pCatalog) }) },
      ),
    );
    expect(previewRes.status).toBe(200);
    expect(await previewRes.json()).toMatchObject({ remainingMinor: 200000, openingPrincipalMinor: 200000 });

    const createRes = await withBearer("historyRecorder", () =>
      docsRoute.POST(
        new Request(`http://test.invalid/api/patients/${pCatalog}/historical-documents`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(catalogCmd),
        }),
        { params: Promise.resolve({ id: String(pCatalog) }) },
      ),
    );
    expect(createRes.status).toBe(201);
    const createdCatalog = await createRes.json();
    expect(createdCatalog).toMatchObject({ replayed: false, document: { version: 1, remainingMinor: 200000 } });

    const replayRes = await withBearer("historyRecorder", () =>
      docsRoute.POST(
        new Request(`http://test.invalid/api/patients/${pCatalog}/historical-documents`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(catalogCmd),
        }),
        { params: Promise.resolve({ id: String(pCatalog) }) },
      ),
    );
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toMatchObject({ replayed: true, document: { id: createdCatalog.document.id } });

    // 2. Existing opening guard on pCatalog: historyRecorder (no finance.opening-balances.manage) refused (403); historyOverrider accepted
    const secondOnExisting = {
      ...catalogCmd,
      items: [{ serviceId: crownServiceId, quantity: 1, price: "100000", catalogPriceMinor: 100000, toothCode: 26 }],
      previouslyPaidAmount: "20000",
      idempotencyKey: "syn-s95-doc-existing-opening",
    };
    await expect(
      slice95.readCanonicalHistoricalDocumentPreview(await fx.session("historyRecorder"), pCatalog, secondOnExisting),
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      slice95.commandCanonicalHistoricalDocumentCreate(await fx.session("historyRecorder"), pCatalog, secondOnExisting),
    ).rejects.toMatchObject({ code: "unauthorized" });

    const existingPreview = await slice95.readCanonicalHistoricalDocumentPreview(
      await fx.session("historyOverrider"),
      pCatalog,
      secondOnExisting,
    );
    const savedSecond = await slice95.commandCanonicalHistoricalDocumentCreate(await fx.session("historyOverrider"), pCatalog, {
      ...secondOnExisting,
      repaymentRemainingMinor: existingPreview.remainingMinor,
      repaymentVersion: existingPreview.scheduleVersion,
      repaymentSourceHash: existingPreview.sourceHash,
      repaymentTerms: terms(existingPreview.remainingMinor),
    });
    expect(savedSecond.document.remainingMinor).toBe(80000);

    // 3. G4-1 Discount within 10% ceiling (15,000 on 265,000 ~ 5.66%): refused without finance.discounts.apply, accepted with it
    const pDiscount = await createPatient(null);
    const withinCeiling = buildDoc(pDiscount, "syn-s95-doc-disc-within", {
      discount: "15000",
      discountReason: "خصم ضمن السقف",
    });
    await expect(
      slice95.readCanonicalHistoricalDocumentPreview(await fx.session("historyRecorder"), pDiscount, withinCeiling),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      slice95.commandCanonicalHistoricalDocumentCreate(await fx.session("historyRecorder"), pDiscount, withinCeiling),
    ).rejects.toMatchObject({ code: "invalid" });
    const savedWithin = await slice95.commandCanonicalHistoricalDocumentCreate(
      await fx.session("historyPricer"),
      pDiscount,
      withinCeiling,
    );
    expect(savedWithin.document.discountMinor).toBe(15000);

    // 4. G4-1 Discount above 10% ceiling (50,000 on 265,000 ~ 18.87%): refused with finance.discounts.apply alone, accepted with finance.discounts.override
    const pOverride = await createPatient(null);
    const aboveCeiling = buildDoc(pOverride, "syn-s95-doc-disc-override", {
      discount: "50000",
      discountReason: "تجاوز سقف معتمد",
    });
    await expect(
      slice95.readCanonicalHistoricalDocumentPreview(await fx.session("historyPricer"), pOverride, aboveCeiling),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      slice95.commandCanonicalHistoricalDocumentCreate(await fx.session("historyPricer"), pOverride, aboveCeiling),
    ).rejects.toMatchObject({ code: "invalid" });
    const savedOverride = await slice95.commandCanonicalHistoricalDocumentCreate(
      await fx.session("historyOverrider"),
      pOverride,
      aboveCeiling,
    );
    expect(savedOverride.document.discountMinor).toBe(50000);

    // 5. G4-1 Price increase above catalogue (65,000 > 55,000): refused without finance.price-increases.apply, accepted with it
    const pIncrease = await createPatient(null);
    const priceIncrease = buildDoc(pIncrease, "syn-s95-doc-price-inc", {
      endoPrice: "65000",
      priceReason: "حالة معقدة موثقة",
    });
    await expect(
      slice95.readCanonicalHistoricalDocumentPreview(await fx.session("historyPricer"), pIncrease, priceIncrease),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      slice95.commandCanonicalHistoricalDocumentCreate(await fx.session("historyPricer"), pIncrease, priceIncrease),
    ).rejects.toMatchObject({ code: "invalid" });
    const savedIncrease = await slice95.commandCanonicalHistoricalDocumentCreate(
      await fx.session("historyOverrider"),
      pIncrease,
      priceIncrease,
    );
    expect(savedIncrease.document.totalMinor).toBe(275000);

    // 6. Correction: patients.history.record alone and admin label refused (403); patients.history.correct appends v2, adjusts opening & replays
    const [viewBefore] = await documentsDb.listHistoricalDocuments(pOverride);
    const newRemaining = viewBefore.openingRemainingMinor + savedOverride.document.previouslyPaidMinor - 90000;
    const correctionBody = {
      idempotencyKey: "syn-s95-doc-correct-1",
      expectedVersion: savedOverride.document.version,
      expectedSourceHash: viewBefore.sourceHash,
      prices: savedOverride.document.lines.map((l) => String(l.unitPriceMinor)),
      discount: String(savedOverride.document.discountMinor),
      discountReason: savedOverride.document.discountReason,
      previouslyPaidAmount: "90000",
      historicalAsOf: savedOverride.document.historicalAsOf,
      note: "تصحيح المدفوع التاريخي",
      reason: "مراجعة إيصال ورقي قديم",
      repaymentTerms: terms(newRemaining),
      repaymentRemainingMinor: newRemaining,
      repaymentVersion: viewBefore.scheduleVersion,
    };

    for (const actor of ["historyRecorder", "clinicalAll", "legacyRecorder"] as const) {
      await expect(
        slice95.commandCanonicalHistoricalDocumentCorrect(
          await fx.session(actor),
          pOverride,
          savedOverride.document.id,
          correctionBody,
        ),
      ).rejects.toMatchObject({ message: expect.stringMatching(/CAPABILITY_DENIED$/) });
    }

    const corrRes = await withBearer("historyCorrector", () =>
      docsCorrectRoute.POST(
        new Request(`http://test.invalid/api/patients/${pOverride}/historical-documents/${savedOverride.document.id}/correct`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(correctionBody),
        }),
        { params: Promise.resolve({ id: String(pOverride), documentId: String(savedOverride.document.id) }) },
      ),
    );
    expect(corrRes.status).toBe(200);
    const corrected = await corrRes.json();
    expect(corrected).toMatchObject({ replayed: false, document: { version: 2, previouslyPaidMinor: 90000, remainingMinor: newRemaining } });
    expect(
      await q("SELECT amount_minor::text FROM patient_opening_balances WHERE patient_id = $1 AND currency = 'YER'", [pOverride]),
    ).toEqual([{ amount_minor: String(newRemaining) }]);
    expect(
      await q("SELECT actor FROM audit_log WHERE action = 'legacy_document.correct' AND entity_id = $1", [String(pOverride)]),
    ).toEqual([{ actor: ACCOUNTS.historyCorrector.username }]);

    // Replay of correction
    const corrReplay = await slice95.commandCanonicalHistoricalDocumentCorrect(
      await fx.session("historyCorrector"),
      pOverride,
      savedOverride.document.id,
      correctionBody,
    );
    expect(corrReplay).toMatchObject({ replayed: true, document: { version: 2 } });

    // 7. own outside reads like missing (404) & scope removal lock races on create and correct
    const ownSession = await fx.session("ownWriter");
    await expect(
      slice95.readCanonicalHistoricalDocumentPreview(ownSession, foreignId, buildDoc(foreignId, "syn-s95-foreign-prev")),
    ).rejects.toMatchObject({ code: "missing" });
    await expect(
      slice95.commandCanonicalHistoricalDocumentCreate(ownSession, foreignId, buildDoc(foreignId, "syn-s95-foreign-create")),
    ).rejects.toMatchObject({ code: "missing" });
    await expect(
      slice95.commandCanonicalHistoricalDocumentCorrect(ownSession, foreignId, 1, correctionBody),
    ).rejects.toMatchObject({ code: "missing" });

    const raceDocCreatePatient = await createPatient(fx.parties.ownWriter!);
    const docCreateRaceErr = await runScopeRemovalRace(raceDocCreatePatient, () =>
      slice95.commandCanonicalHistoricalDocumentCreate(
        ownSession,
        raceDocCreatePatient,
        buildDoc(raceDocCreatePatient, "syn-s95-race-doc-create"),
      ),
    );
    expect(docCreateRaceErr).toMatchObject({ code: "missing" });
    expect(await q("SELECT 1 FROM legacy_treatment_documents WHERE patient_id = $1", [raceDocCreatePatient])).toEqual([]);

    const raceDocCorrectPatient = await createPatient(fx.parties.ownWriter!);
    const seededDoc = await slice95.commandCanonicalHistoricalDocumentCreate(
      ownSession,
      raceDocCorrectPatient,
      buildDoc(raceDocCorrectPatient, "syn-s95-race-doc-seed"),
    );
    const [raceView] = await documentsDb.listHistoricalDocuments(raceDocCorrectPatient);
    const raceCorrRemaining = raceView.openingRemainingMinor + seededDoc.document.previouslyPaidMinor - 75000;
    const docCorrectRaceErr = await runScopeRemovalRace(raceDocCorrectPatient, () =>
      slice95.commandCanonicalHistoricalDocumentCorrect(ownSession, raceDocCorrectPatient, seededDoc.document.id, {
        idempotencyKey: "syn-s95-race-doc-correct",
        expectedVersion: 1,
        expectedSourceHash: raceView.sourceHash,
        prices: seededDoc.document.lines.map((l) => String(l.unitPriceMinor)),
        discount: "0",
        discountReason: null,
        previouslyPaidAmount: "75000",
        historicalAsOf: seededDoc.document.historicalAsOf,
        note: null,
        reason: "سباق سحب النطاق أثناء التصحيح",
        repaymentTerms: terms(raceCorrRemaining),
        repaymentRemainingMinor: raceCorrRemaining,
        repaymentVersion: raceView.scheduleVersion,
      }),
    );
    expect(docCorrectRaceErr).toMatchObject({ code: "missing" });
    expect(
      await q("SELECT max(version)::int AS version FROM legacy_treatment_document_revisions WHERE document_id = $1", [
        seededDoc.document.id,
      ]),
    ).toEqual([{ version: 1 }]);

    // 8. Revocation on document create & correct
    await fx.setGrants("revokable", {}, { patientScope: "all" });
    try {
      await expect(
        slice95.commandCanonicalHistoricalDocumentCreate(
          await fx.session("revokable"),
          pCatalog,
          buildDoc(pCatalog, "syn-s95-revoked-doc"),
        ),
      ).rejects.toMatchObject({ message: expect.stringMatching(/CAPABILITY_DENIED$/) });
      await expect(
        slice95.commandCanonicalHistoricalDocumentCorrect(await fx.session("revokable"), pOverride, savedOverride.document.id, correctionBody),
      ).rejects.toMatchObject({ message: expect.stringMatching(/CAPABILITY_DENIED$/) });
    } finally {
      await fx.setGrants("revokable", ACCOUNTS.revokable.grants, { patientScope: "all" });
    }
  });
});
