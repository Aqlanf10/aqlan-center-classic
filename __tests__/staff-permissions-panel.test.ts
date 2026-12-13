import { beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Isolated in-memory PGlite test database — NEVER touches any clinic or local DB.
process.env.USE_LOCAL_DB = "true";
process.env.SESSION_SECRET ??= "isolated-vitest-session-secret-for-staff-permissions-panel-32ch";
delete process.env.DATABASE_URL;

let activeCookieToken: string | undefined;

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "aqlan_flow_session" && activeCookieToken
        ? { name, value: activeCookieToken }
        : undefined,
  }),
  headers: async () => new Headers(),
}));

class NextNotFoundSentinel extends Error {
  constructor() {
    super("NEXT_NOT_FOUND");
  }
}

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new NextNotFoundSentinel();
  },
}));

import {
  createPatient,
  ensureSchema,
  getPool,
  openShift,
  recordDocument,
  recordPayment,
} from "@/lib/db";
import {
  createSessionToken,
  hashPassword,
  sessionCredentialVersion,
  sessionPermissionVersion,
  SESSION_DURATION_MS,
  type SessionPayload,
} from "@/lib/auth";
import { STAFF_CAPABILITY_GRANTS_SQL } from "@/lib/staff-grants-schema";
import {
  STAFF_MODULES,
  STAFF_CAPABILITY_SPECS,
  computeRoleBaseline,
  type StaffModuleCapability,
} from "@/lib/studio-staff-modules";
import {
  canPerformLiveOwnerOperation,
  loadUserStaffAccessById,
  resolveVerifiedOwnerUserId,
} from "@/lib/staff-access-server";
import { OWNER_ONLY_OPERATIONS } from "@/lib/staff-capability-catalogue";
import { GET as getStaffAccessList } from "@/app/api/staff-access/route";
import {
  GET as getStaffAccessById,
  PUT as putStaffAccessById,
} from "@/app/api/staff-access/[id]/route";
import { GET as getStaffAccessAudit } from "@/app/api/staff-access/audit/route";
import { PATCH as patchUserById } from "@/app/api/users/[id]/route";
import { GET as getPatients } from "@/app/api/patients/route";
import { GET as getAppointments } from "@/app/api/appointments/route";
import { GET as getVisits } from "@/app/api/visits/route";
import { GET as getPlans } from "@/app/api/plans/route";
import { GET as getLabOrders } from "@/app/api/lab/route";
import { GET as getInvoices, POST as postInvoice } from "@/app/api/invoices/route";
import { GET as getPayments } from "@/app/api/payments/route";
import { GET as getAccounting } from "@/app/api/accounting/route";
import { GET as getCommissions } from "@/app/api/finance/commissions/route";
import { GET as getReports } from "@/app/api/reports/route";
import { GET as getExport } from "@/app/api/export/route";
import { GET as getLabPricing } from "@/app/api/lab/pricing/route";
import {
  GET as getPatientDocuments,
  POST as postPatientDocument,
} from "@/app/api/patients/[id]/documents/route";
import { GET as getDocumentById } from "@/app/api/documents/[id]/route";
import { GET as getInventory, POST as postInventory } from "@/app/api/inventory/route";
import { GET as getInventoryValue } from "@/app/api/inventory/value/route";
import { GET as getHrStaff } from "@/app/api/hr/staff/route";
import { GET as getHrDirectory } from "@/app/api/hr/directory/route";
import { GET as getHrAttendance } from "@/app/api/hr/attendance/route";
import { GET as getHrPayrollPeriods } from "@/app/api/hr/payroll/periods/route";
import { GET as getAudit } from "@/app/api/audit/route";
import ReceiptPrintPage from "@/app/print/receipt/[id]/page";

interface TestUser {
  id: number;
  username: string;
  displayName: string;
  role: string;
  passwordHash: string;
  token: string;
  partyId: number | null;
}

async function createSyntheticUser(input: {
  username: string;
  displayName: string;
  role: "admin" | "reception" | "doctor" | "cashier" | "accountant" | "assistant";
  partyId?: number | null;
  permissions?: Record<string, unknown> | null;
}): Promise<TestUser> {
  const pool = getPool();
  const passwordHash = await hashPassword("TestPass1234!");
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO users (username, display_name, password_hash, role, is_active, party_id, permissions)
     VALUES ($1, $2, $3, $4, true, $5, $6)
     RETURNING id`,
    [
      input.username,
      input.displayName,
      passwordHash,
      input.role,
      input.partyId ?? null,
      input.permissions ? JSON.stringify(input.permissions) : null,
    ],
  );
  const id = Number(rows[0].id);
  const payload: SessionPayload = {
    userId: id,
    username: input.username,
    role: input.role,
    expiresAt: Date.now() + SESSION_DURATION_MS,
    partyId: input.partyId ?? null,
    credentialVersion: sessionCredentialVersion(passwordHash),
    ...(input.role === "cashier" || input.role === "accountant"
      ? {
          permissionVersion: sessionPermissionVersion(
            input.role,
            (input.permissions as { financeAccess?: unknown } | null)?.financeAccess,
          ),
        }
      : {}),
  };
  const token = createSessionToken(payload);
  return {
    id,
    username: input.username,
    displayName: input.displayName,
    role: input.role,
    passwordHash,
    token,
    partyId: input.partyId ?? null,
  };
}

async function asUser<T>(token: string, fn: () => Promise<T>): Promise<T> {
  const prev = activeCookieToken;
  activeCookieToken = token;
  try {
    return await fn();
  } finally {
    activeCookieToken = prev;
  }
}

function jsonRequest(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe("Staff Settings & Permissions Panel — End-to-End Server Governance & Enforcement", () => {
  let owner: TestUser;
  let secondaryAdmin: TestUser;
  let receptionA: TestUser;
  let receptionB: TestUser;
  let doctorUser: TestUser;
  let accountantUser: TestUser;
  let patientId: number;
  let serviceId: number;
  let documentId: number;
  let receiptByReceptionAId: number;
  let receiptByReceptionBId: number;

  beforeAll(async () => {
    await ensureSchema();
    const pool = getPool();

    // The fixture provisions its owner explicitly; normal startup must not elect an admin.
    expect(await resolveVerifiedOwnerUserId()).toBeNull();
    owner = await createSyntheticUser({
      username: "staff_owner_synthetic", displayName: "مالك اختباري", role: "admin",
    });
    await pool.query(
      `INSERT INTO staff_owner_bindings (singleton_id, owner_user_id, binding_version, verified_by)
       VALUES (1, $1, 'owner-v1', 'operator:isolated-staff-panel')`, [owner.id],
    );

    const verifiedOwnerId = await resolveVerifiedOwnerUserId();
    expect(verifiedOwnerId).toBe(owner.id);

    // Create doctor party & clinical service
    const { rows: docPartyRows } = await pool.query<{ id: number }>(
      `INSERT INTO parties (kind, name, phone) VALUES ('doctor', 'د. طارق الاختباري', '771112233') RETURNING id`,
    );
    const doctorPartyId = Number(docPartyRows[0].id);

    const { rows: srvRows } = await pool.query<{ id: number }>(
      `INSERT INTO services (name, category, price_minor, price_configured) VALUES ('كشف وفحص تجريبي', 'عام', 15000, true) RETURNING id`,
    );
    serviceId = Number(srvRows[0].id);

    // Create synthetic accounts across roles
    secondaryAdmin = await createSyntheticUser({
      username: "mgr_secondary_test",
      displayName: "مدير تشغيلي تجريبي",
      role: "admin",
    });
    receptionA = await createSyntheticUser({
      username: "rec_alpha_test",
      displayName: "استقبال أ (تجريبي)",
      role: "reception",
    });
    receptionB = await createSyntheticUser({
      username: "rec_beta_test",
      displayName: "استقبال ب (تجريبي)",
      role: "reception",
    });
    doctorUser = await createSyntheticUser({
      username: "dr_tariq_test",
      displayName: "د. طارق (تجريبي)",
      role: "doctor",
      partyId: doctorPartyId,
    });
    accountantUser = await createSyntheticUser({
      username: "acc_noor_test",
      displayName: "محاسب تجريبي",
      role: "accountant",
    });

    // Create synthetic patient + document + shift + two receipts (one by recA, one by recB)
    const patient = await createPatient({
      fullName: "مريض اختبار الصلاحيات",
      phone: "770998877",
      altPhone: null,
      gender: "male",
      birthYear: 1995,
      address: null,
      medicalAlert: null,
      note: null,
    });
    patientId = patient.id;

    const doc = await recordDocument({
      patientId,
      visitId: null,
      kind: "xray",
      title: "أشعة بانوراما اختبارية",
      mimeType: "image/png",
      sizeBytes: 128,
      sha256: "a".repeat(64),
      storageKey: "synthetic/test-xray.png",
      note: null,
      takenOn: "2026-11-28",
      uploadedBy: owner.username,
    });
    documentId = doc.id;

    await openShift({ openedBy: owner.username, opening: { YER: 0, SAR: 0, USD: 0 } });

    const payA = await recordPayment({
      patientId,
      invoiceId: null,
      planId: null,
      openingCurrency: null,
      amountMinor: 5000,
      currency: "YER",
      baseCurrency: "YER",
      exchangeRate: 1,
      kind: "payment",
      method: "cash",
      note: "سند اختباري أ",
      createdBy: receptionA.username,
      actorRole: "reception",
      idempotencyKey: "perm-test-receipt-rec-a-0001",
    });
    receiptByReceptionAId = payA.payment!.id;

    const payB = await recordPayment({
      patientId,
      invoiceId: null,
      planId: null,
      openingCurrency: null,
      amountMinor: 6000,
      currency: "YER",
      baseCurrency: "YER",
      exchangeRate: 1,
      kind: "payment",
      method: "cash",
      note: "سند اختباري ب",
      createdBy: receptionB.username,
      actorRole: "reception",
      idempotencyKey: "perm-test-receipt-rec-b-0001",
    });
    receiptByReceptionBId = payB.payment!.id;
  }, 60_000);

  it("1. Migration 0100 matches runtime SQL byte-for-byte & covers all 10 modules with zero legacy drift", async () => {
    const fileSql = readFileSync(
      path.join(process.cwd(), "migrations", "0100_staff_capability_grants.sql"),
      "utf8",
    );
    expect(fileSql.trim()).toBe(STAFF_CAPABILITY_GRANTS_SQL.trim());
    expect(STAFF_MODULES).toHaveLength(10);
    expect(STAFF_CAPABILITY_SPECS.length).toBeGreaterThanOrEqual(45);

    // Existing reception baseline has invoice creation & upload, NOT financial reports, NOT document preview, NOT lab pricing
    const recBase = computeRoleBaseline("reception");
    expect(recBase.capabilities["finance.invoices.create"]).toBe(true);
    expect(recBase.capabilities["patients.documents.upload"]).toBe(true);
    expect(recBase.capabilities["patients.documents.view"]).toBe(false);
    expect(recBase.capabilities["reports.financial.view"]).toBe(false);
    expect(recBase.capabilities["finance.clinic_totals.view"]).toBe(false);
    expect(recBase.capabilities["lab.pricing.view"]).toBe(false);

    // Existing accountant baseline has financial reports, NOT lab pricing
    const accBase = computeRoleBaseline("accountant");
    expect(accBase.capabilities["reports.financial.view"]).toBe(true);
    expect(accBase.capabilities["lab.pricing.view"]).toBe(false);
  });

  it("2. Receptionist A with invoicing keeps reports & clinical images denied; Receptionist B (same role) with invoicing revoked is blocked immediately", async () => {
    // Owner revokes finance.invoices.create from Receptionist B ONLY (Receptionist A unchanged)
    const snapB = await loadUserStaffAccessById(receptionB.id);
    expect(snapB).not.toBeNull();

    const saveRes = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${receptionB.id}`, "PUT", {
          expectedVersion: snapB!.version,
          desiredCapabilities: { "finance.invoices.create": false },
          reason: "سحب إصدار الفواتير من استقبال ب فقط",
        }),
        { params: Promise.resolve({ id: String(receptionB.id) }) },
      ),
    );
    expect(saveRes.status).toBe(200);

    // Receptionist A can create an invoice...
    const invA = await asUser(receptionA.token, () =>
      postInvoice(
        jsonRequest("http://localhost/api/invoices", "POST", {
          patientId,
          currency: "YER",
          items: [
            {
              serviceId,
              doctorId: doctorUser.partyId,
              quantity: 1,
              price: "15000",
            },
          ],
        }),
      ),
    );
    expect(invA.status, await invA.clone().text()).toBe(201);

    // ...while Receptionist A is STILL denied financial reports, clinic totals, lab pricing, and clinical images
    const repA = await asUser(receptionA.token, () =>
      getReports(new Request("http://localhost/api/reports?report=daily")),
    );
    expect(repA.status).toBe(403);

    const clinicTotalsA = await asUser(receptionA.token, () =>
      getPayments(new Request("http://localhost/api/payments")),
    );
    expect(clinicTotalsA.status).toBe(403);

    const docViewA = await asUser(receptionA.token, () =>
      getPatientDocuments(new Request(`http://localhost/api/patients/${patientId}/documents`), {
        params: Promise.resolve({ id: String(patientId) }),
      }),
    );
    expect(docViewA.status).toBe(403);

    const docFileA = await asUser(receptionA.token, () =>
      getDocumentById(new Request(`http://localhost/api/documents/${documentId}`), {
        params: Promise.resolve({ id: String(documentId) }),
      }),
    );
    expect(docFileA.status).toBe(403);

    // Receptionist B (same 'reception' role!) is immediately blocked from creating invoices
    const invB = await asUser(receptionB.token, () =>
      postInvoice(
        jsonRequest("http://localhost/api/invoices", "POST", {
          patientId,
          baseCurrency: "YER",
          items: [{ serviceId, description: "محاولة استقبال ب", quantity: 1, unitPriceMinor: 15000 }],
        }),
      ),
    );
    expect(invB.status).toBe(403);
  });

  it("3. Doctor can be granted independent operational capabilities without changing their doctor role", async () => {
    // Initially doctor cannot create inventory items or export patients or issue invoices
    const invBefore = await asUser(doctorUser.token, () =>
      postInventory(
        jsonRequest("http://localhost/api/inventory", "POST", {
          name: "حشوة اختبارية",
          minLevel: 5,
        }),
      ),
    );
    expect(invBefore.status).toBe(403);

    const expBefore = await asUser(doctorUser.token, () =>
      getExport(new Request("http://localhost/api/export?table=patients")),
    );
    expect(expBefore.status).toBe(403);

    // Owner grants inventory.manage + patients.export + finance.invoices.view + finance.invoices.create to doctor
    const docSnap = await loadUserStaffAccessById(doctorUser.id);
    const grantRes = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${doctorUser.id}`, "PUT", {
          expectedVersion: docSnap!.version,
          desiredCapabilities: {
            "inventory.manage": true,
            "patients.export": true,
            "finance.invoices.view": true,
            "finance.invoices.create": true,
          },
          reason: "منح صلاحيات تشغيلية مستقلة للطبيب دون تغيير دوره",
        }),
        { params: Promise.resolve({ id: String(doctorUser.id) }) },
      ),
    );
    expect(grantRes.status).toBe(200);
    const grantJson = await grantRes.json();
    expect(grantJson.staff.role).toBe("doctor"); // Role unchanged!

    // Now doctor succeeds on inventory.manage, patients.export, and GET /api/invoices...
    const invAfter = await asUser(doctorUser.token, () =>
      postInventory(
        jsonRequest("http://localhost/api/inventory", "POST", {
          name: "مادة مخزون اختبارية للطبيب",
          minLevel: 3,
        }),
      ),
    );
    expect(invAfter.status).toBe(201);

    const expAfter = await asUser(doctorUser.token, () =>
      getExport(new Request("http://localhost/api/export?table=patients")),
    );
    expect(expAfter.status).toBe(200);

    // ...but doctor is STILL denied finance.export (separate capability!) and HR staff management!
    const finExpDenied = await asUser(doctorUser.token, () =>
      getExport(new Request("http://localhost/api/export?table=invoices")),
    );
    expect(finExpDenied.status).toBe(403);

    const hrDenied = await asUser(doctorUser.token, () =>
      getHrStaff(new Request("http://localhost/api/hr/staff")),
    );
    expect(hrDenied.status).toBe(403);
  });

  it("4. Open-session immediate revocation: revoking a capability blocks the VERY NEXT request using the exact same open session token", async () => {
    // Keep ONE open session token for receptionA issued BEFORE revocation
    const openSessionToken = receptionA.token;

    // Step 1: Succeeds before revocation
    const okRes = await asUser(openSessionToken, () =>
      getInvoices(new Request(`http://localhost/api/invoices?patientId=${patientId}`)),
    );
    expect(okRes.status).toBe(200);

    // Step 2: Owner revokes finance.invoices.view (and dependent finance.invoices.create & finance.invoices.edit)
    const snapA = await loadUserStaffAccessById(receptionA.id);
    const revokeRes = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${receptionA.id}`, "PUT", {
          expectedVersion: snapA!.version,
          desiredCapabilities: {
            "finance.invoices.view": false,
            "finance.invoices.create": false,
            "finance.invoices.edit": false,
          },
          reason: "اختبار المنع الفوري للجلسة المفتوحة",
        }),
        { params: Promise.resolve({ id: String(receptionA.id) }) },
      ),
    );
    expect(revokeRes.status).toBe(200);

    // Step 3: Exact same open session token is blocked IMMEDIATELY on the very next request!
    const blockedRes = await asUser(openSessionToken, () =>
      getInvoices(new Request(`http://localhost/api/invoices?patientId=${patientId}`)),
    );
    expect(blockedRes.status).toBe(403);
  });

  it("5. Verified Owner protection: non-owner Admin cannot deactivate, demote, rename, reset password, or edit permissions of the Verified Owner", async () => {
    const ownerSnap = await loadUserStaffAccessById(owner.id);
    expect(ownerSnap?.isOwner).toBe(true);

    const secSnap = await loadUserStaffAccessById(secondaryAdmin.id);
    expect(secSnap?.isOwner).toBe(false);

    // Secondary admin tries to deactivate Owner via PATCH /api/users/[ownerId]
    const deactivateOwner = await asUser(secondaryAdmin.token, () =>
      patchUserById(
        jsonRequest(`http://localhost/api/users/${owner.id}`, "PATCH", {
          isActive: false,
        }),
        { params: Promise.resolve({ id: String(owner.id) }) },
      ),
    );
    expect(deactivateOwner.status).toBe(403);

    // Secondary admin tries to change Owner's role or password
    const demoteOwner = await asUser(secondaryAdmin.token, () =>
      patchUserById(
        jsonRequest(`http://localhost/api/users/${owner.id}`, "PATCH", {
          role: "reception",
          password: "HackedPassword123!",
        }),
        { params: Promise.resolve({ id: String(owner.id) }) },
      ),
    );
    expect(demoteOwner.status).toBe(403);

    // Secondary admin tries to edit Owner's permissions via PUT /api/staff-access/[ownerId]
    const editOwnerPerms = await asUser(secondaryAdmin.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${owner.id}`, "PUT", {
          expectedVersion: ownerSnap!.version,
          desiredCapabilities: { "audit.view": false },
        }),
        { params: Promise.resolve({ id: String(owner.id) }) },
      ),
    );
    expect(editOwnerPerms.status).toBe(403);
    const body = await editOwnerPerms.json();
    expect(body.code).toBe("protected_owner");
  });

  it("6. Anti-self-elevation & anti-over-delegation: delegated manager cannot edit self, delegate staff.permissions.edit, or exceed own ceiling", async () => {
    // First, Owner restricts secondaryAdmin by removing reports.financial.view so secondaryAdmin has a clear ceiling
    const secSnap0 = await loadUserStaffAccessById(secondaryAdmin.id);
    const restrictRes = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${secondaryAdmin.id}`, "PUT", {
          expectedVersion: secSnap0!.version,
          desiredCapabilities: { "reports.financial.view": false },
          reason: "تحديد سقف المفوّض بدون تقارير مالية",
        }),
        { params: Promise.resolve({ id: String(secondaryAdmin.id) }) },
      ),
    );
    expect(restrictRes.status).toBe(200);
    const secSnap1 = await loadUserStaffAccessById(secondaryAdmin.id);

    // (a) Self-elevation denied: secondaryAdmin tries to grant reports.financial.view back to self
    const selfEdit = await asUser(secondaryAdmin.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${secondaryAdmin.id}`, "PUT", {
          expectedVersion: secSnap1!.version,
          desiredCapabilities: { "reports.financial.view": true },
        }),
        { params: Promise.resolve({ id: String(secondaryAdmin.id) }) },
      ),
    );
    expect(selfEdit.status).toBe(403);
    expect((await selfEdit.json()).code).toBe("self_elevation_denied");

    // (b) Over-delegation denied: secondaryAdmin tries to grant reports.financial.view (which they lack) to receptionB
    const snapB = await loadUserStaffAccessById(receptionB.id);
    const overGrant = await asUser(secondaryAdmin.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${receptionB.id}`, "PUT", {
          expectedVersion: snapB!.version,
          desiredCapabilities: { "reports.financial.view": true },
        }),
        { params: Promise.resolve({ id: String(receptionB.id) }) },
      ),
    );
    expect(overGrant.status).toBe(403);
    expect((await overGrant.json()).code).toBe("over_delegation_denied");

    // (c) Delegating staff.permissions.edit is reserved for Verified Owner
    const delegatePerm = await asUser(secondaryAdmin.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${receptionB.id}`, "PUT", {
          expectedVersion: snapB!.version,
          desiredCapabilities: { "staff.view": true, "staff.permissions.edit": true },
        }),
        { params: Promise.resolve({ id: String(receptionB.id) }) },
      ),
    );
    expect(delegatePerm.status).toBe(403);
    expect((await delegatePerm.json()).code).toBe("over_delegation_denied");
  });

  it("7. Explicit prerequisite enforcement: refuses hidden auto-grant (400 missing_prerequisites) and succeeds when prerequisite is explicitly enabled", async () => {
    const snapA = await loadUserStaffAccessById(receptionA.id);
    // receptionA currently has finance.invoices.view = false, finance.invoices.create = false
    expect(snapA!.effective["finance.invoices.view"]).toBe(false);

    // Attempt to enable finance.invoices.create WITHOUT finance.invoices.view -> 400
    const missingRes = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${receptionA.id}`, "PUT", {
          expectedVersion: snapA!.version,
          desiredCapabilities: { "finance.invoices.create": true },
        }),
        { params: Promise.resolve({ id: String(receptionA.id) }) },
      ),
    );
    expect(missingRes.status).toBe(400);
    const missingBody = await missingRes.json();
    expect(missingBody.code).toBe("missing_prerequisites");
    expect(missingBody.missingPrerequisites[0].capability).toBe("finance.invoices.create");
    expect(missingBody.missingPrerequisites[0].missing[0].key).toBe("finance.invoices.view");

    // Confirm nothing was silently auto-granted in DB
    const stillUnchanged = await loadUserStaffAccessById(receptionA.id);
    expect(stillUnchanged!.effective["finance.invoices.view"]).toBe(false);
    expect(stillUnchanged!.effective["finance.invoices.create"]).toBe(false);

    // Submitting BOTH explicitly succeeds
    const explicitRes = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${receptionA.id}`, "PUT", {
          expectedVersion: stillUnchanged!.version,
          desiredCapabilities: {
            "finance.invoices.view": true,
            "finance.invoices.create": true,
          },
          reason: "تفعيل صريح مع الاعتماد المطلوب",
        }),
        { params: Promise.resolve({ id: String(receptionA.id) }) },
      ),
    );
    expect(explicitRes.status).toBe(200);
  });

  it("8. Optimistic concurrency control (409 version_conflict) & Audit trail verification", async () => {
    const initialSnap = await loadUserStaffAccessById(receptionB.id);
    const staleVersion = initialSnap!.version;

    // Editor 1 updates receptionB cleanly (version increments)
    const firstSave = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${receptionB.id}`, "PUT", {
          expectedVersion: staleVersion,
          desiredCapabilities: { "inventory.view": true, "inventory.manage": false },
          reason: "تعديل المحرر الأول",
        }),
        { params: Promise.resolve({ id: String(receptionB.id) }) },
      ),
    );
    expect(firstSave.status).toBe(200);
    const firstJson = await firstSave.json();
    expect(firstJson.staff.version).toBe(staleVersion + 1);

    // Editor 2 attempts to save with staleVersion -> 409 Conflict with fresh server snapshot
    const staleSave = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${receptionB.id}`, "PUT", {
          expectedVersion: staleVersion,
          desiredCapabilities: { "inventory.manage": true },
          reason: "محاولة متزامنة بنسخة قديمة",
        }),
        { params: Promise.resolve({ id: String(receptionB.id) }) },
      ),
    );
    expect(staleSave.status).toBe(409);
    const conflictBody = await staleSave.json();
    expect(conflictBody.code).toBe("version_conflict");
    expect(conflictBody.current.version).toBe(staleVersion + 1);
    expect(conflictBody.current.effective["inventory.manage"]).toBe(false);

    // Audit API records full before/after diff, versions, actor, and reason
    const auditRes = await asUser(owner.token, () =>
      getStaffAccessAudit(
        new Request(`http://localhost/api/staff-access/audit?userId=${receptionB.id}&limit=10`),
      ),
    );
    expect(auditRes.status).toBe(200);
    const auditJson = await auditRes.json();
    expect(auditJson.entries.length).toBeGreaterThanOrEqual(1);
    const latest = auditJson.entries[0];
    expect(latest.targetUserId).toBe(receptionB.id);
    expect(latest.actorUsername).toBe(owner.username);
    expect(latest.versionBefore).toBe(staleVersion);
    expect(latest.versionAfter).toBe(staleVersion + 1);
    expect(latest.removedGrants).toContain("inventory.manage");
    expect(latest.reason).toBe("تعديل المحرر الأول");

    // Staff access list & detail API endpoints return actor + target snapshots
    const listRes = await asUser(owner.token, () => getStaffAccessList());
    expect(listRes.status).toBe(200);
    const detailRes = await asUser(owner.token, () =>
      getStaffAccessById(new Request(`http://localhost/api/staff-access/${receptionB.id}`), {
        params: Promise.resolve({ id: String(receptionB.id) }),
      }),
    );
    expect(detailRes.status).toBe(200);
  });

  it("9. Strict domain separations: own vs other receipts print, financial reports vs lab pricing, upload vs preview documents", async () => {
    // (a) Separate print_own vs print_all for receipts
    const snapA = await loadUserStaffAccessById(receptionA.id);
    const revokePrintAll = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${receptionA.id}`, "PUT", {
          expectedVersion: snapA!.version,
          desiredCapabilities: {
            "finance.receipts.print_own": true,
            "finance.receipts.print_all": false,
          },
          reason: "حصر طباعة السندات بسندات الموظف نفسه فقط",
        }),
        { params: Promise.resolve({ id: String(receptionA.id) }) },
      ),
    );
    expect(revokePrintAll.status).toBe(200);

    // Receptionist A CAN render/print their OWN receipt
    const ownReceiptRender = await asUser(receptionA.token, () =>
      ReceiptPrintPage({
        params: Promise.resolve({ id: String(receiptByReceptionAId) }),
        searchParams: Promise.resolve({ patientId: String(patientId) }),
      }),
    );
    expect(ownReceiptRender).toBeTruthy();

    // Receptionist A CANNOT render/print Receptionist B's receipt -> notFound()
    await expect(
      asUser(receptionA.token, () =>
        ReceiptPrintPage({
          params: Promise.resolve({ id: String(receiptByReceptionBId) }),
          searchParams: Promise.resolve({ patientId: String(patientId) }),
        }),
      ),
    ).rejects.toThrow(NextNotFoundSentinel);

    // (b) Financial reports vs lab pricing: Accountant sees financial reports (200) but is DENIED lab pricing (403)
    const accReport = await asUser(accountantUser.token, () =>
      getReports(new Request("http://localhost/api/reports?report=daily")),
    );
    expect(accReport.status).toBe(200);

    const accLabPricing = await asUser(accountantUser.token, () =>
      getLabPricing(new Request("http://localhost/api/lab/pricing")),
    );
    expect(accLabPricing.status).toBe(403);

    // (c) Inventory GET blocked when inventory.view revoked (even for reception!)
    const snapB2 = await loadUserStaffAccessById(receptionB.id);
    const revokeInv = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${receptionB.id}`, "PUT", {
          expectedVersion: snapB2!.version,
          desiredCapabilities: {
            "inventory.view": false,
            "inventory.manage": false,
            "inventory.movements": false,
          },
          reason: "سحب عرض المخزون",
        }),
        { params: Promise.resolve({ id: String(receptionB.id) }) },
      ),
    );
    expect(revokeInv.status).toBe(200);

    const invBlocked = await asUser(receptionB.token, () => getInventory());
    expect(invBlocked.status).toBe(403);

    // (d) Document upload capability works separately from preview (revoking upload blocks POST)
    const snapB3 = await loadUserStaffAccessById(receptionB.id);
    const revokeUpload = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${receptionB.id}`, "PUT", {
          expectedVersion: snapB3!.version,
          desiredCapabilities: {
            "patients.documents.upload": false,
          } as Partial<Record<StaffModuleCapability, boolean>>,
          reason: "سحب رفع المستندات",
        }),
        { params: Promise.resolve({ id: String(receptionB.id) }) },
      ),
    );
    expect(revokeUpload.status).toBe(200);

    const uploadBlocked = await asUser(receptionB.token, () =>
      postPatientDocument(
        new Request(`http://localhost/api/patients/${patientId}/documents`, { method: "POST" }),
        { params: Promise.resolve({ id: String(patientId) }) },
      ),
    );
    expect(uploadBlocked.status).toBe(403);
  });

  it("10. Claude governance invariants: authorizationFingerprint, active-doctor clinicianPartyId, prototype-key rejection, and OWNER_ONLY_OPERATIONS", async () => {
    const pool = getPool();

    // (a) Deterministic authorizationFingerprint changes monotonically when capabilities change
    const beforeSnap = await loadUserStaffAccessById(doctorUser.id);
    expect(beforeSnap).not.toBeNull();
    expect(beforeSnap!.authorizationFingerprint).toMatch(/^staff-v1:[a-f0-9]{64}$/);
    expect(beforeSnap!.clinicianLinkState).toBe("active-doctor");
    expect(beforeSnap!.clinicianPartyId).toBe(doctorUser.partyId);

    const toggleAuditRes = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${doctorUser.id}`, "PUT", {
          expectedVersion: beforeSnap!.version,
          desiredCapabilities: { "audit.view": true },
          reason: "اختبار بصمة الصلاحيات",
        }),
        { params: Promise.resolve({ id: String(doctorUser.id) }) },
      ),
    );
    expect(toggleAuditRes.status).toBe(200);
    const afterSnap = await loadUserStaffAccessById(doctorUser.id);
    expect(afterSnap!.authorizationFingerprint).toMatch(/^staff-v1:[a-f0-9]{64}$/);
    expect(afterSnap!.authorizationFingerprint).not.toBe(beforeSnap!.authorizationFingerprint);

    // (b) Inactive doctor party or non-doctor party yields clinicianPartyId = null (fail-closed)
    const { rows: inactiveDocRows } = await pool.query<{ id: number }>(
      `INSERT INTO parties (kind, name, is_active) VALUES ('doctor', 'د. متوقف اختباري', false) RETURNING id`,
    );
    const inactiveDocUser = await createSyntheticUser({
      username: "dr_inactive_party_test",
      displayName: "طبيب بجهة غير نشطة",
      role: "doctor",
      partyId: Number(inactiveDocRows[0].id),
    });
    const inactiveSnap = await loadUserStaffAccessById(inactiveDocUser.id);
    expect(inactiveSnap!.clinicianPartyId).toBeNull();
    expect(inactiveSnap!.clinicianLinkState).toBe("inactive-doctor-party");

    const { rows: supplierRows } = await pool.query<{ id: number }>(
      `INSERT INTO parties (kind, name, is_active) VALUES ('supplier', 'مورد اختباري', true) RETURNING id`,
    );
    const nonDocPartyUser = await createSyntheticUser({
      username: "dr_supplier_party_test",
      displayName: "طبيب مرتبط بمورد",
      role: "doctor",
      partyId: Number(supplierRows[0].id),
    });
    const nonDocSnap = await loadUserStaffAccessById(nonDocPartyUser.id);
    expect(nonDocSnap!.clinicianPartyId).toBeNull();
    expect(nonDocSnap!.clinicianLinkState).toBe("non-doctor-party");

    // Inactive doctor party cannot read own commissions (fails closed with 403)
    const inactiveCommRes = await asUser(inactiveDocUser.token, () =>
      getCommissions(new Request("http://localhost/api/finance/commissions")),
    );
    expect(inactiveCommRes.status).toBe(403);

    // (c) Prototype-polluted desiredCapabilities payload is rejected fail-closed (400)
    const protoRes = await asUser(owner.token, () =>
      putStaffAccessById(
        new Request(`http://localhost/api/staff-access/${receptionB.id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: `{"expectedVersion":${(afterSnap!.version)},"desiredCapabilities":{"__proto__":true}}`,
        }),
        { params: Promise.resolve({ id: String(receptionB.id) }) },
      ),
    );
    expect(protoRes.status).toBe(400);

    // (d) OWNER_ONLY_OPERATIONS: verified owner allowed, non-owner secondary admin denied
    const ownerSession: SessionPayload = {
      userId: owner.id,
      username: owner.username,
      role: "admin",
      expiresAt: Date.now() + SESSION_DURATION_MS,
      partyId: null,
    };
    const secondarySession: SessionPayload = {
      userId: secondaryAdmin.id,
      username: secondaryAdmin.username,
      role: "admin",
      expiresAt: Date.now() + SESSION_DURATION_MS,
      partyId: null,
    };
    for (const op of OWNER_ONLY_OPERATIONS) {
      expect(await canPerformLiveOwnerOperation(ownerSession, op)).toBe(true);
      expect(await canPerformLiveOwnerOperation(secondarySession, op)).toBe(false);
    }
  });

  it("11. Live server enforcement across all 10 modules (Patients, Appointments, Visits, Clinical, Lab, Finance, Inventory Value, HR, Audit)", async () => {
    // (a) Revoke core operational views on receptionB and confirm immediate 403 on Patients, Appointments, Visits, Lab, HR Directory, HR Attendance
    const snapB = await loadUserStaffAccessById(receptionB.id);
    const revokeOps = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${receptionB.id}`, "PUT", {
          expectedVersion: snapB!.version,
          desiredCapabilities: {
            "patients.view": false,
            "patients.create": false,
            "patients.edit": false,
            "appointments.view": false,
            "appointments.create": false,
            "appointments.edit": false,
            "appointments.cancel": false,
            "visits.view": false,
            "visits.create": false,
            "visits.edit": false,
            "lab.orders.view": false,
            "lab.orders.create": false,
            "lab.orders.edit": false,
            "hr.directory.view": false,
            "hr.attendance.manage": false,
          },
          reason: "اختبار سحب وحدات التشغيل كاملة عن استقبال ب",
        }),
        { params: Promise.resolve({ id: String(receptionB.id) }) },
      ),
    );
    expect(revokeOps.status).toBe(200);

    expect((await asUser(receptionB.token, () => getPatients(new Request("http://localhost/api/patients")))).status).toBe(403);
    expect((await asUser(receptionB.token, () => getAppointments(new Request("http://localhost/api/appointments")))).status).toBe(403);
    expect((await asUser(receptionB.token, () => getVisits(new Request("http://localhost/api/visits")))).status).toBe(403);
    expect((await asUser(receptionB.token, () => getLabOrders(new Request("http://localhost/api/lab")))).status).toBe(403);
    expect((await asUser(receptionB.token, () => getHrDirectory())).status).toBe(403);
    expect((await asUser(receptionB.token, () => getHrAttendance(new Request("http://localhost/api/hr/attendance")))).status).toBe(403);

    // (b) Grant specific privileged capabilities to doctorUser & verify live 200 on Audit, Inventory Value, HR Payroll, Accounting, Plans
    // Note: doctorUser already has audit.view = true from test 10, so GET /api/audit succeeds immediately!
    const docAuditRes = await asUser(doctorUser.token, () =>
      getAudit(new Request("http://localhost/api/audit")),
    );
    expect(docAuditRes.status).toBe(200);

    // Doctor cannot view inventory value or HR payroll or accounting yet
    expect((await asUser(doctorUser.token, () => getInventoryValue())).status).toBe(403);
    expect((await asUser(doctorUser.token, () => getHrPayrollPeriods())).status).toBe(403);
    expect((await asUser(doctorUser.token, () => getAccounting(new Request("http://localhost/api/accounting")))).status).toBe(403);

    // Grant inventory.value.view, hr.payroll.manage, finance.clinic_totals.view to doctorUser
    const docSnap = await loadUserStaffAccessById(doctorUser.id);
    const grantPriv = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${doctorUser.id}`, "PUT", {
          expectedVersion: docSnap!.version,
          desiredCapabilities: {
            "inventory.value.view": true,
            "hr.payroll.manage": true,
            "finance.clinic_totals.view": true,
          },
          reason: "منح صلاحيات تقييم المخزون والرواتب والمحاسبة للاختبار",
        }),
        { params: Promise.resolve({ id: String(doctorUser.id) }) },
      ),
    );
    expect(grantPriv.status).toBe(200);

    expect((await asUser(doctorUser.token, () => getInventoryValue())).status).toBe(200);
    expect((await asUser(doctorUser.token, () => getHrPayrollPeriods())).status).toBe(200);
    expect((await asUser(doctorUser.token, () => getAccounting(new Request("http://localhost/api/accounting")))).status).toBe(200);

    // Doctor with patientScope='own' is denied an unowned patient's plans (403)...
    expect((await asUser(doctorUser.token, () => getPlans(new Request(`http://localhost/api/plans?patientId=${patientId}`)))).status).toBe(403);
    // ...and once explicitly granted patientScope='all', GET /api/plans succeeds (200)
    const docSnap2 = await loadUserStaffAccessById(doctorUser.id);
    const grantAllScope = await asUser(owner.token, () =>
      putStaffAccessById(
        jsonRequest(`http://localhost/api/staff-access/${doctorUser.id}`, "PUT", {
          expectedVersion: docSnap2!.version,
          desiredCapabilities: {},
          patientScope: "all",
          reason: "توسيع نطاق عرض المرضى للطبيب إلى كل الملفات المصرح بها",
        }),
        { params: Promise.resolve({ id: String(doctorUser.id) }) },
      ),
    );
    expect(grantAllScope.status).toBe(200);
    expect((await asUser(doctorUser.token, () => getPlans(new Request(`http://localhost/api/plans?patientId=${patientId}`)))).status).toBe(200);
  });
});
