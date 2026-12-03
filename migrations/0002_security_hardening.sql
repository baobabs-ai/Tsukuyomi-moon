-- Security & cost-control hardening (audit follow-up).
--
-- 1) sync_pending_blobs tracks every R2 object that is not (or no longer) referenced by a
--    committed sync entry: staged uploads awaiting commit, inline blobs written during a commit,
--    and superseded blobs waiting for deletion. Their bytes count against the user's quota so
--    the quota caps real R2 usage, and expired rows are swept (R2 object deleted) on upload,
--    on commit, and by the scheduled maintenance job. No FK to users on purpose: the row must
--    outlive the account until the R2 object is actually gone.
CREATE TABLE IF NOT EXISTS sync_pending_blobs (
  r2_key TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_pending_blobs_user_id ON sync_pending_blobs(user_id);
CREATE INDEX IF NOT EXISTS idx_sync_pending_blobs_expires_at ON sync_pending_blobs(expires_at);
CREATE INDEX IF NOT EXISTS idx_sync_entries_r2_key ON sync_entries(r2_key);

-- 2) Google OAuth state is bound to the browser that started the flow via an HttpOnly cookie;
--    only the SHA-256 of that cookie value is stored.
ALTER TABLE oauth_states ADD COLUMN browser_binding_hash TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_window_start ON auth_rate_limits(window_start);
