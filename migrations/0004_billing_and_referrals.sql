-- Wave 2 PR 2.1 + PR 2.2 schema: email verification, starter trial anti-abuse claims,
-- referral attribution, Stripe customers/subscriptions/payments, and webhook idempotency.
-- All added columns allow NULL or carry safe defaults for zero-downtime Cloudflare deploys.

ALTER TABLE users ADD COLUMN email_verified_at INTEGER;
ALTER TABLE users ADD COLUMN trial_claimed_at INTEGER;
ALTER TABLE users ADD COLUMN referral_code TEXT;
ALTER TABLE users ADD COLUMN referred_by_user_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_referral_code ON users(referral_code);

ALTER TABLE oauth_states ADD COLUMN referral_code TEXT;

-- Anti-abuse claim tracking for the free 5-chapter starter trial:
-- `claim_key` namespaces: `email:<sha256(canonical)>`, `google:<sha256(sub)>`, `ip:<sha256(ip)>`.
CREATE TABLE IF NOT EXISTS starter_trial_claims (
  claim_key TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  claim_count INTEGER NOT NULL DEFAULT 1,
  first_claimed_at INTEGER NOT NULL,
  last_claimed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_starter_trial_claims_last ON starter_trial_claims(last_claimed_at);

CREATE TABLE IF NOT EXISTS stripe_customers (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  stripe_customer_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
  stripe_subscription_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stripe_customer_id TEXT NOT NULL,
  plan TEXT NOT NULL,
  credited_plan TEXT,
  price_id TEXT NOT NULL,
  status TEXT NOT NULL,
  current_period_start INTEGER NOT NULL,
  current_period_end INTEGER NOT NULL,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stripe_session_id TEXT UNIQUE,
  stripe_payment_intent_id TEXT UNIQUE,
  stripe_charge_id TEXT,
  stripe_invoice_id TEXT,
  card_fingerprint TEXT,
  kind TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  amount_refunded_cents INTEGER NOT NULL DEFAULT 0,
  credits_micro INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payments_user_id ON payments(user_id);
CREATE INDEX IF NOT EXISTS idx_payments_charge_id ON payments(stripe_charge_id);
CREATE INDEX IF NOT EXISTS idx_payments_card_fingerprint ON payments(card_fingerprint);

CREATE TABLE IF NOT EXISTS referrals (
  id TEXT PRIMARY KEY,
  referrer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  referee_user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  referral_code TEXT NOT NULL,
  status TEXT NOT NULL,
  qualifying_payment_intent_id TEXT,
  reward_micro INTEGER NOT NULL DEFAULT 0,
  referee_signup_ip_hash TEXT,
  vests_at INTEGER,
  granted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_referrals_status_vests ON referrals(status, vests_at);

CREATE TABLE IF NOT EXISTS stripe_webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  processed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_stripe_webhook_events_received ON stripe_webhook_events(received_at);
