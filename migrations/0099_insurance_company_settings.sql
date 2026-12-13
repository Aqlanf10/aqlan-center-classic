-- 0099_insurance_company_settings.sql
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
