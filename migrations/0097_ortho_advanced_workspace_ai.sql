-- 0097_ortho_advanced_workspace_ai.sql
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
