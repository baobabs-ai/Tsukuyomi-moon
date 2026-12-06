ALTER TABLE payments ADD COLUMN currency TEXT NOT NULL DEFAULT 'usd';
ALTER TABLE payments ADD COLUMN processing_fee_cents INTEGER;
ALTER TABLE payments ADD COLUMN dispute_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN fee_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN fee_checked_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_payments_pending_fee ON payments(fee_checked_at, id)
  WHERE processing_fee_cents IS NULL AND amount_cents > 0 AND currency = 'usd';

CREATE TABLE admin_money_costs (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  stripe_other_cents INTEGER NOT NULL DEFAULT 0,
  funding_cents INTEGER NOT NULL DEFAULT 0,
  operating_cents INTEGER NOT NULL DEFAULT 0,
  tax_cents INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0
);
INSERT INTO admin_money_costs (id) VALUES (1);

-- A formerly qualifying small top-up must leave the friend eligible for a later purchase.
UPDATE referrals SET status = 'signed_up', qualifying_payment_intent_id = NULL,
  reward_micro = 0, vests_at = NULL
WHERE status = 'pending_vesting' AND qualifying_payment_intent_id IN (
  SELECT id FROM payments WHERE kind = 'topup' AND amount_cents < 1500
);
