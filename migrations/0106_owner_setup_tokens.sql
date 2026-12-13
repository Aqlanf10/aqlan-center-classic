-- 0106_owner_setup_tokens.sql
-- Short-lived, single-use, account- and environment-bound owner setup tokens (hashes only).
-- Never stores raw setup tokens; enforces positive operator provenance and atomic consumption.

CREATE TABLE IF NOT EXISTS staff_owner_setup_tokens (
  id BIGSERIAL PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  target_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_username TEXT NOT NULL CHECK (char_length(trim(target_username)) >= 1 AND char_length(target_username) <= 200),
  environment_fingerprint TEXT NOT NULL CHECK (environment_fingerprint ~ '^[0-9a-f]{64}$'),
  environment_label TEXT NOT NULL CHECK (char_length(trim(environment_label)) >= 1 AND char_length(environment_label) <= 200),
  issued_by TEXT NOT NULL CHECK (issued_by ~ '^(?:operator|owner-proof|verified):[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$'),
  binding_version TEXT NOT NULL DEFAULT 'owner-v1' CHECK (binding_version ~ '^[A-Za-z0-9._:-]{1,128}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  consumed_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  revoked_at TIMESTAMPTZ,
  CHECK (expires_at > created_at),
  CHECK (consumed_at IS NULL OR consumed_by_user_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_staff_owner_setup_tokens_target_active
  ON staff_owner_setup_tokens (target_user_id, expires_at DESC)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;
