import { createHash, randomUUID } from "node:crypto";
import { clinicDateString } from "../schedule";
import { CLINIC_ZONE_FALLBACK } from "../clinicZone";
import type { DbClient } from "../db";
import type { CanonicalInventoryAuthority } from "./canonical-operation";
import { verifyLedgerReconciliation } from "./custody-store";
import { INVENTORY_CLINIC_SCOPE, inventoryOperation, writeInventoryAudit, type InventoryActor } from "./procurement-store";
import { invariant, quantityAtoms, quantityText } from "./quantities";

export interface HistoricalBalanceImportRowInput {
  readonly itemId: number;
  readonly quantity: string;
  readonly expiryDate?: string | null;
  readonly lotCode?: string | null;
  readonly unitCostMinor?: number | null;
}

export interface HistoricalBalanceImportInput {
  readonly id: string;
  readonly importKey: string;
  readonly locationId: string;
  readonly sourceLabel: string;
  readonly reason: string;
  readonly rows: readonly HistoricalBalanceImportRowInput[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function normalizeBatchFingerprint(input: HistoricalBalanceImportInput): string {
  return createHash("sha256")
    .update(JSON.stringify({
      locationId: input.locationId,
      sourceLabel: input.sourceLabel.trim(),
      reason: input.reason.trim(),
      rows: input.rows.map((r) => ({
        itemId: r.itemId,
        quantity: r.quantity,
        expiryDate: r.expiryDate ?? null,
        lotCode: r.lotCode?.trim() ?? null,
        unitCostMinor: r.unitCostMinor ?? null,
      })),
    }))
    .digest("hex");
}

/**
 * Idempotently imports historical opening inventory balances into a clinic store location (P33).
 * Creates reconciled `inventory_movements`, `stock_lots` (`cost_snapshot.source = 'legacy_reconciliation'`),
 * and `inventory_movement_allocations`, flags unknown unit costs (`historical_unknown` / lot `missing`)
 * without fabricating zero prices, and records rejected/expired rows explicitly for batch reconciliation.
 */
export async function importHistoricalInventoryBalances(
  actor: InventoryActor,
  key: string,
  input: HistoricalBalanceImportInput,
  authority?: CanonicalInventoryAuthority,
) {
  invariant(typeof input?.id === "string" && UUID_RE.test(input.id), "invalid_document_id", "A batch UUID is required");
  invariant(typeof input?.importKey === "string" && input.importKey.trim().length > 0 && input.importKey.trim().length <= 200, "invalid_import_key", "A bounded importKey is required");
  invariant(typeof input?.locationId === "string" && input.locationId.trim().length > 0, "invalid_location", "An active clinic store location is required");
  invariant(typeof input?.sourceLabel === "string" && input.sourceLabel.trim().length > 0 && input.sourceLabel.trim().length <= 200, "invalid_source_label", "A bounded sourceLabel is required");
  invariant(typeof input?.reason === "string" && input.reason.trim().length > 0 && input.reason.length <= 2000, "reason_required", "A bounded import reason is required");
  invariant(Array.isArray(input?.rows) && input.rows.length > 0 && input.rows.length <= 500, "invalid_lines", "One to 500 opening balance rows are required");

  const importKey = input.importKey.trim();
  const sourceLabel = input.sourceLabel.trim();
  const reason = input.reason.trim();
  const payloadDigest = normalizeBatchFingerprint(input);

  return inventoryOperation(actor, key, "opening.import", input, authority ?? true, async (client: DbClient) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`opening.import:${importKey}`]);
    const existingBatchRes = await client.query<{
      id: string;
      import_key: string;
      location_id: string;
      source_label: string;
      imported_rows: number;
      rejected_rows: number;
      unknown_price_rows: number;
      reconciliation: Record<string, unknown>;
    }>(
      `SELECT id, import_key, location_id, source_label, imported_rows, rejected_rows, unknown_price_rows, reconciliation
         FROM inventory_opening_import_batches
        WHERE import_key = $1
        FOR UPDATE`,
      [importKey],
    );
    const existing = existingBatchRes.rows[0];
    if (existing) {
      invariant(
        existing.reconciliation?.payloadDigest === payloadDigest,
        "duplicate_import_key",
        "This importKey was already committed with different opening balance data",
      );
      const savedRows = await client.query<{
        row_number: number;
        item_id: number | null;
        status: "imported" | "rejected";
        rejection_reason: string | null;
        entered_qty: string;
        base_qty: string | null;
        expiry_date: string | null;
        lot_code: string | null;
        unit_cost_minor: string | null;
        cost_status: string | null;
        movement_id: number | null;
        lot_id: string | null;
      }>(
        `SELECT row_number, item_id, status, rejection_reason, entered_qty, base_qty::text,
                expiry_date::text, lot_code, unit_cost_minor::text, cost_status, movement_id, lot_id::text
           FROM inventory_opening_import_rows
          WHERE batch_id = $1
          ORDER BY row_number`,
        [existing.id],
      );
      return {
        id: existing.id,
        importKey: existing.import_key,
        locationId: existing.location_id,
        sourceLabel: existing.source_label,
        status: "imported" as const,
        replayedImportKey: true,
        importedRows: existing.imported_rows,
        rejectedRows: existing.rejected_rows,
        unknownPriceRows: existing.unknown_price_rows,
        reconciliation: existing.reconciliation,
        rows: savedRows.rows.map((row) => ({
          rowNumber: row.row_number,
          itemId: row.item_id,
          status: row.status,
          rejectionReason: row.rejection_reason,
          enteredQty: row.entered_qty,
          baseQty: row.base_qty,
          expiryDate: row.expiry_date,
          lotCode: row.lot_code,
          unitCostMinor: row.unit_cost_minor === null ? null : Number(row.unit_cost_minor),
          costStatus: row.cost_status,
          movementId: row.movement_id,
          lotId: row.lot_id,
        })),
        stockEffects: 0,
        cashEffects: 0,
        payableEffects: 0,
      };
    }

    const locResult = await client.query<{ id: string; kind: string; branch_key: string; is_active: boolean }>(
      "SELECT id, kind, branch_key, is_active FROM inventory_locations WHERE id = $1 FOR SHARE",
      [input.locationId],
    );
    const location = locResult.rows[0];
    invariant(
      location && location.is_active && location.kind === "store" && location.branch_key === INVENTORY_CLINIC_SCOPE,
      "location_forbidden",
      "Historical opening import requires an active clinic store location",
    );

    const candidateItemIds = [...new Set(
      input.rows
        .map((row) => row.itemId)
        .filter((itemId) => typeof itemId === "number" && Number.isSafeInteger(itemId) && itemId > 0),
    )].sort((a, b) => a - b);

    const itemsById = new Map<number, {
      id: number;
      unit: string;
      isActive: boolean;
      conversionVersion: number;
      basePrecision: 0 | 1 | 2 | 3;
      requiresExpiry: boolean;
    }>();

    if (candidateItemIds.length > 0) {
      const itemRows = await client.query<{ id: number; unit: string; is_active: boolean }>(
        "SELECT id, unit, is_active FROM inventory_items WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE",
        [candidateItemIds],
      );
      for (const item of itemRows.rows) {
        const unitRes = await client.query<{ version: number; base_precision: number }>(
          "SELECT version, base_precision FROM inventory_item_unit_versions WHERE item_id = $1 AND base_unit = $2 ORDER BY version DESC LIMIT 1",
          [item.id, item.unit],
        );
        const expiryRes = await client.query<{ requires_expiry: boolean }>(
          `SELECT COALESCE(
            (SELECT BOOL_OR(req_exp) FROM (
              SELECT (l.cost_snapshot->>'requiresExpiry')::boolean AS req_exp FROM stock_lots l WHERE l.item_id = $1 AND l.cost_snapshot ? 'requiresExpiry'
              UNION ALL
              SELECT (line->>'requiresExpiry')::boolean AS req_exp FROM purchase_orders po CROSS JOIN LATERAL jsonb_array_elements(po.document->'lines') AS line WHERE (line->>'itemId')::int = $1 AND line ? 'requiresExpiry'
            ) policy_sources),
            TRUE
          ) AS requires_expiry`,
          [item.id],
        );
        itemsById.set(item.id, {
          id: item.id,
          unit: item.unit,
          isActive: item.is_active,
          conversionVersion: unitRes.rows[0]?.version ?? 1,
          basePrecision: (unitRes.rows[0]?.base_precision ?? 0) as 0 | 1 | 2 | 3,
          requiresExpiry: expiryRes.rows[0]?.requires_expiry !== false,
        });
      }
    }

    const today = clinicDateString(new Date(), CLINIC_ZONE_FALLBACK);
    const totalBaseQtyByItem: Record<string, string> = {};
    const unknownPriceItems: number[] = [];
    const touchedItemIds = new Set<number>();
    const results: Array<{
      id: string;
      rowNumber: number;
      itemId: number | null;
      status: "imported" | "rejected";
      rejectionReason: string | null;
      enteredQty: string;
      baseQty: string | null;
      expiryDate: string | null;
      lotCode: string | null;
      unitCostMinor: number | null;
      costStatus: "historical_known" | "historical_unknown" | null;
      movementId: number | null;
      lotId: string | null;
    }> = [];

    let importedRows = 0;
    let rejectedRows = 0;
    let unknownPriceRows = 0;
    const movementReason = `رصيد افتتاحي تاريخي (${sourceLabel}): ${reason}`.slice(0, 500);

    for (let index = 0; index < input.rows.length; index += 1) {
      const row = input.rows[index];
      const rowNumber = index + 1;
      const enteredQty = typeof row?.quantity === "string" ? row.quantity : String(row?.quantity ?? "");
      const lotCode = typeof row?.lotCode === "string" && row.lotCode.trim() ? row.lotCode.trim().slice(0, 100) : null;
      const rawExpiry = row?.expiryDate === undefined || row?.expiryDate === null || row?.expiryDate === ""
        ? null
        : String(row.expiryDate).trim();
      const itemId = typeof row?.itemId === "number" && Number.isSafeInteger(row.itemId) && row.itemId > 0 ? row.itemId : null;
      const item = itemId !== null ? itemsById.get(itemId) : undefined;

      const reject = (rejectionReason: string) => {
        rejectedRows += 1;
        results.push({
          id: randomUUID(),
          rowNumber,
          itemId: item ? item.id : null,
          status: "rejected",
          rejectionReason,
          enteredQty: enteredQty || "0",
          baseQty: null,
          expiryDate: rawExpiry && isValidIsoDate(rawExpiry) ? rawExpiry : null,
          lotCode,
          unitCostMinor: typeof row?.unitCostMinor === "number" && Number.isSafeInteger(row.unitCostMinor) && row.unitCostMinor >= 0 ? row.unitCostMinor : null,
          costStatus: null,
          movementId: null,
          lotId: null,
        });
      };

      if (!item || !item.isActive) {
        reject("item_unavailable");
        continue;
      }
      let atoms: bigint;
      try {
        atoms = quantityAtoms(enteredQty, item.basePrecision);
      } catch {
        reject("invalid_quantity");
        continue;
      }
      if (rawExpiry !== null && !isValidIsoDate(rawExpiry)) {
        reject("invalid_expiry_date");
        continue;
      }
      if (rawExpiry === null && item.requiresExpiry) {
        reject("expiry_required");
        continue;
      }
      if (rawExpiry !== null && rawExpiry < today) {
        reject("expired_stock");
        continue;
      }
      const hasCost = row.unitCostMinor !== undefined && row.unitCostMinor !== null;
      if (hasCost && (typeof row.unitCostMinor !== "number" || !Number.isSafeInteger(row.unitCostMinor) || row.unitCostMinor < 0)) {
        reject("invalid_unit_cost");
        continue;
      }

      const unitCostMinor = hasCost ? row.unitCostMinor! : null;
      const costStatus = unitCostMinor === null ? "historical_unknown" : "historical_known";
      const lotCostStatus = unitCostMinor === null ? "missing" : "known";
      const baseQtyText = quantityText(atoms);

      if (unitCostMinor === null) {
        unknownPriceRows += 1;
        if (!unknownPriceItems.includes(item.id)) unknownPriceItems.push(item.id);
      }

      const movRes = await client.query<{ id: number }>(
        `INSERT INTO inventory_movements (item_id, kind, qty, expiry_date, reason, created_by, unit_cost_minor)
         VALUES ($1, 'in', $2::numeric, $3::date, $4, $5, $6)
         RETURNING id`,
        [item.id, baseQtyText, rawExpiry, movementReason, actor.username, unitCostMinor],
      );
      const movementId = movRes.rows[0].id;
      const lotId = randomUUID();
      const costSnapshot = {
        source: "legacy_reconciliation",
        importSource: "opening_import",
        batchId: input.id,
        importKey,
        sourceLabel,
        unitCostMinor,
        costState: costStatus,
        requiresExpiry: item.requiresExpiry,
        conversion: {
          version: item.conversionVersion,
          baseUnit: item.unit,
          basePrecision: item.basePrecision,
        },
      };

      await client.query(
        `INSERT INTO stock_lots (
           id, receipt_line_id, item_id, location_id, movement_id, lot_code, expiry_date, status, cost_status, cost_snapshot
         ) VALUES ($1, NULL, $2, $3, $4, $5, $6::date, 'accepted', $7, $8::jsonb)`,
        [lotId, item.id, location.id, movementId, lotCode, rawExpiry, lotCostStatus, JSON.stringify(costSnapshot)],
      );
      await client.query(
        "INSERT INTO inventory_movement_allocations (id, movement_id, lot_id, location_id, qty) VALUES ($1, $2, $3, $4, $5::numeric)",
        [randomUUID(), movementId, lotId, location.id, baseQtyText],
      );

      importedRows += 1;
      touchedItemIds.add(item.id);
      const prevAtoms = totalBaseQtyByItem[String(item.id)] ? quantityAtoms(totalBaseQtyByItem[String(item.id)], 3, true) : 0n;
      totalBaseQtyByItem[String(item.id)] = quantityText(prevAtoms + atoms);
      results.push({
        id: randomUUID(),
        rowNumber,
        itemId: item.id,
        status: "imported",
        rejectionReason: null,
        enteredQty,
        baseQty: baseQtyText,
        expiryDate: rawExpiry,
        lotCode,
        unitCostMinor,
        costStatus,
        movementId,
        lotId,
      });
    }

    if (touchedItemIds.size > 0) {
      await verifyLedgerReconciliation(client, [...touchedItemIds].sort((a, b) => a - b));
    }

    const reconciliation = {
      payloadDigest,
      totalRows: input.rows.length,
      importedRows,
      rejectedRows,
      unknownPriceRows,
      unknownPriceItems: [...unknownPriceItems].sort((a, b) => a - b),
      totalBaseQtyByItem,
    };

    await client.query(
      `INSERT INTO inventory_opening_import_batches (
         id, import_key, location_id, source_label, reason, imported_rows, rejected_rows, unknown_price_rows, reconciliation, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
      [
        input.id,
        importKey,
        location.id,
        sourceLabel,
        reason,
        importedRows,
        rejectedRows,
        unknownPriceRows,
        JSON.stringify(reconciliation),
        actor.userId,
      ],
    );

    for (const r of results) {
      await client.query(
        `INSERT INTO inventory_opening_import_rows (
           id, batch_id, row_number, item_id, status, rejection_reason, entered_qty, base_qty,
           expiry_date, lot_code, unit_cost_minor, cost_status, movement_id, lot_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::numeric, $9::date, $10, $11, $12, $13, $14)`,
        [
          r.id,
          input.id,
          r.rowNumber,
          r.itemId,
          r.status,
          r.rejectionReason,
          r.enteredQty,
          r.baseQty,
          r.expiryDate,
          r.lotCode,
          r.unitCostMinor,
          r.costStatus,
          r.movementId,
          r.lotId,
        ],
      );
    }

    await writeInventoryAudit(client, actor, "inventory_opening_import", input.id, "import", {
      importKey,
      locationId: location.id,
      sourceLabel,
      importedRows,
      rejectedRows,
      unknownPriceRows,
      unknownPriceItems: reconciliation.unknownPriceItems,
      reason,
    });

    return {
      id: input.id,
      importKey,
      locationId: location.id,
      sourceLabel,
      status: "imported" as const,
      replayedImportKey: false,
      importedRows,
      rejectedRows,
      unknownPriceRows,
      reconciliation,
      rows: results,
      stockEffects: importedRows,
      cashEffects: 0,
      payableEffects: 0,
    };
  });
}
