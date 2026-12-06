import { sha256Hex } from './crypto';
import { STARTER_TRIAL_GRANT_MICRO } from './credit-ledger';
import type { D1Database, WorkerEnv } from './types';

const DEFAULT_TURNSTILE_VERIFY_ENDPOINT =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const MAX_TURNSTILE_TOKEN_LENGTH = 2048;
const IP_TRIAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_TRIALS_PER_IP = 2;
const REFERRAL_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const REFERRAL_CODE_PATTERN = /^[A-Z0-9]{4,32}$/;

/**
 * Canonicalizes an email address for anti-abuse deduplication:
 * strips `+alias` tags and removes Gmail dots (`googlemail.com` -> `gmail.com`).
 */
function canonicalizeEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  const atIndex = normalized.lastIndexOf('@');
  if (atIndex <= 0) return normalized;
  let local = normalized.slice(0, atIndex);
  let domain = normalized.slice(atIndex + 1);
  const plusIndex = local.indexOf('+');
  if (plusIndex >= 0) local = local.slice(0, plusIndex);
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    domain = 'gmail.com';
    local = local.replace(/\./g, '');
  }
  return `${local}@${domain}`;
}

function generateReferralCode(length = 8): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < length; i++) {
    code += REFERRAL_CODE_ALPHABET[bytes[i]! % REFERRAL_CODE_ALPHABET.length]!;
  }
  return code;
}

export function normalizeReferralCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toUpperCase();
  return REFERRAL_CODE_PATTERN.test(trimmed) ? trimmed : null;
}

/** Ensures a user row carries a non-null unique `referral_code` and returns it. */
export async function ensureUserReferralCode(
  db: D1Database,
  userId: string,
): Promise<string | null> {
  const row = await db
    .prepare('SELECT referral_code FROM users WHERE id = ?')
    .bind(userId)
    .first<{ referral_code: string | null }>();
  if (!row) return null;
  if (row.referral_code) return row.referral_code;

  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = generateReferralCode();
    try {
      const res = await db
        .prepare('UPDATE users SET referral_code = ? WHERE id = ? AND referral_code IS NULL')
        .bind(candidate, userId)
        .run();
      if ((res.meta?.changes ?? 0) > 0) return candidate;
      const refreshed = await db
        .prepare('SELECT referral_code FROM users WHERE id = ?')
        .bind(userId)
        .first<{ referral_code: string | null }>();
      if (refreshed?.referral_code) return refreshed.referral_code;
    } catch {
      // Unique index collision; retry with a fresh random code.
    }
  }
  return null;
}

/**
 * Verifies a Cloudflare Turnstile response token against Siteverify.
 * Bypassed ONLY when `env.TURNSTILE_SECRET_KEY` is unset (local development / non-Turnstile tests).
 */
export async function verifyTurnstileToken(
  token: unknown,
  remoteIp: string,
  env: WorkerEnv,
): Promise<{ ok: true } | { ok: false; errorCodes: string[] }> {
  const secret = env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) return { ok: true };

  if (typeof token !== 'string') {
    return { ok: false, errorCodes: ['missing-input-response'] };
  }
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > MAX_TURNSTILE_TOKEN_LENGTH) {
    return { ok: false, errorCodes: ['invalid-input-response'] };
  }

  const endpoint = env.TURNSTILE_VERIFY_ENDPOINT?.trim() || DEFAULT_TURNSTILE_VERIFY_ENDPOINT;
  const form = new URLSearchParams({ secret, response: trimmed });
  if (remoteIp && remoteIp !== 'unknown') {
    form.set('remoteip', remoteIp);
  }

  let parsed: { success?: unknown; hostname?: unknown; 'error-codes'?: unknown };
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: false, errorCodes: [`http-${res.status}`] };
    parsed = (await res.json()) as {
      success?: unknown;
      hostname?: unknown;
      'error-codes'?: unknown;
    };
  } catch {
    return { ok: false, errorCodes: ['siteverify-network-error'] };
  }

  if (parsed.success !== true) {
    const codes = Array.isArray(parsed['error-codes'])
      ? parsed['error-codes'].filter((c): c is string => typeof c === 'string')
      : ['verification-failed'];
    return { ok: false, errorCodes: codes };
  }

  const expectedHostnames = (env.TURNSTILE_EXPECTED_HOSTNAMES ?? '')
    .split(/[,;\n]/)
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (expectedHostnames.length > 0) {
    const actualHost =
      typeof parsed.hostname === 'string' ? parsed.hostname.trim().toLowerCase() : '';
    if (!expectedHostnames.includes(actualHost)) {
      return { ok: false, errorCodes: ['hostname-mismatch'] };
    }
  }

  return { ok: true };
}

async function hasPriorClaim(db: D1Database, claimKey: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT claim_key FROM starter_trial_claims WHERE claim_key = ?')
    .bind(claimKey)
    .first<{ claim_key: string }>();
  return row !== null;
}

async function isIpTrialCapped(db: D1Database, ipKey: string, now: number): Promise<boolean> {
  const row = await db
    .prepare('SELECT claim_count, first_claimed_at FROM starter_trial_claims WHERE claim_key = ?')
    .bind(ipKey)
    .first<{ claim_count: number; first_claimed_at: number }>();
  return (
    row !== null &&
    now - Number(row.first_claimed_at) < IP_TRIAL_WINDOW_MS &&
    Number(row.claim_count) >= MAX_TRIALS_PER_IP
  );
}

async function insertUniqueClaim(
  db: D1Database,
  claimKey: string,
  userId: string,
  now: number,
): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO starter_trial_claims (claim_key, user_id, claim_count, first_claimed_at, last_claimed_at)
       VALUES (?, ?, 1, ?, ?)`,
    )
    .bind(claimKey, userId, now, now)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

async function claimIpTrialSlot(
  db: D1Database,
  ipKey: string,
  userId: string,
  now: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO starter_trial_claims (claim_key, user_id, claim_count, first_claimed_at, last_claimed_at)
       SELECT ?1, ?2, 1, ?3, ?3
       WHERE NOT EXISTS (
         SELECT 1 FROM starter_trial_claims
         WHERE claim_key = ?1
           AND ?3 - first_claimed_at < ?4
           AND claim_count >= ?5
       )
       ON CONFLICT(claim_key) DO UPDATE SET
         user_id = ?2,
         claim_count = CASE WHEN ?3 - starter_trial_claims.first_claimed_at >= ?4 THEN 1
                            ELSE starter_trial_claims.claim_count + 1 END,
         first_claimed_at = CASE WHEN ?3 - starter_trial_claims.first_claimed_at >= ?4 THEN ?3
                                 ELSE starter_trial_claims.first_claimed_at END,
         last_claimed_at = ?3
       RETURNING claim_count`,
    )
    .bind(ipKey, userId, now, IP_TRIAL_WINDOW_MS, MAX_TRIALS_PER_IP)
    .first<{ claim_count: number }>();
  return row !== null;
}

async function rollbackClaims(db: D1Database, keys: string[]): Promise<void> {
  for (const key of keys) {
    await db.prepare('DELETE FROM starter_trial_claims WHERE claim_key = ?').bind(key).run();
  }
}

/**
 * Grants the free starter trial (`100_000` microcredits = 100 Fast Mode credits)
 * when anti-abuse checks pass across canonical email, Google subject, and per-IP 30-day cap.
 */
export async function maybeGrantStarterTrial(
  env: WorkerEnv,
  params: { userId: string; email: string; googleSub?: string | null; ip: string; now?: number },
): Promise<boolean> {
  if (!env.CREDIT_LEDGER) return false;
  const now = params.now ?? Date.now();
  const emailKey = `email:${await sha256Hex(canonicalizeEmail(params.email))}`;
  const googleKey = params.googleSub ? `google:${await sha256Hex(params.googleSub)}` : null;
  const ipKey = params.ip && params.ip !== 'unknown' ? `ip:${await sha256Hex(params.ip)}` : null;

  if (await hasPriorClaim(env.DB, emailKey)) return false;
  if (googleKey && (await hasPriorClaim(env.DB, googleKey))) return false;
  if (ipKey && (await isIpTrialCapped(env.DB, ipKey, now))) return false;

  if (!(await insertUniqueClaim(env.DB, emailKey, params.userId, now))) return false;
  const claimedKeys = [emailKey];

  if (googleKey) {
    if (!(await insertUniqueClaim(env.DB, googleKey, params.userId, now))) {
      await rollbackClaims(env.DB, claimedKeys);
      return false;
    }
    claimedKeys.push(googleKey);
  }

  if (ipKey && !(await claimIpTrialSlot(env.DB, ipKey, params.userId, now))) {
    await rollbackClaims(env.DB, claimedKeys);
    return false;
  }

  const ledger = env.CREDIT_LEDGER.getByName(params.userId);
  await ledger.grantCredits({
    txId: `starter:${params.userId}`,
    kind: 'starter_grant',
    starterDeltaMicro: STARTER_TRIAL_GRANT_MICRO,
    metadata: { source: params.googleSub ? 'google_oauth' : 'password_register' },
    now,
  });

  await env.DB.prepare('UPDATE users SET trial_claimed_at = ? WHERE id = ?')
    .bind(now, params.userId)
    .run();
  return true;
}

/**
 * Records referral attribution on signup (`status = 'signed_up'`) after rejecting invalid codes
 * and self-referrals (matching user ID or canonical email). Reward payout happens only after a
 * qualifying paid transaction in PR 2.2.
 */
export async function maybeRecordReferral(
  env: WorkerEnv,
  params: {
    refereeUserId: string;
    refereeEmail: string;
    rawReferralCode: unknown;
    ip: string;
    now?: number;
  },
): Promise<boolean> {
  const code = normalizeReferralCode(params.rawReferralCode);
  if (!code) return false;

  const referrer = await env.DB.prepare(
    'SELECT id, email FROM users WHERE UPPER(referral_code) = ?',
  )
    .bind(code)
    .first<{ id: string; email: string }>();
  if (!referrer) return false;
  if (referrer.id === params.refereeUserId) return false;
  if (canonicalizeEmail(referrer.email) === canonicalizeEmail(params.refereeEmail)) return false;

  const now = params.now ?? Date.now();
  const ipHash = params.ip && params.ip !== 'unknown' ? await sha256Hex(params.ip) : null;
  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO referrals (
       id, referrer_user_id, referee_user_id, referral_code, status, reward_micro,
       referee_signup_ip_hash, created_at, updated_at
     ) VALUES (?, ?, ?, ?, 'signed_up', 0, ?, ?, ?)`,
  )
    .bind(crypto.randomUUID(), referrer.id, params.refereeUserId, code, ipHash, now, now)
    .run();
  if ((inserted.meta?.changes ?? 0) === 0) return false;

  await env.DB.prepare(
    'UPDATE users SET referred_by_user_id = ? WHERE id = ? AND referred_by_user_id IS NULL',
  )
    .bind(referrer.id, params.refereeUserId)
    .run();
  return true;
}
