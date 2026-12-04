-- Wave 1 storage tiers, inactivity tracking, account disablement, and Owner Admin Portal audit logs.
-- All added columns allow NULL or carry safe defaults so zero-downtime Cloudflare deploys work cleanly.

ALTER TABLE users ADD COLUMN quota_bytes INTEGER;
ALTER TABLE users ADD COLUMN last_active_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN disabled_at INTEGER;

ALTER TABLE sync_manifests ADD COLUMN last_synced_at INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_users_plan_active ON users(plan, last_active_at);
CREATE INDEX IF NOT EXISTS idx_sync_manifests_last_synced ON sync_manifests(last_synced_at);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id TEXT PRIMARY KEY,
  admin_user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_user_id TEXT,
  details_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created ON admin_audit_logs(created_at);

-- Backfill existing rows cleanly
UPDATE users SET last_active_at = updated_at WHERE last_active_at = 0;
UPDATE sync_manifests
SET last_synced_at = COALESCE(CAST(strftime('%s', updated_at) AS INTEGER) * 1000, 0)
WHERE last_synced_at = 0 AND updated_at IS NOT NULL AND updated_at != '';
