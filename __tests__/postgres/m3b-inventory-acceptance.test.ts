/**
 * M3b Inventory & Procurement Acceptance — Real PostgreSQL 18 verification:
 *   - P05: Historical unit lock in updateInventoryItem (409 historical_unit_change when movements exist).
 *   - P14: Expired-only stock refusal on manual 'out' movements and automatic visit-sign deductions,
 *          while preserving write-off shortage adjustments ('adjust') and valid FEFO batches.
 *   - P41 / P44 / P60: Canonical GET /api/inventory/patient-cost?mode=sourced executes
 *          createPatientConsumptionCostReader inside runCanonicalReadSnapshot (REPEATABLE READ READ ONLY),
 *          enforcing inventory.costs.view + patientScope and preserving unproven registration completeness.
 * Synthetic data only.
 */
vi.mock("server-only", () => ({}));
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { VerifiedDurableSession } from "../../lib/staff-durable-session";
import { signerDoctorPartyId } from "./_signer";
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
vi.stubEnv("SESSION_SECRET", "synthetic-m3b-inventory-acceptance-secret-2026");
vi.stubEnv("INVENTORY_INTEGRATION_ENABLED", "true");

const db = await import("../../lib/db");
const invRoutes = await import("../../lib/canonical-inventory-remaining");
const { CLINIC_BASE_CURRENCY } = await import("../../lib/money");

const ACCOUNTS = {
  owner: { username: "SYN-M3B-OWNER", role: "admin" },
  scopedDoctorCost: {
    username: "SYN-M3B-DOC",
    role: "doctor",
    doctor: true,
    patientScope: "own",
    grants: {
      "finance.cost-prices.view": true,
      "inventory.costs.view": true,
      "inventory.references.view": true,
    },
  },
  noCostViewer: {
    username: "SYN-M3B-NOCOST",
    role: "reception",
    patientScope: "all",
    grants: {
      "inventory.references.view": true,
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

beforeAll(async () => {
  fx = await openCanonicalInventoryDatabase(db, ACCOUNTS, "owner");
}, 180_000);

afterAll(async () => {
  await fx?.close();
}, 60_000);

describe("M3b Inventory & Procurement Acceptance — P05, P14, and Sourced Patient Cost", () => {
  it("P05: locks item unit once historical movements exist while still allowing non-unit metadata updates", async () => {
    const item = await db.createInventoryItem({
      name: "SYN بنج تأسيسي",
      category: "anesthesia",
      unit: "علبة",
      minLevel: 2,
      note: null,
      createdBy: "SYN-M3B",
    });

    // Before any movement: unit update is allowed
    const renamedUnit = await db.updateInventoryItem(item.id, { unit: "باكيت" }, "SYN-M3B");
    expect(renamedUnit?.unit).toBe("باكيت");

    // Record an incoming movement
    const mov = await db.createInventoryMovement({
      itemId: item.id,
      kind: "in",
      qty: 5,
      expiryDate: "2028-12-31",
      createdBy: "SYN-M3B",
    });
    expect(mov.ok).toBe(true);

    // Changing unit after movements exist must throw historical_unit_change
    await expect(
      db.updateInventoryItem(item.id, { unit: "حبة" }, "SYN-M3B"),
    ).rejects.toMatchObject({ code: "historical_unit_change" });

    // Same unit + name/minLevel change succeeds
    const metaUpdated = await db.updateInventoryItem(
      item.id,
      { unit: "باكيت", name: "SYN بنج محدّث", minLevel: 4 },
      "SYN-M3B",
    );
    expect(metaUpdated?.name).toBe("SYN بنج محدّث");
    expect(metaUpdated?.minLevel).toBe(4);
  });

  it("P14: refuses manual 'out' issue and visit-sign deduction against expired-only stock while allowing write-off adjustments", async () => {
    const item = await db.createInventoryItem({
      name: "SYN كمبوزيت منتهي",
      category: "filling",
      unit: "سرنجة",
      minLevel: 1,
      note: null,
      createdBy: "SYN-M3B",
    });

    // 6 expired units + 2 valid units -> shelf balance = 8, usable non-expired = 2
    await db.createInventoryMovement({
      itemId: item.id,
      kind: "in",
      qty: 6,
      expiryDate: "2020-01-01",
      createdBy: "SYN-M3B",
    });
    await db.createInventoryMovement({
      itemId: item.id,
      kind: "in",
      qty: 2,
      expiryDate: "2029-06-30",
      createdBy: "SYN-M3B",
    });

    // Issuing 3 (> 2 usable) is refused even though shelf balance is 8
    const overIssue = await db.createInventoryMovement({
      itemId: item.id,
      kind: "out",
      qty: 3,
      createdBy: "SYN-M3B",
    });
    expect(overIssue.ok).toBe(false);

    // Issuing 2 (within valid stock) succeeds -> 0 usable left, 6 expired left
    const validIssue = await db.createInventoryMovement({
      itemId: item.id,
      kind: "out",
      qty: 2,
      createdBy: "SYN-M3B",
    });
    expect(validIssue.ok).toBe(true);
    const detail = await db.getInventoryItemDetail(item.id);
    const byExpiry = [...(detail?.batches.batches ?? [])].sort((a,b) => String(a.expiryDate).localeCompare(String(b.expiryDate)));
    expect(byExpiry.map(batch => batch.remaining)).toEqual([6, 0]);
    expect(detail?.item.balance).toBe(6);

    // Automatic visit-sign deduction requiring 1 unit must now fail with InventoryShortage!
    const { rows: [svc] } = await fx.pool.query<{ id: number }>(
      `INSERT INTO services (name, price_minor, is_active, price_configured, category)
       VALUES ('SYN حشوة اختبار صلاحية', 15000, TRUE, TRUE, 'filling') RETURNING id`,
    );
    await fx.pool.query(
      `INSERT INTO service_materials (service_id, item_id, qty_per_unit, created_by)
       VALUES ($1, $2, 1, 'SYN-M3B')`,
      [svc.id, item.id],
    );
    const { rows: [pat] } = await fx.pool.query<{ id: number }>(
      `INSERT INTO patients (patient_number, full_name) VALUES ('SYN-M3B-P1', 'SYN مريض صلاحية') RETURNING id`,
    );
    const { rows: [vis] } = await fx.pool.query<{ id: number }>(
      `INSERT INTO visits (patient_name, status, patient_id, arrived_at)
       VALUES ('SYN مريض صلاحية', 'seated', $1, NOW()) RETURNING id`,
      [pat.id],
    );
    await db.setVisitProcedures({
      visitId: vis.id,
      procedures: [
        {
          serviceId: svc.id,
          toothCode: null,
          surfaces: null,
          quantity: 1,
          unitPriceMinor: 15000,
          priceReason: null,
          doctorId: null,
          note: null,
          planItemId: null,
        },
      ],
      authority: { role: "admin", maxDiscountPercent: 10 },
      overrides: [],
      billingCurrency: "YER",
      rates: { SAR: 140, USD: 530 },
    });
    const signerParty = await signerDoctorPartyId();
    await expect(
      db.signClinicalVisit({
        visitId: vis.id,
        baseCurrency: CLINIC_BASE_CURRENCY,
        signedBy: "SYN-M3B",
        signerDoctorPartyId: signerParty,
      }),
    ).rejects.toBeInstanceOf(db.InventoryShortage);

    // Write-off shortage adjustment ('adjust', -6) still succeeds to clear the expired batch
    const writeOff = await db.createInventoryMovement({
      itemId: item.id,
      kind: "adjust",
      qty: -6,
      reason: "SYN شطب دفعة منتهية",
      createdBy: "SYN-M3B",
    });
    expect(writeOff).toMatchObject({ ok: true, balance: 0 });
  });

  it("P41 / P44 / P60: executes sourced patient-consumption-cost reader inside canonical read snapshot with scope & grant enforcement", async () => {
    const docPartyId = fx.parties.scopedDoctorCost!;
    const { rows: [inScopePat] } = await fx.pool.query<{ id: number }>(
      `INSERT INTO patients (patient_number, full_name) VALUES ('SYN-M3B-P2', 'SYN مريض الطبيب') RETURNING id`,
    );
    // Link inScopePat to scopedDoctorCost via an appointment
    await fx.pool.query(
      `INSERT INTO appointments (patient_id, doctor_id, scheduled_date, scheduled_time, duration_minutes, status)
       VALUES ($1, $2, '2026-12-03', '10:00', 30, 'booked')`,
      [inScopePat.id, docPartyId],
    );
    const { rows: [outScopePat] } = await fx.pool.query<{ id: number }>(
      `INSERT INTO patients (patient_number, full_name) VALUES ('SYN-M3B-P3', 'SYN مريض خارج النطاق') RETURNING id`,
    );

    // 1) Actor without inventory.costs.view is refused 403
    const deniedNoCost = await asActor("noCostViewer", () =>
      invRoutes.canonicalInventoryPatientCostGet(
        new Request(`http://localhost/api/inventory/patient-cost?patientId=${inScopePat.id}&mode=sourced`),
      ),
    );
    expect(deniedNoCost?.status).toBe(403);

    // 2) Scoped doctor gets 404 on out-of-scope patient (indistinguishable from missing)
    const outScopeRes = await asActor("scopedDoctorCost", () =>
      invRoutes.canonicalInventoryPatientCostGet(
        new Request(`http://localhost/api/inventory/patient-cost?patientId=${outScopePat.id}&mode=sourced`),
      ),
    );
    expect(outScopeRes?.status).toBe(404);

    // 3) Scoped doctor gets 200 on in-scope patient with sourced consumption report & unproven completeness (never false zero total!)
    const inScopeRes = await asActor("scopedDoctorCost", () =>
      invRoutes.canonicalInventoryPatientCostGet(
        new Request(`http://localhost/api/inventory/patient-cost?patientId=${inScopePat.id}&mode=sourced`),
      ),
    );
    expect(inScopeRes?.status).toBe(200);
    const body = await inScopeRes!.json();
    expect(body).toMatchObject({
      patientId: String(inScopePat.id),
      registration: { state: "unproven" },
      readOnly: true,
      rows: [],
    });
    expect(body.base.totalMinor).toBeNull();
    expect(body.base.completeness).not.toBe("complete");
  });
});
