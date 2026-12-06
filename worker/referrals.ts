import { ensureUserReferralCode } from './turnstile';
import type {
  D1Database,
  ReferralItemDto,
  ReferralStatus,
  ReferralSummaryDto,
  WorkerEnv,
} from './types';

const REFERRER_REWARD_MICRO = 1_500_000; // 1,500 credits
const REFEREE_REWARD_MICRO = 750_000; // 750 credits
const MIN_QUALIFYING_TOPUP_CENTS = 1500;
const REFERRAL_VESTING_DAYS = 14;
const REFERRAL_VESTING_MS = REFERRAL_VESTING_DAYS * 24 * 60 * 60 * 1000;
const MAX_MONTHLY_REFERRALS = 20;
const MONTHLY_REFERRAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

interface PendingReferralRow {
  id: string;
  referrer_user_id: string;
  referee_user_id: string;
  qualifying_payment_intent_id: string | null;
  reward_micro: number;
}

interface ReferralListRow {
  id: string;
  referee_email: string;
  status: string;
  reward_micro: number;
  vests_at: number | null;
  granted_at: number | null;
  created_at: number;
}

function maskEmail(email: string): string {
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0) return '***';
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  return `${local[0]}***@${domain}`;
}

async function hasCardFingerprintOverlap(
  db: D1Database,
  referrerUserId: string,
  refereeUserId: string,
  cardFingerprint: string,
): Promise<boolean> {
  const referrerMatch = await db
    .prepare('SELECT id FROM payments WHERE user_id = ? AND card_fingerprint = ? LIMIT 1')
    .bind(referrerUserId, cardFingerprint)
    .first<{ id: string }>();
  if (referrerMatch) return true;

  const otherRefereeMatch = await db
    .prepare(
      `SELECT r.id
       FROM referrals r
       INNER JOIN payments p ON p.user_id = r.referee_user_id
       WHERE p.card_fingerprint = ?
         AND r.referee_user_id != ?
         AND r.status IN ('pending_vesting', 'granted')
       LIMIT 1`,
    )
    .bind(cardFingerprint, refereeUserId)
    .first<{ id: string }>();
  return otherRefereeMatch !== null;
}

/**
 * Transitions a referee's `'signed_up'` referral to `'pending_vesting'` on their first qualifying
 * paid Reader/Pro invoice or a single top-up of at least $15, enforcing anti-farming checks (non-frozen referrer, card fingerprint
 * deduplication, and monthly cap of 20 referrals).
 */
export async function qualifyReferralOnPayment(
  env: WorkerEnv,
  params: {
    userId: string;
    paymentId: string;
    purchase: 'reader' | 'pro' | 'topup';
    amountCents: number;
    cardFingerprint?: string | null;
    now?: number;
  },
): Promise<
  | 'below_minimum'
  | 'not_applicable'
  | 'referrer_frozen'
  | 'matching_card_fingerprint'
  | 'monthly_cap_reached'
  | 'pending_vesting'
> {
  if (params.amountCents <= 0 ||
      (params.purchase === 'topup' && params.amountCents < MIN_QUALIFYING_TOPUP_CENTS)) {
    return 'below_minimum';
  }

  const referral = await env.DB.prepare(
    'SELECT id, referrer_user_id, status FROM referrals WHERE referee_user_id = ?',
  )
    .bind(params.userId)
    .first<{ id: string; referrer_user_id: string; status: string }>();
  if (!referral || referral.status !== 'signed_up') return 'not_applicable';

  const now = params.now ?? Date.now();
  if (env.CREDIT_LEDGER) {
    const referrerBal = await env.CREDIT_LEDGER.getByName(referral.referrer_user_id).getBalance(now);
    if (referrerBal.frozen) return 'referrer_frozen';
  }

  const fingerprint = params.cardFingerprint?.trim() || null;
  if (
    fingerprint &&
    (await hasCardFingerprintOverlap(env.DB, referral.referrer_user_id, params.userId, fingerprint))
  ) {
    await env.DB.prepare(
      `UPDATE referrals SET status = 'rejected', updated_at = ? WHERE id = ? AND status = 'signed_up'`,
    )
      .bind(now, referral.id)
      .run();
    return 'matching_card_fingerprint';
  }

  const monthlyRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt
     FROM referrals
     WHERE referrer_user_id = ?
       AND status IN ('pending_vesting', 'granted')
       AND updated_at >= ?`,
  )
    .bind(referral.referrer_user_id, now - MONTHLY_REFERRAL_WINDOW_MS)
    .first<{ cnt: number }>();
  if (Number(monthlyRow?.cnt ?? 0) >= MAX_MONTHLY_REFERRALS) return 'monthly_cap_reached';

  const res = await env.DB.prepare(
    `UPDATE referrals
     SET status = 'pending_vesting',
         qualifying_payment_intent_id = ?,
         reward_micro = ?,
         vests_at = ?,
         updated_at = ?
     WHERE id = ? AND status = 'signed_up'`,
  )
    .bind(params.paymentId, REFERRER_REWARD_MICRO, now + REFERRAL_VESTING_MS, now, referral.id)
    .run();
  return (res.meta?.changes ?? 0) > 0 ? 'pending_vesting' : 'not_applicable';
}

/** Cancels any unvested referral linked to a refunded or disputed payment. */
export async function cancelPendingReferralForPayment(
  db: D1Database,
  paymentId: string,
  now = Date.now(),
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE referrals
       SET status = 'cancelled', updated_at = ?
       WHERE qualifying_payment_intent_id = ? AND status = 'pending_vesting'`,
    )
    .bind(now, paymentId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

async function isPaymentStillClean(db: D1Database, paymentId: string | null): Promise<boolean> {
  if (!paymentId) return false;
  const row = await db
    .prepare(
      `SELECT status, amount_refunded_cents
       FROM payments
       WHERE id = ? OR stripe_payment_intent_id = ?
       LIMIT 1`,
    )
    .bind(paymentId, paymentId)
    .first<{ status: string; amount_refunded_cents: number }>();
  return row !== null && row.status === 'paid' && Number(row.amount_refunded_cents) === 0;
}

/**
 * Settles all referrals whose 14-day vesting window has elapsed and whose qualifying payment
 * remains paid & unrefunded. Credits both referrer and referee idempotently into `topup_balance`.
 */
export async function settleVestedReferrals(env: WorkerEnv, now = Date.now()): Promise<number> {
  if (!env.CREDIT_LEDGER) return 0;
  const due = await env.DB.prepare(
    `SELECT id, referrer_user_id, referee_user_id, qualifying_payment_intent_id, reward_micro
     FROM referrals
     WHERE status = 'pending_vesting'
       AND vests_at IS NOT NULL
       AND vests_at <= ?
     ORDER BY vests_at ASC
     LIMIT 100`,
  )
    .bind(now)
    .all<PendingReferralRow>();

  let vested = 0;
  for (const ref of due.results) {
    const clean = await isPaymentStillClean(env.DB, ref.qualifying_payment_intent_id);
    if (!clean) {
      await env.DB.prepare(
        `UPDATE referrals SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'pending_vesting'`,
      )
        .bind(now, ref.id)
        .run();
      continue;
    }

    const referrerLedger = env.CREDIT_LEDGER.getByName(ref.referrer_user_id);
    const referrerBal = await referrerLedger.getBalance(now);
    if (referrerBal.frozen) continue;

    const referrerReward = Number(ref.reward_micro) > 0 ? Number(ref.reward_micro) : REFERRER_REWARD_MICRO;
    await referrerLedger.grantCredits({
      txId: `ref_referrer:${ref.id}`,
      kind: 'referral',
      topupDeltaMicro: referrerReward,
      metadata: { role: 'referrer', referralId: ref.id },
      now,
    });
    await env.CREDIT_LEDGER.getByName(ref.referee_user_id).grantCredits({
      txId: `ref_referee:${ref.id}`,
      kind: 'referral',
      topupDeltaMicro: REFEREE_REWARD_MICRO,
      metadata: { role: 'referee', referralId: ref.id },
      now,
    });

    const updated = await env.DB.prepare(
      `UPDATE referrals
       SET status = 'granted', granted_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending_vesting'`,
    )
      .bind(now, now, ref.id)
      .run();
    if ((updated.meta?.changes ?? 0) > 0) vested++;
  }

  return vested;
}

function normalizeReferralStatus(raw: string): ReferralStatus {
  if (
    raw === 'signed_up' ||
    raw === 'pending_vesting' ||
    raw === 'granted' ||
    raw === 'cancelled' ||
    raw === 'rejected'
  ) {
    return raw;
  }
  return 'signed_up';
}

export async function getReferralSummary(
  db: D1Database,
  userId: string,
  origin: string,
): Promise<ReferralSummaryDto> {
  const code = (await ensureUserReferralCode(db, userId)) ?? '';
  const rows = await db
    .prepare(
      `SELECT r.id, u.email AS referee_email, r.status, r.reward_micro, r.vests_at, r.granted_at, r.created_at
       FROM referrals r
       INNER JOIN users u ON u.id = r.referee_user_id
       WHERE r.referrer_user_id = ?
       ORDER BY r.created_at DESC
       LIMIT 50`,
    )
    .bind(userId)
    .all<ReferralListRow>();

  let signedUp = 0;
  let pendingVesting = 0;
  let granted = 0;
  let totalEarnedMicro = 0;

  const referrals: ReferralItemDto[] = rows.results.map((row) => {
    const status = normalizeReferralStatus(row.status);
    const reward = Number(row.reward_micro ?? 0);
    if (status === 'signed_up') signedUp++;
    else if (status === 'pending_vesting') pendingVesting++;
    else if (status === 'granted') {
      granted++;
      totalEarnedMicro += reward;
    }
    return {
      id: row.id,
      maskedEmail: maskEmail(row.referee_email),
      status,
      referrerRewardMicro: reward,
      refereeRewardMicro: status === 'pending_vesting' || status === 'granted' ? REFEREE_REWARD_MICRO : 0,
      vestsAt: row.vests_at === null ? null : Number(row.vests_at),
      grantedAt: row.granted_at === null ? null : Number(row.granted_at),
      createdAt: Number(row.created_at),
    };
  });

  const cleanOrigin = origin.replace(/\/+$/, '');
  return {
    code,
    shareUrl: code ? `${cleanOrigin}/?ref=${code}` : cleanOrigin,
    referrerRewardMicro: REFERRER_REWARD_MICRO,
    refereeRewardMicro: REFEREE_REWARD_MICRO,
    vestingDays: REFERRAL_VESTING_DAYS,
    minQualifyingPaymentCents: MIN_QUALIFYING_TOPUP_CENTS,
    counts: { signedUp, pendingVesting, granted },
    totalEarnedMicro,
    referrals,
  };
}
