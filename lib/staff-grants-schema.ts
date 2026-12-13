// Single canonical SQL text shared byte-for-byte between lib/db.ts ensureSchema()
// and migrations/0100_staff_capability_grants.sql so runtime and CLI migrations stay identical.

export const STAFF_CAPABILITY_GRANTS_SQL = `-- 0100_staff_capability_grants.sql
-- Per-user live staff capability overrides, verified owner binding, and permission audit trail.
-- Additive and backward-compatible: existing users without a profile row keep exact baseline access.

CREATE TABLE IF NOT EXISTS staff_owner_bindings (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  binding_version TEXT NOT NULL DEFAULT 'owner-v1',
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  verified_by TEXT
);

CREATE TABLE IF NOT EXISTS staff_access_profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  grants_json TEXT NOT NULL DEFAULT '{}',
  patient_scope TEXT CHECK (patient_scope IS NULL OR patient_scope IN ('none', 'own', 'all')),
  appointment_scope TEXT CHECK (appointment_scope IS NULL OR appointment_scope IN ('none', 'own', 'all')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by_username TEXT
);

CREATE TABLE IF NOT EXISTS staff_access_audit (
  id SERIAL PRIMARY KEY,
  target_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_username TEXT NOT NULL,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_username TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  version_before INTEGER NOT NULL,
  version_after INTEGER NOT NULL,
  added_grants_json TEXT NOT NULL DEFAULT '[]',
  removed_grants_json TEXT NOT NULL DEFAULT '[]',
  scope_changes_json TEXT NOT NULL DEFAULT '{}',
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_staff_access_audit_target
  ON staff_access_audit (target_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_staff_access_audit_created
  ON staff_access_audit (created_at DESC);
`;
