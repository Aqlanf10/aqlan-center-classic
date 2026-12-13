import { vi, afterAll, beforeAll, describe, expect, it } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

import { randomUUID } from "node:crypto";
import { assertRealPostgresUrl, stubPostgresEnv } from "./_setup";
import {
  openCanonicalInventoryDatabase,
  type CanonicalInventoryDatabase,
} from "./_canonical-inventory-fixture";
import { runCanonicalProcurementCommand } from "../../lib/inventory-domain/canonical-procurement-transport";
import {
  createSupplierInvoiceFinanceService,
  supplierInvoiceDigest,
} from "../../lib/inventory-domain/supplier-finance";
import { valuationSnapshot, type PurchaseOrder, type RequestRevision, type SupplierInvoiceRevision } from "../../lib/inventory-domain/procurement";
import { recordSupplierOrderAdvance, settleSupplierOrderAdvance } from "../../lib/inventory-domain/supplier-advances";
import { importHistoricalInventoryBalances } from "../../lib/inventory-domain/historical-balance-import";
import { dispatchCustodyTransfer } from "../../lib/inventory-domain/custody-store";
import { withStaffOperation } from "../../lib/staff-operation-runtime";
import { patientBalance } from "../../lib/money";
import { withTransaction } from "../../lib/transactions";

assertRealPostgresUrl();
stubPostgresEnv();

const db = await import("../../lib/db");
const store = await import("../../lib/inventory-domain/procurement-store");

const key = () => randomUUID();

type Accounts = "owner" | "admin" | "reception" | "doctor";

let fx: CanonicalInventoryDatabase<Accounts>;
let itemId: number;
let expiredItemId: number;
let storeLocationId: string;
let transitLocationId: string;
let custodyLocationId: string;
let supplierId: number;

const OWNER_GRANTS: Record<string, boolean> = {
  "inventory.references.view": true,
  "inventory.items.create": true,
  "inventory.units.revise": true,
  "inventory.locations.create": true,
  "inventory.approval-policy.manage": true,
  "inventory.requests.view": true,
  "inventory.requests.create": true,
  "inventory.requests.approve": true,
  "inventory.orders.view": true,
  "inventory.orders.manage": true,
  "inventory.receipts.post": true,
  "inventory.quarantine.resolve": true,
  "inventory.supplier-invoices.record": true,
  "inventory.supplier-invoices.cancel": true,
  "inventory.custody.view": true,
  "inventory.custody.dispatch": true,
  "inventory.custody.acknowledge": true,
  "inventory.reconcile": true,
  "inventory.costs.view": true,
  "finance.cost-prices.view": true,
  "finance.suppliers.view": true,
  "finance.expenses.view": true,
  "finance.expenses.create": true,
  "finance.expenses.void": true,
  "staff.view": true,
  "staff.permissions.edit": true,
  "clinical.lab.view": true,
};

const financeService = createSupplierInvoiceFinanceService({
  resolvePrincipal: async (actor) => ({
    realmId: "synthetic-acceptance-realm",
    subjectId: `synthetic:${actor.userId}`,
    actorUserId: actor.userId,
    username: actor.username,
  }),
});

beforeAll(async () => {
  fx = await openCanonicalInventoryDatabase(
    db,
    {
      owner: { username: "syn-acc-owner", role: "admin", grants: OWNER_GRANTS },
      admin: { username: "syn-acc-admin", role: "admin", grants: OWNER_GRANTS },
      reception: {
        username: "syn-acc-reception",
        role: "reception",
        patientScope: "all",
        appointmentScope: "all",
        grants: {
          "patients.create": true,
          "patients.edit": true,
          "patients.operational-summary.view": true,
          "appointments.create": true,
          "appointments.edit": true,
          "appointments.schedule.manage": true,
          "finance.payments.view": true,
          "finance.payments.collect": true,
          "finance.patient-ledger.view": true,
        },
      },
      doctor: {
        username: "syn-acc-doctor",
        role: "doctor",
        doctor: true,
        patientScope: "own",
        appointmentScope: "own",
        grants: {
          "inventory.requests.view": true,
          "inventory.requests.create": true,
          "inventory.references.view": true,
          "clinical.lab.view": false,
          "clinical.ortho.view": true,
        },
      },
    },
    "owner",
  );

  await fx.pool.query("UPDATE parties SET commission_percent = 30 WHERE id = $1", [fx.parties.doctor]);

  const ownerActor = { userId: fx.ids.owner, username: "syn-acc-owner", role: "admin" };
  itemId = (
    await db.createInventoryItem({
      name: `SYN-ACC-ITEM-${key()}`,
      category: "other",
      unit: "piece",
      minLevel: 0,
      note: null,
      createdBy: ownerActor.username,
    })
  ).id;
  expiredItemId = (
    await db.createInventoryItem({
      name: `SYN-ACC-EXP-${key()}`,
      category: "other",
      unit: "piece",
      minLevel: 0,
      note: null,
      createdBy: ownerActor.username,
    })
  ).id;

  await fx.pool.query(
    `INSERT INTO inventory_item_unit_versions(item_id,version,entered_unit,base_unit,factor,entered_precision,base_precision)
     VALUES ($1,1,'piece','piece',1,0,0), ($2,1,'piece','piece',1,0,0)`,
    [itemId, expiredItemId],
  );

  storeLocationId = `SYN-STORE-${key().slice(0, 8)}`;
  transitLocationId = `SYN-TRANSIT-${key().slice(0, 8)}`;
  custodyLocationId = `SYN-CUST-${key().slice(0, 8)}`;
  await fx.pool.query(
    `INSERT INTO inventory_locations(id,branch_key,label,kind,doctor_party_id)
     VALUES ($1,'clinic','Synthetic Store','store',NULL),
            ($2,'clinic','Synthetic Transit','transit',NULL),
            ($3,'clinic','Synthetic Doctor Custody','custody',$4)`,
    [storeLocationId, transitLocationId, custodyLocationId, fx.parties.doctor],
  );
  await fx.pool.query(
    `INSERT INTO inventory_approval_policies(id,branch_key,version,currency,limit_minor,allow_self_approval,created_by)
     VALUES ($1,'clinic',1,'YER',1000000000,FALSE,$2)`,
    [key(), fx.ids.owner],
  );
  supplierId = (
    await fx.pool.query<{ id: number }>(
      "INSERT INTO parties(name,kind,is_active) VALUES($1,'supplier',TRUE) RETURNING id",
      [`SYN-ACC-SUPPLIER-${key().slice(0, 8)}`],
    )
  ).rows[0].id;
  await db.openShift({ openedBy: ownerActor.username, opening: { YER: 0, SAR: 0, USD: 0 } });
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await fx?.close();
}, 60_000);

describe("P21, P33, P22, Multi-Currency & Governance Acceptance (PG18)", () => {
  it("runs full PO -> P21 advance -> partial receipt -> invoice -> advance settle (no double cash) -> remaining pay -> P22 return -> excess credit refusal", async () => {
    const ownerSession = await fx.session("owner");
    const ownerActor = { userId: fx.ids.owner, username: "syn-acc-owner", role: "admin" };
    const doctorActor = { userId: fx.ids.doctor, username: "syn-acc-doctor", role: "doctor" };
    const conversion = {
      itemId,
      version: 1,
      baseUnit: "piece",
      enteredUnit: "piece",
      baseUnitsPerEnteredUnit: "1",
      enteredPrecision: 0,
      basePrecision: 0,
    };

    const reqDoc: RequestRevision = {
      id: key(),
      version: 1,
      branchId: "clinic",
      requestedBy: doctorActor.userId,
      reason: "SYN PO advance test request",
      proposedSupplierPartyId: supplierId,
      value: { currency: "USD", amountMinor: 10_000 },
      lines: [{ id: key(), itemId, quantity: "10", conversion }],
    };
    await store.submitPurchaseRequest(doctorActor, key(), reqDoc);
    await store.approvePurchaseRequest(ownerActor, key(), {
      requestId: reqDoc.id,
      version: 1,
      decisions: [{ lineId: reqDoc.lines[0].id, quantity: "10", reason: "Approved 10 units" }],
      valuation: valuationSnapshot({
        purpose: "approval_estimate",
        currency: "USD",
        amountMinor: 10_000,
        rateToBase: "530",
        capturedAt: "2026-10-26T01:00:00Z",
        sourceRef: "syn-fx",
      }),
    });

    const orderDoc: PurchaseOrder = {
      id: key(),
      version: 1,
      branchId: "clinic",
      supplierPartyId: supplierId,
      currency: "USD",
      shippingMinor: 0,
      discountMinor: 0,
      lines: [
        {
          id: key(),
          itemId,
          kind: "stock",
          quantity: "10",
          conversion,
          price: { state: "known", currency: "USD", unitPriceMinor: 1000, reason: "PO unit price" },
          trackLot: true,
          requiresExpiry: false,
          minimumShelfLifeDays: 0,
          sources: [{ id: key(), requestId: reqDoc.id, requestLineId: reqDoc.lines[0].id, baseQuantity: "10" }],
        },
      ],
    };
    await store.issuePurchaseOrder(ownerActor, key(), orderDoc);

    // P21 step 1: Record advance (4,000 USD on a 10,000 USD PO) via canonical command path
    const advanceId = key();
    const advanceResult = await runCanonicalProcurementCommand(
      ownerSession,
      key(),
      {
        command: "supplier.advance.record",
        advance: {
          id: advanceId,
          orderId: orderDoc.id,
          amountMinor: 4_000,
          currency: "USD",
          exchangeRate: 530,
          reason: "40% Supplier PO deposit",
        },
      },
      fx.pool,
    );
    expect(advanceResult).toMatchObject({
      id: advanceId,
      orderId: orderDoc.id,
      currency: "USD",
      amountMinor: 4_000,
      baseAmountMinor: 21_200,
      cashEffects: 1,
      payableEffects: 0,
    });

    const expensesAfterAdvance = await fx.pool.query<{ id: number; payable_id: number | null; amount_minor: string }>(
      "SELECT id, payable_id, amount_minor::text FROM expenses WHERE party_id = $1 ORDER BY id",
      [supplierId],
    );
    expect(expensesAfterAdvance.rows).toHaveLength(1);
    expect(expensesAfterAdvance.rows[0].payable_id).toBeNull();
    expect(Number(expensesAfterAdvance.rows[0].amount_minor)).toBe(4_000);

    // Reject advance above remaining PO ceiling (4,000 + 6,001 > 10,000)
    await expect(
      recordSupplierOrderAdvance(ownerActor, key(), {
        id: key(),
        orderId: orderDoc.id,
        amountMinor: 6_001,
        currency: "USD",
        exchangeRate: 530,
        reason: "Excess advance attempt",
      }),
    ).rejects.toMatchObject({ code: "advance_exceeds_order" });

    // Partial receipt: 6 pieces accepted out of 10
    const receiptLineId = key();
    await store.postInspectedReceipt(ownerActor, key(), {
      id: key(),
      version: 1,
      orderId: orderDoc.id,
      orderVersion: 1,
      branchId: "clinic",
      supplierPartyId: supplierId,
      actualArrivalDate: "2026-10-27",
      lines: [
        {
          orderLineId: orderDoc.lines[0].id,
          arrivedQuantity: "6",
          portions: [
            {
              id: receiptLineId,
              quantity: "6",
              disposition: "accepted",
              lotCode: "SYN-P21-LOT1",
              expiryDate: null,
              locationId: storeLocationId,
              damaged: false,
              reason: "Partial batch 1 of 10",
            },
          ],
        },
      ],
    });

    // Match & post supplier invoice for the 6 accepted pieces (6,000 USD payable)
    const invLineId = key();
    const invoiceDoc: SupplierInvoiceRevision = {
      id: key(),
      version: 1,
      orderId: orderDoc.id,
      orderVersion: 1,
      branchId: "clinic",
      supplierPartyId: supplierId,
      currency: "USD",
      invoiceNumber: `SYN-INV-${key().slice(0, 8)}`,
      invoiceDate: "2026-10-27",
      missingNumberReason: null,
      shippingMinor: 0,
      discountMinor: 0,
      valuation: valuationSnapshot({
        purpose: "invoice_valuation",
        currency: "USD",
        amountMinor: 6_000,
        rateToBase: "530",
        capturedAt: "2026-10-27T01:00:00Z",
        sourceRef: "syn-inv-fx",
      }),
      lines: [
        {
          id: invLineId,
          orderLineId: orderDoc.lines[0].id,
          quantity: "6",
          price: orderDoc.lines[0].price,
          receiptAllocations: [
            { id: key(), invoiceLineId: invLineId, receiptLineId, baseQuantity: "6" },
          ],
        },
      ],
    };
    await store.recordSupplierInvoiceMatch(ownerActor, key(), invoiceDoc);
    const posted = await withTransaction(fx.pool, (c) =>
      financeService.post(c, ownerActor, key(), {
        invoiceId: invoiceDoc.id,
        expectedVersion: 1,
        expectedDigest: supplierInvoiceDigest(invoiceDoc),
        reason: "Post matched partial receipt invoice",
      }),
    );
    const payableId = posted.payableId;

    // P21 step 2: Settle the 4,000 USD advance against the 6,000 USD payable (ZERO second cash expense!)
    const settlementResult = await runCanonicalProcurementCommand(
      ownerSession,
      key(),
      {
        command: "supplier.advance.settle",
        settlement: {
          id: key(),
          advanceId,
          invoiceId: invoiceDoc.id,
          amountMinor: 4_000,
          reason: "Apply PO advance to posted invoice",
        },
      },
      fx.pool,
    );
    expect(settlementResult).toMatchObject({
      advanceId,
      invoiceId: invoiceDoc.id,
      payableId,
      settledMinor: 4_000,
      advanceRemainingAfterMinor: 0,
      payableRemainingAfterMinor: 2_000,
      cashEffects: 0,
      payableEffects: 1,
    });

    // CRITICAL: Still only 1 expense row (advance cash disbursement); settled total = 4,000 via allocation!
    const expensesAfterSettle = await fx.pool.query<{ id: number }>(
      "SELECT id FROM expenses WHERE party_id = $1",
      [supplierId],
    );
    expect(expensesAfterSettle.rows).toHaveLength(1);

    const payableState = await fx.pool.query<{ amount_minor: string; settled_minor: string }>(
      `SELECT (${db.payableAmountSql("p")})::text AS amount_minor,
              (${db.payableSettledTotalSql("p")})::text AS settled_minor
         FROM payables p WHERE p.id = $1`,
      [payableId],
    );
    expect(Number(payableState.rows[0].amount_minor)).toBe(6_000);
    expect(Number(payableState.rows[0].settled_minor)).toBe(4_000);

    // Exhausted advance cannot be settled again
    await expect(
      settleSupplierOrderAdvance(ownerActor, key(), {
        id: key(),
        advanceId,
        invoiceId: invoiceDoc.id,
        amountMinor: 1,
        reason: "Duplicate advance use",
      }),
    ).rejects.toMatchObject({ code: "advance_insufficient" });

    // P22 partial return: return 1 piece (1,000 USD credit) while 2,000 USD remains open
    const returnRes = await withTransaction(fx.pool, (c) =>
      financeService.return(c, ownerActor, key(), {
        invoiceId: invoiceDoc.id,
        expectedVersion: 1,
        expectedDigest: supplierInvoiceDigest(invoiceDoc),
        reason: "Return 1 damaged outer unit",
        returnLine: {
          invoiceLineId: invLineId,
          receiptLineId,
          quantity: "1",
          creditNote: `SYN-CN-${key().slice(0, 8)}`,
          creditMinor: 1_000,
        },
      }),
    );
    expect(returnRes).toMatchObject({ creditMinor: 1_000, stockEffects: 1, cashEffects: 0 });

    // Verify excess credit (2 units = 2,000 USD > open payable 1,000 USD) refuses without auto-inventing refund policy
    await expect(
      withTransaction(fx.pool, (c) =>
        financeService.return(c, ownerActor, key(), {
          invoiceId: invoiceDoc.id,
          expectedVersion: 1,
          expectedDigest: supplierInvoiceDigest(invoiceDoc),
          reason: "Over-credit beyond open balance",
          returnLine: {
            invoiceLineId: invLineId,
            receiptLineId,
            quantity: "2",
            creditNote: `SYN-CN-${key().slice(0, 8)}`,
            creditMinor: 2_000,
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "credit_exceeds_outstanding" });

    // Pay exact remaining 1,000 USD (6,000 invoiced - 1,000 returned - 4,000 advance = 1,000 open)
    const payRemaining = await withTransaction(fx.pool, (c) =>
      db.recordExpenseInTx(
        c,
        {
          category: "supplier",
          partyId: supplierId,
          payeeText: null,
          amountMinor: 1_000,
          currency: "USD",
          baseCurrency: "YER",
          exchangeRate: 530,
          payableId,
          note: "Final payable settlement",
          createdBy: ownerActor.username,
        },
        { SAR: 140, USD: 530 },
      ),
    );
    expect(payRemaining.id).toBeTruthy();

    // Total cash disbursed = 4,000 (advance) + 1,000 (final) = 5,000; open payable = 0; stock = 5
    const finalSummary = await fx.pool.query<{
      cash_total: string;
      open_payable: string;
      stock_qty: string;
    }>(
      `SELECT
         (SELECT SUM(e.amount_minor) FROM expenses e WHERE e.party_id = $1 AND NOT EXISTS (SELECT 1 FROM expenses rev WHERE rev.reversal_of_id = e.id))::text AS cash_total,
         (SELECT (${db.payableAmountSql("p")} - ${db.payableSettledTotalSql("p")}) FROM payables p WHERE p.id = $2)::text AS open_payable,
         (SELECT SUM(CASE kind WHEN 'out' THEN -qty ELSE qty END) FROM inventory_movements WHERE item_id = $3)::text AS stock_qty`,
      [supplierId, payableId, itemId],
    );
    expect(Number(finalSummary.rows[0].cash_total)).toBe(5_000);
    expect(Number(finalSummary.rows[0].open_payable)).toBe(0);
    expect(Number(finalSummary.rows[0].stock_qty)).toBe(5);
  });

  it("imports P33 historical balances idempotently, flags unknown prices without zero fabrication, rejects expired lots, and enforces expired dispatch lock", async () => {
    const ownerSession = await fx.session("owner");
    const ownerActor = { userId: fx.ids.owner, username: "syn-acc-owner", role: "admin" };
    const importKey = `SYN-HIST-BATCH-${key().slice(0, 8)}`;
    const payload = {
      id: key(),
      importKey,
      locationId: storeLocationId,
      sourceLabel: "Legacy Clinic Sheet 2026",
      reason: "Initial historical balance cutover",
      rows: [
        { itemId, quantity: "12", expiryDate: "2028-12-31", lotCode: "HIST-KNOWN-1", unitCostMinor: 2500 },
        { itemId, quantity: "5", expiryDate: "2028-06-30", lotCode: "HIST-UNK-1", unitCostMinor: null },
        { itemId: expiredItemId, quantity: "3", expiryDate: "2020-01-01", lotCode: "HIST-EXP-1", unitCostMinor: 500 },
      ],
    };

    const first = await runCanonicalProcurementCommand(
      ownerSession,
      key(),
      { command: "opening.import", importBatch: payload },
      fx.pool,
    );
    expect(first).toMatchObject({
      importKey,
      status: "imported",
      replayedImportKey: false,
      importedRows: 2,
      rejectedRows: 1,
      unknownPriceRows: 1,
      stockEffects: 2,
    });

    const rows = first.rows as Array<{ rowNumber: number; status: string; rejectionReason: string | null; costStatus: string | null; lotId: string | null }>;
    expect(rows[0]).toMatchObject({ rowNumber: 1, status: "imported", costStatus: "historical_known" });
    expect(rows[1]).toMatchObject({ rowNumber: 2, status: "imported", costStatus: "historical_unknown" });
    expect(rows[2]).toMatchObject({ rowNumber: 3, status: "rejected", rejectionReason: "expired_stock", lotId: null });

    const unkLot = await fx.pool.query<{ cost_status: string; unit_cost_minor: string | null }>(
      `SELECT l.cost_status, m.unit_cost_minor::text
         FROM stock_lots l JOIN inventory_movements m ON m.id = l.movement_id
        WHERE l.id = $1`,
      [rows[1].lotId],
    );
    expect(unkLot.rows[0]).toEqual({ cost_status: "missing", unit_cost_minor: null });

    // Idempotent retry with DIFFERENT operationKey but SAME importKey -> 0 duplicate movements/lots!
    const retry = await runCanonicalProcurementCommand(
      ownerSession,
      key(),
      { command: "opening.import", importBatch: payload },
      fx.pool,
    );
    expect(retry).toMatchObject({
      importKey,
      replayedImportKey: true,
      importedRows: 2,
      rejectedRows: 1,
      unknownPriceRows: 1,
      stockEffects: 0,
    });

    // Mutated payload with same importKey MUST fail closed
    await expect(
      importHistoricalInventoryBalances(ownerActor, key(), {
        ...payload,
        id: key(),
        rows: [{ itemId, quantity: "99", expiryDate: "2028-12-31", unitCostMinor: 100 }],
      }),
    ).rejects.toMatchObject({ code: "duplicate_import_key" });

    // Insert an already-expired lot directly to verify dispatchCustodyTransfer blocks expired stock
    const expMov = await fx.pool.query<{ id: number }>(
      "INSERT INTO inventory_movements(item_id,kind,qty,expiry_date,reason,created_by) VALUES($1,'in',4,'2021-01-01','SYN expired lot','syn-acc-owner') RETURNING id",
      [expiredItemId],
    );
    const expiredLotId = key();
    await fx.pool.query(
      `INSERT INTO stock_lots(id,receipt_line_id,item_id,location_id,movement_id,expiry_date,status,cost_status,cost_snapshot)
       VALUES($1,NULL,$2,$3,$4,'2021-01-01','accepted','missing','{"source":"legacy_reconciliation","requiresExpiry":true,"conversion":{"baseUnit":"piece","basePrecision":0}}'::jsonb)`,
      [expiredLotId, expiredItemId, storeLocationId, expMov.rows[0].id],
    );
    await fx.pool.query(
      "INSERT INTO inventory_movement_allocations(id,movement_id,lot_id,location_id,qty) VALUES($1,$2,$3,$4,4)",
      [key(), expMov.rows[0].id, expiredLotId, storeLocationId],
    );
    await expect(
      dispatchCustodyTransfer(ownerActor, key(), {
        id: key(),
        fromLocationId: storeLocationId,
        toLocationId: custodyLocationId,
        transitLocationId,
        reason: "Attempt dispatch expired lot",
        lines: [{ id: key(), lotId: expiredLotId, quantity: "1" }],
      }),
    ).rejects.toMatchObject({ code: "lot_unavailable" });
  });

  it("verifies multi-currency invoice/receipt/statement/commission parity and owner vs reception/doctor governance isolation", async () => {
    const pSar = await db.createPatient({
      fullName: "SYN-MC-PATIENT-SAR",
      phone: "967777001122",
      altPhone: null,
      gender: "female",
      birthYear: 1995,
      address: null,
      medicalAlert: null,
      note: null,
    });
    const invSar = await db.createInvoice({
      patientId: pSar.id,
      baseCurrency: "SAR",
      discountMinor: 500,
      note: "SYN SAR invoice",
      createdBy: "syn-acc-reception",
      items: [{ serviceId: null, doctorId: fx.parties.doctor!, description: "SAR Ortho Visit", quantity: 1, unitPriceMinor: 10_000 }],
    });
    expect(invSar).not.toBeNull();

    const paySar = await db.recordPayment({
      patientId: pSar.id,
      invoiceId: invSar!.id,
      kind: "payment",
      amountMinor: 6_000,
      currency: "SAR",
      baseCurrency: "SAR",
      exchangeRate: 1,
      method: "cash",
      note: "SAR partial collection",
      createdBy: "syn-acc-reception",
      idempotencyKey: key(),
    });
    expect(paySar.payment?.amountMinor).toBe(6_000);

    const ledger = await db.patientLedger(pSar.id);
    const bal = patientBalance(ledger.invoices, ledger.payments);
    expect(bal).toMatchObject({ billedMinor: 9_500, collectedMinor: 6_000, dueMinor: 3_500 });

    const comms = await db.commissionReport("0001-01-01", "9999-12-31");
    const sarRow = comms.find((r) => r.doctorId === fx.parties.doctor && r.currency === "SAR");
    expect(sarRow).toBeDefined();
    // 30% of 9,500 net invoiced = 2,850 accrued; 30% of 6,000 collected = 1,800 earned
    expect(sarRow!.accruedMinor).toBe(2_850);
    expect(sarRow!.earnedMinor).toBe(1_800);
    expect(sarRow!.dueMinor).toBe(1_800);

    // Governance isolation: reception allowed operational/collection actions, denied ortho clinical & totals reports
    const recSession = await fx.session("reception");
    await expect(
      withStaffOperation(fx.pool, recSession, "finance.payments.collect", async () => "allowed"),
    ).resolves.toBe("allowed");
    await expect(
      withStaffOperation(fx.pool, recSession, "appointments.schedule.manage", async () => "allowed"),
    ).resolves.toBe("allowed");
    await expect(
      withStaffOperation(fx.pool, recSession, "clinical.ortho.view", async () => "nope"),
    ).rejects.toThrow();
    await expect(
      withStaffOperation(fx.pool, recSession, "reports.financial.view", async () => "nope"),
    ).rejects.toThrow();

    // Doctor lab visibility gated dynamically by grant/revoke
    const docDeniedSession = await fx.session("doctor");
    await expect(
      withStaffOperation(fx.pool, docDeniedSession, "clinical.lab.view", async () => "nope"),
    ).rejects.toThrow();
    await fx.setGrants("doctor", { "clinical.lab.view": true, "clinical.ortho.view": true });
    const docAllowedSession = await fx.session("doctor");
    await expect(
      withStaffOperation(fx.pool, docAllowedSession, "clinical.lab.view", async () => "granted"),
    ).resolves.toBe("granted");
  });
});
