-- 0095_ortho_privacy_permissions.sql
-- Provisional migration number (0090 reserved for DOT/Codex coordination)
-- Granular Orthodontic Privacy & Permissions Engine: True Owner vs Admin separation, 9 scope levels, delegation bounds & audit log

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE users
   SET is_owner = TRUE
 WHERE id = (SELECT MIN(id) FROM users WHERE role = 'admin')
   AND NOT EXISTS (SELECT 1 FROM users WHERE is_owner = TRUE);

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
