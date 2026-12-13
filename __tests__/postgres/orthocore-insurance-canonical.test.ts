/**
 * OrthoCore & Insurance Canonical Acceptance — Real PostgreSQL 18 verification:
 *   1. Multi-currency Insurance company management, invoice approval (Dr Insurer Receivable / Cr Patient AR),
 *      cash settlement open-shift enforcement, transfer settlement, and per-currency receivables statement.
 *   2. OrthoCore canonical workspace hydration, patientScope ('own' vs 'all') isolation,
 *      financialReference redaction without `finance.invoices.view`, and adjustment draft/lock/reopen governance.
 *   3. OrthoCore privacy presets, blind-entry assistant write isolation (no clinical readback),
 *      and sovereign-owner protection on OWNER_ONLY_PERMISSIONS.
 * Synthetic data only.
 */
vi.mock("server-only", () => ({}));
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { VerifiedDurableSession } from "../../lib/staff-durable-session";
import { assertRealPostgresUrl, stubPostgresEnv } from "./_setup";
import {
  openCanonicalInventoryDatabase,
  type CanonicalInventoryDatabase,
} from "./_canonical-inventory-fixture";

let activeEnvelope:
  | { kind: "canonical"; handle: VerifiedDurableSession }
  | { kind: "denied" } = { kind: "denied" };
vi.mock("../../lib/staff-session-admission", () => ({
  selectRequestStaffEnvelope: async () => activeEnvelope,
}));

assertRealPostgresUrl();
stubPostgresEnv();
vi.stubEnv("SESSION_SECRET", "synthetic-orthocore-insurance-canonical-secret-2026");

const db = await import("../../lib/db");
const insRoutes = await import("../../lib/canonical-insurance");
const orthoRoutes = await import("../../lib/canonical-orthocore");

const ACCOUNTS = {
  owner: { username: "SYN-OI-OWNER", role: "admin" },
  orthoDoctorOwn: {
    username: "SYN-OI-DOC-OWN",
    role: "doctor",
    doctor: true,
    patientScope: "own",
    grants: {
      "clinical.ortho.view": true,
      "clinical.ortho.edit": true,
    },
  },
  blindAssistant: {
    username: "SYN-OI-BLIND-AST",
    role: "assistant",
    patientScope: "all",
    grants: {
      "clinical.ortho.view": true,
      "clinical.ortho.edit": true,
    },
  },
  frontDeskBilling: {
    username: "SYN-OI-BILLING",
    role: "reception",
    patientScope: "all",
    grants: {
      "finance.invoices.view": true,
      "finance.invoices.create": true,
      "finance.payments.collect": true,
    },
  },
  financeReporter: {
    username: "SYN-OI-FIN-REP",
    role: "accountant",
    patientScope: "none",
    grants: {
      "reports.financial.view": true,
    },
  },
  delegatedAdmin: {
    username: "SYN-OI-DEL-ADMIN",
    role: "admin",
    patientScope: "all",
    grants: {
      "staff.view": true,
      "staff.permissions.edit": true,
    },
  },
} as const;

type Key = keyof typeof ACCOUNTS;
let fx: CanonicalInventoryDatabase<Key>;

async function asActor<T>(key: Key, fn: () => Promise<T>): Promise<T> {
  activeEnvelope = { kind: "canonical", handle: await fx.session(key) };
  try {
    return await fn();
  } finally {
    activeEnvelope = { kind: "denied" };
  }
}

function jsonReq(url: string, method: string, body?: unknown, headers?: Record<string, string>): Request {
  return new Request(url, {
    method,
    headers: {
      "content-type": "application/json",
      ...(headers ?? {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

beforeAll(async () => {
  fx = await openCanonicalInventoryDatabase(db, ACCOUNTS, "owner");
}, 180_000);

afterAll(async () => {
  await fx?.close();
}, 60_000);

describe("Canonical Insurance & OrthoCore acceptance on PostgreSQL 18", () => {
  it("enforces multi-currency insurance approvals, open-shift cash guard, and per-currency receivables", async () => {
    // Non-manager cannot create an insurance company
    const deniedCreate = await asActor("frontDeskBilling", () =>
      insRoutes.canonicalInsuranceCompaniesPost(
        jsonReq("http://localhost/api/insurance/companies", "POST", {
          name: "SYN شركة مرفوضة",
          defaultCurrency: "USD",
        }),
      ),
    );
    expect(deniedCreate?.status).toBe(403);

    // Owner creates USD insurer
    const createdCompanyRes = await asActor("owner", () =>
      insRoutes.canonicalInsuranceCompaniesPost(
        jsonReq("http://localhost/api/insurance/companies", "POST", {
          name: "SYN المتحدة للتأمين الطبي",
          code: "SYN-USD-INS",
          defaultCurrency: "USD",
          defaultCoveragePercent: 80,
          receivableAccountCode: "1202",
          settlementAssetAccountCode: "1111",
        }),
      ),
    );
    expect(createdCompanyRes?.status).toBe(201);
    const { company } = (await createdCompanyRes!.json()) as { company: { id: number } };

    // Create synthetic patient and USD invoice ($500.00 = 50_000 minor)
    const patient = await db.createPatient({
      fullName: "SYN مريض تأمين دولاري",
      phone: "770001122",
      altPhone: null,
      gender: "male",
      birthYear: null,
      address: null,
      medicalAlert: null,
      note: null,
    });
    const { rows: [invRow] } = await fx.pool.query<{ id: number }>(
      `INSERT INTO invoices (invoice_number, patient_id, base_currency, discount_minor, total_minor, status, created_by)
       VALUES ('SYN-INV-USD-1', $1, 'USD', 0, 50000, 'open', 'SYN-OI-OWNER')
       RETURNING id`,
      [patient.id],
    );

    // Record $400.00 USD insurance approval with idempotency key
    const approvalReq = () =>
      jsonReq(
        "http://localhost/api/insurance/approvals",
        "POST",
        {
          insuranceCompanyId: company.id,
          invoiceId: invRow.id,
          approvalNumber: "SYN-APR-001",
          approvalDate: "2026-12-01",
          approvedMinor: 40000,
          currency: "USD",
        },
        { "idempotency-key": "syn-ins-apr-key-1" },
      );

    const aprRes1 = await asActor("frontDeskBilling", () =>
      insRoutes.canonicalInsuranceApprovalsPost(approvalReq()),
    );
    expect(aprRes1?.status).toBe(201);
    const aprBody1 = (await aprRes1!.json()) as {
      approval: { id: number; approvedMinor: number; insurerRemainingMinor: number };
      replayed: boolean;
    };
    expect(aprBody1.replayed).toBe(false);
    expect(aprBody1.approval.approvedMinor).toBe(40000);
    expect(aprBody1.approval.insurerRemainingMinor).toBe(40000);

    // Idempotent replay returns 200 without duplicating journal entries
    const aprRes2 = await asActor("frontDeskBilling", () =>
      insRoutes.canonicalInsuranceApprovalsPost(approvalReq()),
    );
    expect(aprRes2?.status).toBe(200);
    expect(((await aprRes2!.json()) as { replayed: boolean }).replayed).toBe(true);

    // Cash insurer settlement WITHOUT an open shift must fail with 409 open_shift_required
    const cashNoShift = await asActor("frontDeskBilling", () =>
      insRoutes.canonicalInsurancePaymentsPost(
        jsonReq("http://localhost/api/insurance/payments", "POST", {
          approvalId: aprBody1.approval.id,
          kind: "payment",
          amountMinor: 15000,
          currency: "USD",
          method: "cash",
          paymentDate: "2026-12-02",
        }),
      ),
    );
    expect(cashNoShift?.status).toBe(409);
    expect(((await cashNoShift!.json()) as { code: string }).code).toBe("open_shift_required");

    // Bank transfer settlement ($250.00 USD) succeeds without cashier shift
    const transferPay = await asActor("frontDeskBilling", () =>
      insRoutes.canonicalInsurancePaymentsPost(
        jsonReq(
          "http://localhost/api/insurance/payments",
          "POST",
          {
            approvalId: aprBody1.approval.id,
            kind: "payment",
            amountMinor: 25000,
            currency: "USD",
            method: "transfer",
            paymentDate: "2026-12-02",
            referenceNumber: "SYN-WIRE-9001",
          },
          { "idempotency-key": "syn-ins-pay-key-1" },
        ),
      ),
    );
    expect(transferPay?.status).toBe(201);

    // Receivables statement read under reports.financial.view shows exact USD remaining ($150.00 = 15_000 minor)
    const recRes = await asActor("financeReporter", () =>
      insRoutes.canonicalInsuranceReceivablesGet(
        new Request(`http://localhost/api/insurance/receivables?companyId=${company.id}&currency=USD`),
      ),
    );
    expect(recRes?.status).toBe(200);
    const recBody = (await recRes!.json()) as {
      totalsByCurrency: Array<{ currency: string; approvedMinor: number; netCollectedMinor: number; remainingMinor: number }>;
    };
    const usdSummary = recBody.totalsByCurrency.find((t) => t.currency === "USD");
    expect(usdSummary).toMatchObject({
      currency: "USD",
      approvedMinor: 40000,
      netCollectedMinor: 25000,
      remainingMinor: 15000,
    });
  });

  it("enforces OrthoCore patientScope, financial redaction, adjustment lock/reopen, and blind-entry assistant isolation", async () => {
    const docPartyId = fx.parties.orthoDoctorOwn!;

    const patientOwn = await db.createPatient({
      fullName: "SYN مريض تقويم ضمن النطاق",
      phone: "770002233",
      altPhone: null,
      gender: "female",
      birthYear: null,
      address: null,
      medicalAlert: null,
      note: null,
    });
    const patientOther = await db.createPatient({
      fullName: "SYN مريض تقويم خارج النطاق",
      phone: "770003344",
      altPhone: null,
      gender: "male",
      birthYear: null,
      address: null,
      medicalAlert: null,
      note: null,
    });

    // Bind patientOwn to orthoDoctorOwn's party via an appointment so patientInDoctorScopeWith holds
    await fx.pool.query(
      `INSERT INTO appointments (patient_id, doctor_id, scheduled_date, scheduled_time, duration_minutes, status)
       VALUES ($1, $2, '2026-12-02', '09:00', 30, 'booked')`,
      [patientOwn.id, docPartyId],
    );

    const { rows: [caseOwn] } = await fx.pool.query<{ id: number }>(
      `INSERT INTO ortho_cases (patient_id, appliance, arches, slot, status, phase, start_date, planned_months, responsible_doctor_id, created_by)
       VALUES ($1, 'fixed_metal', 'both', '022', 'active', 'leveling', '2026-12-01', 18, $2, 'SYN-OI-OWNER')
       RETURNING id`,
      [patientOwn.id, docPartyId],
    );
    const { rows: [caseOther] } = await fx.pool.query<{ id: number }>(
      `INSERT INTO ortho_cases (patient_id, appliance, arches, slot, status, phase, start_date, planned_months, created_by)
       VALUES ($1, 'clear_aligners', 'both', 'none', 'active', 'leveling', '2026-12-01', 12, 'SYN-OI-OWNER')
       RETURNING id`,
      [patientOther.id],
    );

    // Issue an invoice on patientOwn so financial data exists in DB
    await fx.pool.query(
      `INSERT INTO invoices (invoice_number, patient_id, base_currency, discount_minor, total_minor, status, created_by)
       VALUES ('SYN-ORT-INV-1', $1, 'YER', 0, 120000, 'open', 'SYN-OI-OWNER')`,
      [patientOwn.id],
    );

    // Scoped doctor reads own patient's OrthoCore workspace -> 200, but financialReference is omitted (no finance.invoices.view)
    const ownWsRes = await asActor("orthoDoctorOwn", () =>
      orthoRoutes.canonicalOrthoWorkspaceGet(String(caseOwn.id)),
    );
    expect(ownWsRes?.status).toBe(200);
    const ownWsBody = (await ownWsRes!.json()) as {
      caseId: number;
      workspace: { financialReference?: unknown };
    };
    expect(ownWsBody.caseId).toBe(caseOwn.id);
    expect(ownWsBody.workspace.financialReference).toBeUndefined();

    // Scoped doctor cannot read outside patient's OrthoCore workspace -> 404
    const otherWsRes = await asActor("orthoDoctorOwn", () =>
      orthoRoutes.canonicalOrthoWorkspaceGet(String(caseOther.id)),
    );
    expect(otherWsRes?.status).toBe(404);

    // Scoped doctor creates idempotent draft adjustment
    const draftRes = await asActor("orthoDoctorOwn", () =>
      orthoRoutes.canonicalOrthoAdjustmentDraftPost(
        jsonReq(`http://localhost/api/ortho/${caseOwn.id}/adjustments/draft`, "POST", {
          clientRequestKey: "syn-draft-adj-1",
          doneOn: "2026-12-02",
          phase: "leveling",
        }),
        String(caseOwn.id),
      ),
    );
    expect(draftRes?.status).toBe(201);
    const { adjustmentId } = (await draftRes!.json()) as { adjustmentId: number };

    // Scoped doctor approves & locks adjustment -> 200, then cannot reopen without owner/explicit reopen grant -> 403
    const lockRes = await asActor("orthoDoctorOwn", () =>
      orthoRoutes.canonicalOrthoAdjustmentApprovalPost(
        jsonReq(`http://localhost/api/ortho/adjustments/${adjustmentId}/approval`, "POST", {
          action: "approve",
        }),
        String(adjustmentId),
      ),
    );
    expect(lockRes?.status).toBe(200);

    const deniedReopen = await asActor("orthoDoctorOwn", () =>
      orthoRoutes.canonicalOrthoAdjustmentApprovalPost(
        jsonReq(`http://localhost/api/ortho/adjustments/${adjustmentId}/approval`, "POST", {
          action: "reopen",
          reason: "تصحيح ملاحظة سريرية",
        }),
        String(adjustmentId),
      ),
    );
    expect(deniedReopen?.status).toBe(403);

    // Sovereign owner reopens locked adjustment with reason -> 200
    const ownerReopen = await asActor("owner", () =>
      orthoRoutes.canonicalOrthoAdjustmentApprovalPost(
        jsonReq(`http://localhost/api/ortho/adjustments/${adjustmentId}/approval`, "POST", {
          action: "reopen",
          reason: "اعتماد إعادة فتح من المالك للمراجعة",
        }),
        String(adjustmentId),
      ),
    );
    expect(ownerReopen?.status).toBe(200);

    // Non-owner delegated admin cannot grant OWNER_ONLY_PERMISSIONS (`ortho.records.reopen_approved`)
    const nonOwnerRule = await asActor("delegatedAdmin", () =>
      orthoRoutes.canonicalOrthoPrivacyRulesPost(
        jsonReq("http://localhost/api/settings/ortho-privacy/rules", "POST", {
          subjectType: "user",
          subjectKey: String(fx.ids.orthoDoctorOwn),
          permissionKey: "ortho.records.reopen_approved",
          effect: "allow",
          scopeType: "global",
          reason: "محاولة منح صلاحية مالك سيادية",
        }),
      ),
    );
    expect(nonOwnerRule?.status).toBe(403);

    // Owner applies `blind_photo_assistant` preset to blindAssistant user
    const presetRes = await asActor("owner", () =>
      orthoRoutes.canonicalOrthoPrivacyPresetsPost(
        jsonReq("http://localhost/api/settings/ortho-privacy/presets", "POST", {
          subjectType: "user",
          subjectKey: String(fx.ids.blindAssistant),
          preset: "blind_photo_assistant",
          reason: "تفعيل وضع الإدخال الأعمى للمساعد",
        }),
      ),
    );
    expect(presetRes?.status).toBe(200);

    // Blind assistant cannot mutate diagnosis, can submit blind session draft, and receives zero workspace readback
    const deniedDiag = await asActor("blindAssistant", () =>
      orthoRoutes.canonicalOrthoWorkspacePut(
        jsonReq(`http://localhost/api/ortho/${caseOwn.id}/workspace`, "PUT", {
          command: "update_diagnosis",
          workspace: ownWsBody.workspace,
        }),
        String(caseOwn.id),
      ),
    );
    expect(deniedDiag?.status).toBe(403);

    const blindSave = await asActor("blindAssistant", () =>
      orthoRoutes.canonicalOrthoWorkspacePut(
        jsonReq(`http://localhost/api/ortho/${caseOwn.id}/workspace`, "PUT", {
          command: "blind_entry_session",
          sessionEntry: {
            id: `blind-${Date.now()}`,
            visitNumber: 2,
            date: "2026-12-02",
            clinician: "SYN-OI-BLIND-AST",
            visitType: "routine",
            progressNotes: "SYN جلسة إدخال أعمى",
            proceduresDone: "رفع صور كرسي",
            archwireUpper: "0.014 NiTi",
            archwireLower: "0.014 NiTi",
            alignerStage: "",
            activationDetails: "",
            elasticsInstructed: "",
            cooperationLevel: "good",
            symptomsOrBreakages: "",
            changesFromPrevious: "",
            nextVisitPlan: "",
            suggestedNextDate: "2026-12-30",
            photoIds: [],
            status: "draft",
            isDraft: true,
          },
        }),
        String(caseOwn.id),
      ),
    );
    expect(blindSave?.status).toBe(200);
    const blindBody = (await blindSave!.json()) as {
      ok: boolean;
      blindEntrySaved: boolean;
      workspace?: unknown;
    };
    expect(blindBody.ok).toBe(true);
    expect(blindBody.blindEntrySaved).toBe(true);
    expect(blindBody.workspace).toBeUndefined();
  });
});
