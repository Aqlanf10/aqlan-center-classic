import { randomUUID } from "node:crypto";
import { payableAmountSql, payableSettledTotalSql, type DbClient } from "../db";
import type { InvoiceMatchPlan, SupplierInvoiceRevision } from "./procurement";
import { writeInventoryAudit, type InventoryActor } from "./procurement-store";
import { invariant, quantityAtoms } from "./quantities";
import { LOT_LOCATION_BALANCES_SQL, verifyLedgerReconciliation } from "./custody-store";

export interface SupplierReturnInput {
  invoiceLineId: string; receiptLineId: string; quantity: string; creditNote: string; creditMinor: number;
}
export function validSupplierReturn(input: SupplierReturnInput | undefined): input is SupplierReturnInput {
  return !!input && [input.invoiceLineId,input.receiptLineId,input.creditNote].every(v=>typeof v==="string" && v.trim().length>0 && v.length<=100)
    && typeof input.quantity==="string" && /^[0-9]{1,9}(?:\.[0-9]{1,3})?$/.test(input.quantity) && Number(input.quantity)>0
    && Number.isSafeInteger(input.creditMinor) && input.creditMinor>0;
}

export async function recordSupplierReturn(client: DbClient, actor: InventoryActor, document: SupplierInvoiceRevision,
  plan: InvoiceMatchPlan, payableId: number, input: SupplierReturnInput, reason: string) {
  invariant(validSupplierReturn(input),"invalid_document","A source receipt, quantity, supplier credit number and amount are required");
  const qty = quantityAtoms(input.quantity);
  const matched = plan.lines.find(l=>l.invoiceLineId===input.invoiceLineId);
  const line = document.lines.find(l=>l.id===input.invoiceLineId);
  invariant(plan.status==="matched" && line && matched && matched.lineTotalMinor!==null,"invoice_source_mismatch","Return requires the posted matched invoice line");
  const allocated = line.receiptAllocations.filter(a=>a.receiptLineId===input.receiptLineId).reduce((sum,a)=>sum+quantityAtoms(a.baseQuantity),0n);
  await client.query("SELECT id FROM parties WHERE id=$1 FOR UPDATE",[document.supplierPartyId]);
  const {rows:[debt]}=await client.query(`SELECT id,(${payableAmountSql("p")}-${payableSettledTotalSql("p")})::text AS open
    FROM payables p WHERE id=$1 AND party_id=$2 AND currency=$3 FOR UPDATE`,[payableId,document.supplierPartyId,document.currency]);
  invariant(debt && BigInt(debt.open)>=BigInt(input.creditMinor),"credit_exceeds_outstanding","Credit above the outstanding payable needs a separate supplier receivable");
  const {rows:[prior]}=await client.query(`SELECT coalesce(sum(base_qty),0)::text AS all_qty,
    coalesce(sum(base_qty) FILTER (WHERE receipt_line_id=$3),0)::text AS from_receipt
    FROM supplier_invoice_returns WHERE invoice_id=$1 AND invoice_line_id=$2`,[document.id,line.id,input.receiptLineId]);
  invariant(qty+quantityAtoms(prior.from_receipt,3,true)<=allocated,"return_exceeds_receipt","Returned quantity exceeds matched receipt");
  const totalQty=quantityAtoms(matched.baseQuantity), priorQty=quantityAtoms(prior.all_qty,3,true);
  const net=BigInt(matched.lineTotalMinor-(plan.charges.find(c=>c.invoiceLineId===line.id)?.discountMinor??0));
  // Allocate the actual net merchandise price cumulatively; freight stays on the purchase.
  const credit=net*(priorQty+qty)/totalQty-net*priorQty/totalQty;
  invariant(credit===BigInt(input.creditMinor),"credit_mismatch","The credit note must match the matched merchandise quantity and price");
  const {rows:[lot]}=await client.query(`SELECT lot.id,lot.item_id,lot.location_id FROM stock_lots lot
    JOIN goods_receipt_lines g ON g.id=lot.receipt_line_id WHERE g.id=$1 AND g.disposition='accepted' AND lot.status='accepted'`,[input.receiptLineId]);
  invariant(lot,"invoice_source_mismatch","Accepted receipt lot required");
  await client.query("SELECT id FROM inventory_items WHERE id=$1 FOR UPDATE",[lot.item_id]);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[`custody.lot_loc:${lot.location_id}:${lot.id}`]);
  await verifyLedgerReconciliation(client,[lot.item_id]);
  const {rows:[balance]}=await client.query(`SELECT qty FROM (${LOT_LOCATION_BALANCES_SQL}) b WHERE lot_id=$1 AND location_id=$2`,[lot.id,lot.location_id]);
  invariant(balance && quantityAtoms(balance.qty,3,true)>=qty,"insufficient_stock","The source lot no longer holds the requested quantity");
  const {rows:[movement]}=await client.query("INSERT INTO inventory_movements(item_id,kind,qty,reason,created_by,is_return) VALUES($1,'out',$2,$3,$4,true) RETURNING id",
    [lot.item_id,input.quantity,reason,actor.username]);
  await client.query("INSERT INTO inventory_movement_allocations(id,movement_id,lot_id,location_id,qty) VALUES($1,$2,$3,$4,$5)",[randomUUID(),movement.id,lot.id,lot.location_id,input.quantity]);
  const {rows:[adjustment]}=await client.query("INSERT INTO payable_adjustments(payable_id,delta_minor,reason,created_by) VALUES($1,-$2::bigint,$3,$4) RETURNING id",
    [payableId,input.creditMinor,reason,actor.username]);
  await client.query(`INSERT INTO supplier_invoice_returns(id,invoice_id,invoice_line_id,receipt_line_id,lot_id,supplier_id,credit_note,base_qty,movement_id,adjustment_id,credit_minor,created_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,[randomUUID(),document.id,line.id,input.receiptLineId,lot.id,document.supplierPartyId,input.creditNote.trim(),input.quantity,movement.id,adjustment.id,input.creditMinor,actor.userId]);
  await writeInventoryAudit(client,actor,"supplier_invoice",document.id,"partial_return",{...input,reason,movementId:movement.id,adjustmentId:adjustment.id});
  return {invoiceId:document.id,payableId,movementId:movement.id,adjustmentId:adjustment.id,status:"returned",creditMinor:input.creditMinor,stockEffects:1,cashEffects:0};
}
