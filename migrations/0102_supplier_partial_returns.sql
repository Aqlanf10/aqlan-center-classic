CREATE TABLE supplier_invoice_returns (
  id uuid PRIMARY KEY,
  invoice_id uuid NOT NULL REFERENCES supplier_invoice_postings(invoice_id),
  invoice_line_id text NOT NULL,
  receipt_line_id text NOT NULL REFERENCES goods_receipt_lines(id),
  lot_id uuid NOT NULL REFERENCES stock_lots(id),
  supplier_id integer NOT NULL REFERENCES parties(id),
  credit_note text NOT NULL CHECK(length(btrim(credit_note)) BETWEEN 1 AND 100),
  base_qty numeric(12,3) NOT NULL CHECK(base_qty>0),
  movement_id integer NOT NULL UNIQUE REFERENCES inventory_movements(id),
  adjustment_id integer NOT NULL UNIQUE REFERENCES payable_adjustments(id),
  credit_minor bigint NOT NULL CHECK(credit_minor>0),
  created_by integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX supplier_return_note_unique ON supplier_invoice_returns(supplier_id,upper(btrim(credit_note)));
CREATE TRIGGER supplier_return_immutable BEFORE UPDATE OR DELETE ON supplier_invoice_returns
FOR EACH ROW EXECUTE FUNCTION inventory_procurement_append_only();
CREATE OR REPLACE FUNCTION inventory_invoice_adjustment_source_guard() RETURNS TRIGGER AS $guard$
DECLARE adjustment INTEGER; BEGIN
 IF TG_TABLE_NAME='payable_adjustments' THEN
 IF NOT EXISTS(SELECT 1 FROM supplier_invoice_payable_links WHERE payable_id=NEW.payable_id) THEN RETURN NEW; END IF;
 adjustment:=NEW.id;
 ELSE adjustment:=NEW.adjustment_id; END IF;
 -- A credit is a separate immutable source with one matching outbound lot allocation.
 IF EXISTS (SELECT 1 FROM supplier_invoice_returns r
   JOIN supplier_invoice_payable_links l ON l.invoice_id=r.invoice_id
   JOIN supplier_invoices i ON i.id=r.invoice_id AND i.supplier_party_id=r.supplier_id
   JOIN supplier_invoice_postings posting ON posting.invoice_id=i.id
   JOIN supplier_invoice_revisions rev ON rev.invoice_id=posting.invoice_id AND rev.version=posting.version
   JOIN LATERAL jsonb_array_elements(rev.match_plan->'lines') line ON line->>'invoiceLineId'=r.invoice_line_id
   JOIN LATERAL jsonb_array_elements(rev.match_plan->'charges') charge ON charge->>'invoiceLineId'=r.invoice_line_id
   JOIN payable_adjustments a ON a.id=r.adjustment_id AND a.payable_id=l.payable_id AND a.delta_minor=-r.credit_minor
   JOIN goods_receipt_lines g ON g.id=r.receipt_line_id AND g.order_id=i.order_id AND g.disposition='accepted'
   JOIN stock_lots lot ON lot.id=r.lot_id AND lot.receipt_line_id=g.id
   JOIN inventory_movements m ON m.id=r.movement_id AND m.item_id=lot.item_id AND m.kind='out' AND m.is_return AND m.qty=r.base_qty
   JOIN inventory_movement_allocations ma ON ma.movement_id=m.id AND ma.lot_id=lot.id AND ma.location_id=lot.location_id AND ma.qty=r.base_qty
   WHERE r.adjustment_id=adjustment AND NOT EXISTS(SELECT 1 FROM supplier_invoice_cancellations WHERE invoice_id=r.invoice_id)
   AND (SELECT coalesce(sum(base_qty),0) FROM inventory_effective_invoice_allocations WHERE invoice_id=r.invoice_id AND invoice_line_id=r.invoice_line_id AND receipt_line_id=g.id)
       >= (SELECT sum(base_qty) FROM supplier_invoice_returns WHERE invoice_id=r.invoice_id AND invoice_line_id=r.invoice_line_id AND receipt_line_id=g.id)
   AND (SELECT sum(x.credit_minor) = floor(sum(x.base_qty) *
       ((line->>'lineTotalMinor')::numeric-(charge->>'discountMinor')::numeric)/nullif((line->>'baseQuantity')::numeric,0))
     FROM supplier_invoice_returns x WHERE x.invoice_id=r.invoice_id AND x.invoice_line_id=r.invoice_line_id)
 ) THEN RETURN NEW; END IF;
 IF NOT EXISTS(SELECT 1 FROM supplier_invoice_cancellations c
 JOIN supplier_invoice_payable_links l ON l.invoice_id=c.invoice_id AND l.payable_id=c.payable_id
 JOIN supplier_invoice_postings s ON s.invoice_id=c.invoice_id
 JOIN payables p ON p.id=c.payable_id
 JOIN payable_adjustments a ON a.id=c.adjustment_id AND a.payable_id=p.id
 WHERE a.id=adjustment AND p.source_type='operational' AND p.lab_order_id IS NULL
 AND a.delta_minor=-p.amount_minor AND c.amount_minor=p.amount_minor
 AND c.currency=p.currency AND c.exchange_rate=p.exchange_rate AND c.base_amount_minor=p.base_amount_minor
 AND a.reason=c.reason
 AND NOT EXISTS(SELECT 1 FROM payable_adjustments extra WHERE extra.payable_id=p.id AND extra.id<>a.id)) THEN
 RAISE EXCEPTION 'Inventory adjustment requires exact immutable invoice cancellation source'; END IF;
 RETURN NEW;
END $guard$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER supplier_return_source_guard AFTER INSERT ON supplier_invoice_returns
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION inventory_invoice_adjustment_source_guard();
