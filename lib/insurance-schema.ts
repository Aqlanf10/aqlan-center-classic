// Kept byte-for-byte identical to migrations/0098_insurance_billing_automation.sql
// and migrations/0099_insurance_company_settings.sql so ensureSchema() and SQL
// migrations converge to the exact same database schema.

export const INSURANCE_BILLING_AUTOMATION_SQL = `-- 0098_insurance_billing_automation.sql
-- Billing & Insurance Automation: insurance companies, documented insurer approvals,
-- and append-only insurer payments/refunds. Strictly multi-currency isolated.

CREATE SEQUENCE IF NOT EXISTS insurance_receipt_number_seq START 1;

CREATE TABLE IF NOT EXISTS insurance_companies (
  id               SERIAL PRIMARY KEY,
  name             TEXT NOT NULL,
  code             TEXT UNIQUE,
  phone            TEXT,
  email            TEXT,
  contact_person   TEXT,
  default_currency TEXT NOT NULL DEFAULT 'YER' CHECK (default_currency IN ('YER', 'SAR', 'USD')),
  is_active        BOOLEAN NOT NULL DEFAULT TRUE,
  note             TEXT,
  created_by       TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_insurance_companies_active_name
  ON insurance_companies (is_active, name);

CREATE TABLE IF NOT EXISTS insurance_approvals (
  id                    SERIAL PRIMARY KEY,
  insurance_company_id  INTEGER NOT NULL REFERENCES insurance_companies(id) ON DELETE RESTRICT,
  insurer_name_snapshot TEXT NOT NULL,
  patient_id            INTEGER NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  invoice_id            INTEGER NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  plan_id               INTEGER REFERENCES treatment_plans(id) ON DELETE SET NULL,
  approval_number       TEXT NOT NULL,
  approval_date         DATE NOT NULL,
  approved_minor        BIGINT NOT NULL CHECK (approved_minor > 0),
  currency              TEXT NOT NULL CHECK (currency IN ('YER', 'SAR', 'USD')),
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'voided')),
  void_reason           TEXT,
  voided_by             TEXT,
  voided_at             TIMESTAMPTZ,
  note                  TEXT,
  idempotency_key       TEXT UNIQUE,
  request_hash          TEXT,
  recorded_by           TEXT NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (status = 'active' AND voided_at IS NULL)
    OR (status = 'voided' AND voided_at IS NOT NULL AND void_reason IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_insurance_approvals_active_unique
  ON insurance_approvals (insurance_company_id, invoice_id, LOWER(TRIM(approval_number)))
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_insurance_approvals_invoice_status
  ON insurance_approvals (invoice_id, status, currency);

CREATE INDEX IF NOT EXISTS idx_insurance_approvals_patient_status
  ON insurance_approvals (patient_id, status, currency);

CREATE INDEX IF NOT EXISTS idx_insurance_approvals_company_currency
  ON insurance_approvals (insurance_company_id, currency, status, approval_date);

CREATE TABLE IF NOT EXISTS insurance_payments (
  id                    SERIAL PRIMARY KEY,
  receipt_number        TEXT NOT NULL UNIQUE,
  insurance_company_id  INTEGER NOT NULL REFERENCES insurance_companies(id) ON DELETE RESTRICT,
  approval_id           INTEGER NOT NULL REFERENCES insurance_approvals(id) ON DELETE RESTRICT,
  invoice_id            INTEGER NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  patient_id            INTEGER NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  kind                  TEXT NOT NULL DEFAULT 'payment' CHECK (kind IN ('payment', 'refund')),
  reversal_of_id        INTEGER REFERENCES insurance_payments(id) ON DELETE RESTRICT,
  amount_minor          BIGINT NOT NULL CHECK (amount_minor > 0),
  currency              TEXT NOT NULL CHECK (currency IN ('YER', 'SAR', 'USD')),
  method                TEXT NOT NULL DEFAULT 'transfer' CHECK (method IN ('cash', 'transfer')),
  payment_date          DATE NOT NULL,
  reference_number      TEXT,
  shift_id              INTEGER REFERENCES cashier_shifts(id) ON DELETE RESTRICT,
  note                  TEXT,
  idempotency_key       TEXT UNIQUE,
  request_hash          TEXT,
  recorded_by           TEXT NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (kind = 'payment' AND reversal_of_id IS NULL)
    OR (kind = 'refund' AND reversal_of_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_insurance_payments_approval_kind
  ON insurance_payments (approval_id, kind, currency);

CREATE INDEX IF NOT EXISTS idx_insurance_payments_company_currency
  ON insurance_payments (insurance_company_id, currency, payment_date);

CREATE INDEX IF NOT EXISTS idx_insurance_payments_invoice
  ON insurance_payments (invoice_id, currency);
`;

export const INSURANCE_COMPANY_SETTINGS_SQL = `-- 0099_insurance_company_settings.sql
-- Insurance company coverage rules & GL account mapping (receivable + settlement asset).
-- Strictly additive and idempotent so databases with earlier 0098 upgrade cleanly.

ALTER TABLE insurance_companies
  ADD COLUMN IF NOT EXISTS default_coverage_percent SMALLINT NOT NULL DEFAULT 80,
  ADD COLUMN IF NOT EXISTS max_coverage_minor BIGINT,
  ADD COLUMN IF NOT EXISTS receivable_account_code TEXT NOT NULL DEFAULT '1202',
  ADD COLUMN IF NOT EXISTS settlement_asset_account_code TEXT NOT NULL DEFAULT '1111';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'insurance_companies_default_coverage_percent_check'
      AND conrelid = 'public.insurance_companies'::regclass
  ) THEN
    ALTER TABLE insurance_companies
      ADD CONSTRAINT insurance_companies_default_coverage_percent_check
      CHECK (default_coverage_percent >= 0 AND default_coverage_percent <= 100);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'insurance_companies_max_coverage_minor_check'
      AND conrelid = 'public.insurance_companies'::regclass
  ) THEN
    ALTER TABLE insurance_companies
      ADD CONSTRAINT insurance_companies_max_coverage_minor_check
      CHECK (max_coverage_minor IS NULL OR max_coverage_minor >= 0);
  END IF;
END
$$;
`;
