import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { INVENTORY_PROTECTED_HISTORY_TABLES } from "../lib/inventory-domain/reset-protection";
import { PROCUREMENT_COMMAND_CAPABILITIES, isCanonicalProcurementCommand } from "../lib/inventory-domain/canonical-procurement-transport";
import { issuedPurchaseOrderTotalMinor, type IssuedPurchaseOrder } from "../lib/inventory-domain/procurement";
import { recordSupplierOrderAdvance, settleSupplierOrderAdvance } from "../lib/inventory-domain/supplier-advances";
import { importHistoricalInventoryBalances } from "../lib/inventory-domain/historical-balance-import";
import { SUPPLIER_ADVANCES_AND_OPENING_IMPORT_SQL } from "../lib/supplier-advances-and-opening-import-schema";
import { checksumOf } from "../lib/migration-files";

const ACTOR = { userId: 1, username: "syn-admin", role: "admin" } as const;

describe("P21 & P33 domain contracts, 0105 SQL provenance, and capability bindings", () => {
  it("matches migration 0105 checksum byte-for-byte with runtime SQL and registers append-only protected tables", () => {
    const fileSql = readFileSync("migrations/0105_supplier_advances_and_opening_import.sql", "utf8");
    expect(checksumOf(fileSql)).toBe(checksumOf(SUPPLIER_ADVANCES_AND_OPENING_IMPORT_SQL));
    for (const table of [
      "supplier_po_advances",
      "supplier_po_advance_settlements",
      "inventory_opening_import_batches",
      "inventory_opening_import_rows",
    ] as const) {
      expect(INVENTORY_PROTECTED_HISTORY_TABLES).toContain(table);
      expect(fileSql).toContain(`CREATE TABLE ${table}`);
    }
  });

  it("maps P21 and P33 commands to explicit central capabilities without loosening roleless transport", () => {
    expect(isCanonicalProcurementCommand("supplier.advance.record")).toBe(true);
    expect(isCanonicalProcurementCommand("supplier.advance.settle")).toBe(true);
    expect(isCanonicalProcurementCommand("opening.import")).toBe(true);
    expect(PROCUREMENT_COMMAND_CAPABILITIES["supplier.advance.record"]).toBe("finance.expenses.create");
    expect(PROCUREMENT_COMMAND_CAPABILITIES["supplier.advance.settle"]).toBe("inventory.supplier-invoices.record");
    expect(PROCUREMENT_COMMAND_CAPABILITIES["opening.import"]).toBe("inventory.reconcile");
  });

  it("computes authoritative issued purchase order total minor including freight and discount", () => {
    const orderId = randomUUID();
    const requestId = randomUUID();
    const order: IssuedPurchaseOrder = {
      id: orderId,
      version: 1,
      branchId: "clinic",
      supplierPartyId: 10,
      currency: "USD",
      shippingMinor: 500,
      discountMinor: 200,
      status: "issued",
      lines: [
        {
          id: "line-1",
          itemId: 1,
          kind: "stock",
          quantity: "10",
          conversion: {
            version: 1,
            itemId: 1,
            enteredUnit: "box",
            baseUnit: "piece",
            baseUnitsPerEnteredUnit: "5",
            enteredPrecision: 0,
            basePrecision: 0,
          },
          price: {
            state: "known",
            currency: "USD",
            unitPriceMinor: 1200,
            reason: "Contract price",
          },
          trackLot: true,
          requiresExpiry: true,
          minimumShelfLifeDays: 30,
          sources: [{ id: "src-1", requestId, requestLineId: "req-1", baseQuantity: "50" }],
        },
      ],
    };
    expect(issuedPurchaseOrderTotalMinor(order)).toBe(12_300);
  });

  it("rejects malformed P21 advance/settlement inputs and P33 import headers fail-closed before touching PostgreSQL", async () => {
    await expect(
      recordSupplierOrderAdvance(ACTOR, randomUUID(), {
        id: "not-a-uuid",
        orderId: randomUUID(),
        amountMinor: 100,
        currency: "YER",
        reason: "Advance payment",
      }),
    ).rejects.toMatchObject({ code: "invalid_document_id" });

    await expect(
      recordSupplierOrderAdvance(ACTOR, randomUUID(), {
        id: randomUUID(),
        orderId: randomUUID(),
        amountMinor: 0,
        currency: "SAR",
        exchangeRate: 140,
        reason: "Zero advance",
      }),
    ).rejects.toMatchObject({ code: "invalid_amount" });

    await expect(
      settleSupplierOrderAdvance(ACTOR, randomUUID(), {
        id: randomUUID(),
        advanceId: randomUUID(),
        invoiceId: randomUUID(),
        amountMinor: 100,
        reason: "   ",
      }),
    ).rejects.toMatchObject({ code: "reason_required" });

    await expect(
      importHistoricalInventoryBalances(ACTOR, randomUUID(), {
        id: randomUUID(),
        importKey: "SYN-OPEN-1",
        locationId: "store-1",
        sourceLabel: "Legacy Sheet",
        reason: "Opening balance migration",
        rows: [],
      }),
    ).rejects.toMatchObject({ code: "invalid_lines" });
  });
});
