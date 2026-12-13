import { CLINIC_BASE_CURRENCY, requireCurrency, toBaseAmount, type Currency } from "../money";
import { documentNumberSql } from "../document-numbers";
import { payableAmountSql, payableSettledTotalSql, type DbClient } from "../db";
import type { CanonicalInventoryAuthority } from "./canonical-operation";
import { issuedPurchaseOrderTotalMinor, type IssuedPurchaseOrder } from "./procurement";
import { INVENTORY_CLINIC_SCOPE, inventoryOperation, writeInventoryAudit, type InventoryActor } from "./procurement-store";
import { invariant } from "./quantities";

export interface SupplierOrderAdvanceInput {
  readonly id: string;
  readonly orderId: string;
  readonly amountMinor: number;
  readonly currency: Currency;
  readonly exchangeRate?: number;
  readonly reason: string;
  readonly payeeText?: string | null;
}

export interface SupplierOrderAdvanceSettlementInput {
  readonly id: string;
  readonly advanceId: string;
  readonly invoiceId: string;
  readonly amountMinor: number;
  readonly reason: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function uuid(value: unknown, label: string): string {
  invariant(typeof value === "string" && UUID_RE.test(value), "invalid_document_id", `${label} must be a UUID`);
  return value;
}

function boundedReason(value: unknown): string {
  invariant(typeof value === "string" && value.trim().length > 0 && value.length <= 2000, "reason_required", "A bounded reason is required");
  return value.trim();
}

function positiveMinor(value: unknown, label: string): number {
  invariant(typeof value === "number" && Number.isSafeInteger(value) && value > 0, "invalid_amount", `${label} must be a positive minor integer`);
  return value;
}

function resolveExchangeRate(currency: Currency, supplied: unknown): number {
  const rate = currency === CLINIC_BASE_CURRENCY && supplied === undefined ? 1 : supplied;
  invariant(typeof rate === "number" && Number.isFinite(rate) && rate > 0 && rate <= 1_000_000, "invalid_exchange_rate", "A positive bounded exchange rate is required");
  if (currency === CLINIC_BASE_CURRENCY) {
    invariant(rate === 1, "invalid_exchange_rate", "Base currency exchange rate must be 1");
  }
  return rate;
}

/**
 * Records a supplier advance cash disbursement tied to an issued Purchase Order (P21).
 * Creates a single open-shift expense voucher with payable_id = NULL so settling against
 * a posted supplier invoice later links via expense_payable_allocations without double cash deduction.
 */
export async function recordSupplierOrderAdvance(
  actor: InventoryActor,
  key: string,
  input: SupplierOrderAdvanceInput,
  authority?: CanonicalInventoryAuthority,
) {
  const id = uuid(input?.id, "advance id");
  const orderId = uuid(input?.orderId, "order id");
  const reason = boundedReason(input?.reason);
  const currency = requireCurrency(input?.currency, "دفعة المورد المقدمة", id);
  const amountMinor = positiveMinor(input?.amountMinor, "advance amountMinor");
  const exchangeRate = resolveExchangeRate(currency, input?.exchangeRate);
  const baseAmountMinor = toBaseAmount(amountMinor, currency, CLINIC_BASE_CURRENCY, exchangeRate);
  invariant(Number.isSafeInteger(baseAmountMinor) && baseAmountMinor > 0, "invalid_amount", "Base amount must be positive");

  return inventoryOperation(actor, key, "supplier.advance.record", input, authority ?? true, async (client: DbClient) => {
    const orderResult = await client.query<{
      id: string;
      branch_key: string;
      supplier_party_id: number;
      document: IssuedPurchaseOrder;
    }>(
      "SELECT id, branch_key, supplier_party_id, document FROM purchase_orders WHERE id = $1 FOR UPDATE",
      [orderId],
    );
    const orderRow = orderResult.rows[0];
    invariant(orderRow, "not_found", "Purchase order was not found");
    invariant(orderRow.branch_key === INVENTORY_CLINIC_SCOPE, "branch_mismatch", "Purchase order belongs to another clinic scope");
    invariant(orderRow.document.status === "issued", "order_not_issued", "Purchase order advances require an issued order");
    invariant(orderRow.document.currency === currency, "currency_mismatch", "Advance currency must match the purchase order currency");

    const partyResult = await client.query<{ id: number; kind: string; is_active: boolean; name: string }>(
      "SELECT id, kind, is_active, name FROM parties WHERE id = $1 FOR UPDATE",
      [orderRow.supplier_party_id],
    );
    const supplier = partyResult.rows[0];
    invariant(supplier && supplier.kind === "supplier" && supplier.is_active, "supplier_unavailable", "An active supplier is required");

    const orderTotalMinor = issuedPurchaseOrderTotalMinor(orderRow.document);
    const priorResult = await client.query<{ total: string }>(
      `SELECT COALESCE(SUM(a.amount_minor), 0)::text AS total
         FROM supplier_po_advances a
         JOIN expenses e ON e.id = a.expense_id
        WHERE a.order_id = $1
          AND a.currency = $2
          AND NOT EXISTS (SELECT 1 FROM expenses rev WHERE rev.reversal_of_id = e.id)
        GROUP BY a.currency`,
      [orderId, currency],
    );
    const priorTotal = BigInt(priorResult.rows[0]?.total ?? "0");
    invariant(
      priorTotal + BigInt(amountMinor) <= BigInt(orderTotalMinor),
      "advance_exceeds_order",
      "Cumulative purchase order advances cannot exceed the issued purchase order total",
    );

    const payeeText = typeof input.payeeText === "string" && input.payeeText.trim()
      ? input.payeeText.trim().slice(0, 200)
      : supplier.name;
    const note = `دفعة مقدمة لأمر شراء ${orderId}: ${reason}`.slice(0, 500);

    const expenseResult = await client.query<{ id: number; voucher_number: string }>(
      `INSERT INTO expenses (
         voucher_number, category, party_id, payee_text, shift_id, amount_minor, currency,
         exchange_rate, base_amount_minor, base_currency, payable_id, note, created_by
       )
       SELECT ${documentNumberSql("voucher")}, 'supplier', $1::int, $2::text, s.id, $3::bigint, $4::text,
              $5::numeric, $6::bigint, $7::text, NULL, $8::text, $9::text
         FROM cashier_shifts s
        WHERE s.status = 'open'
        LIMIT 1
        FOR SHARE OF s
       RETURNING id, voucher_number`,
      [
        supplier.id,
        payeeText,
        amountMinor,
        currency,
        exchangeRate,
        baseAmountMinor,
        CLINIC_BASE_CURRENCY,
        note,
        actor.username,
      ],
    );
    const expense = expenseResult.rows[0];
    invariant(expense, "no_shift", "An open cashier shift is required before disbursing a supplier advance");

    await client.query(
      `INSERT INTO supplier_po_advances (
         id, order_id, supplier_party_id, expense_id, currency, amount_minor, exchange_rate, base_amount_minor, reason, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, $8, $9, $10)`,
      [id, orderId, supplier.id, expense.id, currency, amountMinor, exchangeRate, baseAmountMinor, reason, actor.userId],
    );

    await writeInventoryAudit(client, actor, "supplier_po_advance", id, "record", {
      orderId,
      supplierPartyId: supplier.id,
      expenseId: expense.id,
      voucherNumber: expense.voucher_number,
      currency,
      amountMinor,
      exchangeRate,
      baseAmountMinor,
      orderTotalMinor,
      reason,
    });

    return {
      id,
      orderId,
      supplierPartyId: supplier.id,
      expenseId: expense.id,
      voucherNumber: expense.voucher_number,
      currency,
      amountMinor,
      exchangeRate,
      baseAmountMinor,
      remainingUnsettledMinor: amountMinor,
      status: "recorded" as const,
      cashEffects: 1,
      payableEffects: 0,
    };
  });
}

/**
 * Settles part or all of a recorded Purchase Order advance against a posted supplier invoice
 * payable on the same PO via expense_payable_allocations (append-only, zero second cash expense).
 */
export async function settleSupplierOrderAdvance(
  actor: InventoryActor,
  key: string,
  input: SupplierOrderAdvanceSettlementInput,
  authority?: CanonicalInventoryAuthority,
) {
  const id = uuid(input?.id, "settlement id");
  const advanceId = uuid(input?.advanceId, "advance id");
  const invoiceId = uuid(input?.invoiceId, "invoice id");
  const reason = boundedReason(input?.reason);
  const settledMinor = positiveMinor(input?.amountMinor, "settlement amountMinor");

  return inventoryOperation(actor, key, "supplier.advance.settle", input, authority ?? true, async (client: DbClient) => {
    const advanceResult = await client.query<{
      id: string;
      order_id: string;
      supplier_party_id: number;
      expense_id: number;
      currency: Currency;
      amount_minor: string;
      voided: boolean;
    }>(
      `SELECT a.id, a.order_id, a.supplier_party_id, a.expense_id, a.currency, a.amount_minor::text,
              EXISTS (SELECT 1 FROM expenses rev WHERE rev.reversal_of_id = e.id) AS voided
         FROM supplier_po_advances a
         JOIN expenses e ON e.id = a.expense_id
        WHERE a.id = $1
        FOR UPDATE OF a`,
      [advanceId],
    );
    const advance = advanceResult.rows[0];
    invariant(advance, "not_found", "Supplier purchase order advance was not found");
    invariant(!advance.voided, "advance_voided", "A voided supplier advance voucher cannot be settled");

    const invoiceResult = await client.query<{
      order_id: string;
      supplier_party_id: number;
      posted_invoice_id: string | null;
      payable_id: number | null;
      cancelled_id: number | null;
    }>(
      `SELECT i.order_id, i.supplier_party_id, p.invoice_id AS posted_invoice_id,
              l.payable_id, c.adjustment_id AS cancelled_id
         FROM supplier_invoices i
         LEFT JOIN supplier_invoice_postings p ON p.invoice_id = i.id
         LEFT JOIN supplier_invoice_payable_links l ON l.invoice_id = i.id
         LEFT JOIN supplier_invoice_cancellations c ON c.invoice_id = i.id
        WHERE i.id = $1
        FOR UPDATE OF i`,
      [invoiceId],
    );
    const invoice = invoiceResult.rows[0];
    invariant(invoice && invoice.posted_invoice_id && invoice.payable_id !== null, "invoice_not_posted", "Supplier advance settlement requires a posted supplier invoice");
    invariant(invoice.cancelled_id === null, "invoice_cancelled", "Cancelled supplier invoices cannot be settled by an advance");
    invariant(
      invoice.order_id === advance.order_id && invoice.supplier_party_id === advance.supplier_party_id,
      "advance_order_mismatch",
      "Advance settlement must match the invoice purchase order and supplier",
    );

    await client.query("SELECT id FROM parties WHERE id = $1 FOR UPDATE", [advance.supplier_party_id]);
    const payableResult = await client.query<{
      id: number;
      party_id: number;
      currency: Currency;
      exchange_rate: string;
      total_minor: string;
      settled_minor: string;
    }>(
      `SELECT p.id, p.party_id, p.currency, p.exchange_rate::text,
              (${payableAmountSql("p")})::text AS total_minor,
              (${payableSettledTotalSql("p")})::text AS settled_minor
         FROM payables p
        WHERE p.id = $1
        FOR UPDATE OF p`,
      [invoice.payable_id],
    );
    const payable = payableResult.rows[0];
    invariant(payable && payable.party_id === advance.supplier_party_id, "invoice_source_mismatch", "Payable supplier mismatch");
    invariant(payable.currency === advance.currency, "currency_mismatch", "Advance currency and payable currency must match");

    const priorSettlementResult = await client.query<{ settled_minor: string }>(
      "SELECT COALESCE(SUM(settled_minor), 0)::text AS settled_minor FROM supplier_po_advance_settlements WHERE advance_id = $1",
      [advance.id],
    );
    const advanceTotal = BigInt(advance.amount_minor);
    const advanceSettledBefore = BigInt(priorSettlementResult.rows[0]?.settled_minor ?? "0");
    const advanceRemainingBefore = advanceTotal - advanceSettledBefore;
    invariant(BigInt(settledMinor) <= advanceRemainingBefore, "advance_insufficient", "Requested settlement exceeds the remaining unsettled advance balance");

    const payableRemainingBefore = BigInt(payable.total_minor) - BigInt(payable.settled_minor);
    invariant(BigInt(settledMinor) <= payableRemainingBefore, "settlement_exceeds_payable", "Requested settlement exceeds the outstanding supplier invoice payable");

    const allocationResult = await client.query<{ id: number }>(
      `INSERT INTO expense_payable_allocations (
         expense_id, payable_id, paid_minor, payable_currency, payable_exchange_rate, settled_minor
       ) VALUES ($1, $2, $3, $4, $5::numeric, $6)
       RETURNING id`,
      [advance.expense_id, payable.id, settledMinor, payable.currency, payable.exchange_rate, settledMinor],
    );
    const allocationId = allocationResult.rows[0].id;

    await client.query(
      `INSERT INTO supplier_po_advance_settlements (
         id, advance_id, invoice_id, payable_id, allocation_id, currency, settled_minor, reason, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, advance.id, invoiceId, payable.id, allocationId, advance.currency, settledMinor, reason, actor.userId],
    );

    const advanceRemainingAfterMinor = Number(advanceRemainingBefore - BigInt(settledMinor));
    const payableRemainingAfterMinor = Number(payableRemainingBefore - BigInt(settledMinor));

    await writeInventoryAudit(client, actor, "supplier_po_advance", advance.id, "settle", {
      settlementId: id,
      orderId: advance.order_id,
      invoiceId,
      payableId: payable.id,
      allocationId,
      expenseId: advance.expense_id,
      currency: advance.currency,
      settledMinor,
      advanceRemainingAfterMinor,
      payableRemainingAfterMinor,
      reason,
    });

    return {
      id,
      advanceId: advance.id,
      orderId: advance.order_id,
      invoiceId,
      payableId: payable.id,
      allocationId,
      expenseId: advance.expense_id,
      currency: advance.currency,
      settledMinor,
      advanceRemainingAfterMinor,
      payableRemainingAfterMinor,
      status: "settled" as const,
      cashEffects: 0,
      payableEffects: 1,
    };
  });
}
