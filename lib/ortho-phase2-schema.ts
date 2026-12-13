/**
 * Canonical runtime SQL strings for OrthoCore Phase 2 migrations (0095–0097).
 * Must remain byte-for-byte identical to migrations/0095..0097_*.sql so both
 * `migrate()` and `ensureSchema()` -> `applyRuntimeMigrationFiles()` converge
 * to the exact same SHA-256 checksums and database catalog.
 */

export const ORTHO_PRIVACY_PERMISSIONS_SQL = `-- 0095_ortho_privacy_permissions.sql
-- Provisional migration number (0090 reserved for DOT/Codex coordination)
-- Granular Orthodontic Privacy & Permissions Engine: True Owner vs Admin separation, 9 scope levels, delegation bounds & audit log

CREATE TABLE IF NOT EXISTS ortho_permission_rules (
  id TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('role', 'user')),
  subject_key TEXT NOT NULL,
  permission_key TEXT NOT NULL,
  effect TEXT NOT NULL CHECK (effect IN ('allow', 'deny')),
  scope_type TEXT NOT NULL DEFAULT 'global' CHECK (scope_type IN ('global', 'branch', 'doctor', 'patient', 'case', 'section', 'tab', 'field', 'operation')),
  scope_value TEXT,
  expires_at TIMESTAMPTZ,
  reason TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  granted_by_is_owner BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revoked_by TEXT
);

ALTER TABLE ortho_permission_rules
  ADD COLUMN IF NOT EXISTS granted_by_is_owner BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
BEGIN
  ALTER TABLE ortho_permission_rules DROP CONSTRAINT IF EXISTS ortho_permission_rules_scope_type_check;
  ALTER TABLE ortho_permission_rules
    ADD CONSTRAINT ortho_permission_rules_scope_type_check
    CHECK (scope_type IN ('global', 'branch', 'doctor', 'patient', 'case', 'section', 'tab', 'field', 'operation'));
END $$;

CREATE INDEX IF NOT EXISTS idx_ortho_perm_rules_subject
  ON ortho_permission_rules (subject_type, subject_key)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ortho_perm_rules_perm
  ON ortho_permission_rules (permission_key)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS ortho_permission_delegations (
  id TEXT PRIMARY KEY,
  delegate_user_id TEXT NOT NULL,
  allowed_permission_keys_json TEXT NOT NULL DEFAULT '[]',
  allowed_branches_json TEXT NOT NULL DEFAULT '[]',
  allowed_doctors_json TEXT NOT NULL DEFAULT '[]',
  allowed_cases_json TEXT NOT NULL DEFAULT '[]',
  expires_at TIMESTAMPTZ,
  reason TEXT NOT NULL DEFAULT '',
  granted_by TEXT NOT NULL,
  created_by_is_owner BOOLEAN NOT NULL DEFAULT FALSE,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revoked_by TEXT
);

ALTER TABLE ortho_permission_delegations
  ADD COLUMN IF NOT EXISTS allowed_doctors_json TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS allowed_cases_json TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS created_by_is_owner BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS revoked_by TEXT;

CREATE INDEX IF NOT EXISTS idx_ortho_perm_delegations_delegate
  ON ortho_permission_delegations (delegate_user_id)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS ortho_permission_audit_logs (
  id TEXT PRIMARY KEY,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  subject_type TEXT NOT NULL DEFAULT '',
  subject_key TEXT NOT NULL DEFAULT '',
  permission_key TEXT NOT NULL DEFAULT '',
  scope_type TEXT NOT NULL DEFAULT 'global',
  scope_value TEXT,
  reason TEXT NOT NULL DEFAULT '',
  details TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_ortho_perm_audit_ts
  ON ortho_permission_audit_logs (timestamp DESC);
`;

export const ORTHO_ADJUSTMENT_PHOTOS_SQL = `-- 0096_ortho_adjustment_photos.sql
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
`;

export const ORTHO_ADVANCED_WORKSPACE_AI_SQL = `-- 0097_ortho_advanced_workspace_ai.sql
-- Provisional migration number (0090 reserved for DOT/Codex coordination)
-- Unified 10-Tab OrthoCore Clinical Workspace with Optimistic Concurrency Control, Dual-Clinician Ceph Approval, and Governed AI Usage Logs

CREATE TABLE IF NOT EXISTS ortho_case_workspaces (
  case_id INTEGER PRIMARY KEY REFERENCES ortho_cases(id) ON DELETE CASCADE,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  workspace_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ceph_calibrated BOOLEAN NOT NULL DEFAULT FALSE,
  ceph_landmark_count INTEGER NOT NULL DEFAULT 0,
  ceph_clinician_approved BOOLEAN NOT NULL DEFAULT FALSE,
  ceph_approved_by TEXT,
  ceph_approved_at TIMESTAMPTZ,
  ceph_second_approved_by TEXT,
  ceph_second_approved_at TIMESTAMPTZ,
  diagnosis_approved BOOLEAN NOT NULL DEFAULT FALSE,
  plan_approved BOOLEAN NOT NULL DEFAULT FALSE,
  educational_photo_consent BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE ortho_case_workspaces
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS ceph_second_approved_by TEXT,
  ADD COLUMN IF NOT EXISTS ceph_second_approved_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_ortho_case_workspaces_patient
  ON ortho_case_workspaces (patient_id);

CREATE TABLE IF NOT EXISTS ortho_ai_usage_logs (
  id TEXT PRIMARY KEY,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_username TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('local_deterministic', 'external_educational')),
  action TEXT NOT NULL,
  provider_id TEXT NOT NULL DEFAULT 'local',
  model_name TEXT NOT NULL DEFAULT 'local-rules-v1',
  patient_id INTEGER,
  case_id INTEGER,
  phi_blocked BOOLEAN NOT NULL DEFAULT FALSE,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  billed_cost_usd NUMERIC(10, 6),
  estimated_cost_usd NUMERIC(10, 6) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok',
  summary TEXT NOT NULL DEFAULT ''
);

ALTER TABLE ortho_ai_usage_logs
  ADD COLUMN IF NOT EXISTS provider_id TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN IF NOT EXISTS prompt_tokens INTEGER,
  ADD COLUMN IF NOT EXISTS completion_tokens INTEGER,
  ADD COLUMN IF NOT EXISTS billed_cost_usd NUMERIC(10, 6);

CREATE INDEX IF NOT EXISTS idx_ortho_ai_usage_ts
  ON ortho_ai_usage_logs (timestamp DESC);

CREATE INDEX IF NOT EXISTS idx_ortho_ai_usage_actor_ts
  ON ortho_ai_usage_logs (actor_username, timestamp DESC);
`;
