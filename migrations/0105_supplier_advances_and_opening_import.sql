CREATE TABLE supplier_po_advances (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES purchase_orders(id),
  supplier_party_id integer NOT NULL REFERENCES parties(id),
  expense_id integer NOT NULL UNIQUE REFERENCES expenses(id),
  currency text NOT NULL CHECK (currency IN ('YER', 'SAR', 'USD')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  exchange_rate numeric(18,6) NOT NULL CHECK (exchange_rate > 0),
  base_amount_minor bigint NOT NULL CHECK (base_amount_minor > 0),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 2000),
  created_by integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX supplier_po_advances_order_idx ON supplier_po_advances (order_id);
CREATE INDEX supplier_po_advances_supplier_idx ON supplier_po_advances (supplier_party_id);
CREATE TRIGGER supplier_po_advances_immutable BEFORE UPDATE OR DELETE ON supplier_po_advances
FOR EACH ROW EXECUTE FUNCTION inventory_procurement_append_only();

CREATE TABLE supplier_po_advance_settlements (
  id uuid PRIMARY KEY,
  advance_id uuid NOT NULL REFERENCES supplier_po_advances(id),
  invoice_id uuid NOT NULL REFERENCES supplier_invoice_postings(invoice_id),
  payable_id integer NOT NULL REFERENCES payables(id),
  allocation_id integer NOT NULL UNIQUE REFERENCES expense_payable_allocations(id),
  currency text NOT NULL CHECK (currency IN ('YER', 'SAR', 'USD')),
  settled_minor bigint NOT NULL CHECK (settled_minor > 0),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 2000),
  created_by integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX supplier_po_advance_settlements_advance_idx ON supplier_po_advance_settlements (advance_id);
CREATE INDEX supplier_po_advance_settlements_invoice_idx ON supplier_po_advance_settlements (invoice_id);
CREATE INDEX supplier_po_advance_settlements_payable_idx ON supplier_po_advance_settlements (payable_id);
CREATE TRIGGER supplier_po_advance_settlements_immutable BEFORE UPDATE OR DELETE ON supplier_po_advance_settlements
FOR EACH ROW EXECUTE FUNCTION inventory_procurement_append_only();

CREATE TABLE inventory_opening_import_batches (
  id uuid PRIMARY KEY,
  import_key text NOT NULL UNIQUE CHECK (length(btrim(import_key)) BETWEEN 1 AND 200),
  location_id text NOT NULL REFERENCES inventory_locations(id),
  source_label text NOT NULL CHECK (length(btrim(source_label)) BETWEEN 1 AND 200),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 2000),
  imported_rows integer NOT NULL CHECK (imported_rows >= 0),
  rejected_rows integer NOT NULL CHECK (rejected_rows >= 0),
  unknown_price_rows integer NOT NULL CHECK (unknown_price_rows >= 0),
  reconciliation jsonb NOT NULL CHECK (jsonb_typeof(reconciliation) = 'object'),
  created_by integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER inventory_opening_import_batches_immutable BEFORE UPDATE OR DELETE ON inventory_opening_import_batches
FOR EACH ROW EXECUTE FUNCTION inventory_procurement_append_only();

CREATE TABLE inventory_opening_import_rows (
  id uuid PRIMARY KEY,
  batch_id uuid NOT NULL REFERENCES inventory_opening_import_batches(id),
  row_number integer NOT NULL CHECK (row_number > 0),
  item_id integer REFERENCES inventory_items(id),
  status text NOT NULL CHECK (status IN ('imported', 'rejected')),
  rejection_reason text,
  entered_qty text NOT NULL,
  base_qty numeric(12,3),
  expiry_date date,
  lot_code text,
  unit_cost_minor bigint CHECK (unit_cost_minor IS NULL OR unit_cost_minor >= 0),
  cost_status text CHECK (cost_status IS NULL OR cost_status IN ('historical_known', 'historical_unknown')),
  movement_id integer UNIQUE REFERENCES inventory_movements(id),
  lot_id uuid UNIQUE REFERENCES stock_lots(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (batch_id, row_number)
);
CREATE TRIGGER inventory_opening_import_rows_immutable BEFORE UPDATE OR DELETE ON inventory_opening_import_rows
FOR EACH ROW EXECUTE FUNCTION inventory_procurement_append_only();
