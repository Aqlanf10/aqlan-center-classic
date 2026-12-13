-- 0096_ortho_adjustment_photos.sql
-- Provisional migration number (0090 reserved for DOT/Codex coordination)
-- Chairside adjustment draft/idempotency, multi-photo album linked to patient_documents & visits (zero DB Blobs), and lock/reopen governance

ALTER TABLE ortho_adjustments
  ADD COLUMN IF NOT EXISTS is_draft BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS client_request_key TEXT,
  ADD COLUMN IF NOT EXISTS performing_doctor TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ortho_adjustments_client_req_key
  ON ortho_adjustments (case_id, client_request_key)
  WHERE client_request_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS ortho_adjustment_photos (
  id SERIAL PRIMARY KEY,
  adjustment_id INTEGER NOT NULL REFERENCES ortho_adjustments(id) ON DELETE CASCADE,
  case_id INTEGER NOT NULL REFERENCES ortho_cases(id) ON DELETE CASCADE,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  visit_id INTEGER REFERENCES visits(id) ON DELETE SET NULL,
  document_id INTEGER NOT NULL REFERENCES patient_documents(id) ON DELETE CASCADE,
  parent_photo_id INTEGER REFERENCES ortho_adjustment_photos(id) ON DELETE SET NULL,
  photo_stage TEXT NOT NULL DEFAULT 'progress',
  capture_phase TEXT NOT NULL DEFAULT 'after_procedure' CHECK (capture_phase IN ('before_procedure', 'during_procedure', 'after_procedure', 'general')),
  photo_view TEXT NOT NULL DEFAULT 'other',
  caption TEXT NOT NULL DEFAULT '',
  is_derived BOOLEAN NOT NULL DEFAULT FALSE,
  client_upload_key TEXT,
  taken_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  performing_doctor TEXT,
  uploaded_by TEXT NOT NULL
);

ALTER TABLE ortho_adjustment_photos
  ADD COLUMN IF NOT EXISTS visit_id INTEGER REFERENCES visits(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS capture_phase TEXT NOT NULL DEFAULT 'after_procedure',
  ADD COLUMN IF NOT EXISTS performing_doctor TEXT;

DO $$
BEGIN
  ALTER TABLE ortho_adjustment_photos DROP CONSTRAINT IF EXISTS ortho_adjustment_photos_capture_phase_check;
  ALTER TABLE ortho_adjustment_photos
    ADD CONSTRAINT ortho_adjustment_photos_capture_phase_check
    CHECK (capture_phase IN ('before_procedure', 'during_procedure', 'after_procedure', 'general'));
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ortho_adj_photos_idempotent
  ON ortho_adjustment_photos (adjustment_id, client_upload_key)
  WHERE client_upload_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ortho_adj_photos_adj
  ON ortho_adjustment_photos (adjustment_id, taken_at DESC);

CREATE TABLE IF NOT EXISTS ortho_adjustment_locks (
  adjustment_id INTEGER PRIMARY KEY REFERENCES ortho_adjustments(id) ON DELETE CASCADE,
  locked BOOLEAN NOT NULL DEFAULT TRUE,
  approved_by TEXT NOT NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reopened_by TEXT,
  reopened_at TIMESTAMPTZ,
  reopen_reason TEXT
);
