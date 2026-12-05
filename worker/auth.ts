import { hashPassword, randomToken, sha256Base64Url, sha256Hex, verifyPassword } from './crypto';
import {
  buildCookie,
  buildSessionCookie,
  clearSessionCookie,
  errorResponse,
  getClientIp,
  isSecureRequest,
  jsonResponse,
  parseJsonBody,
  readCookie,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
} from './http';
import {
  ensureUserReferralCode,
  maybeGrantStarterTrial,
  maybeRecordReferral,
  normalizeReferralCode,
  verifyTurnstileToken,
} from './turnstile';
import type { AuthProviders, D1Database, PublicUser, WorkerEnv } from './types';

const MAX_AUTH_BODY_BYTES = 16 * 1024;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
const MAX_DISPLAY_NAME_LENGTH = 64;
export const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;
const AUTH_RATE_LIMIT = 15;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const SESSION_SLIDE_INTERVAL_MS = 60 * 60 * 1000;
const OAUTH_BINDING_COOKIE = 'sf_oauth_binding';
const OAUTH_COOKIE_PATH = '/api/auth/google';
/**
 * Fixed PBKDF2 salt/hash used to burn the same CPU time when the email is unknown (or has no
 * password), so login latency does not reveal which addresses have accounts.
 */
const DUMMY_PASSWORD_SALT = 'AAAAAAAAAAAAAAAAAAAAAA==';
const DUMMY_PASSWORD_HASH = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const ACTIVITY_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

interface UserRow {
  id: string;
  email: string;
  email_normalized: string;
  display_name: string;
  password_hash: string | null;
  password_salt: string | null;
  google_sub: string | null;
  email_verified_at?: number | null;
  plan: string;
  created_at: number;
  disabled_at: number | null;
}

interface SessionUserRow extends UserRow {
  expires_at: number;
  last_seen_at: number;
}

interface RegisterBody {
  email?: unknown;
  password?: unknown;
  displayName?: unknown;
  turnstileToken?: unknown;
  referralCode?: unknown;
}

interface LoginBody {
  email?: unknown;
  password?: unknown;
}

interface OAuthStateRow {
  code_verifier: string;
  redirect_to: string;
  expires_at: number;
  browser_binding_hash: string;
  referral_code: string | null;
}

function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function parseAllowlist(raw: string | undefined, lowercase: boolean): string[] {
  if (!raw) return [];
  return raw
    .split(/[,;\n]/)
    .map((entry) => (lowercase ? entry.trim().toLowerCase() : entry.trim()))
    .filter(Boolean);
}

function isAdminEmail(email: string, rawAdminEmails: string | undefined): boolean {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  return parseAllowlist(rawAdminEmails, true).includes(normalized);
}

function isAdminUserId(userId: string, rawAdminUserIds: string | undefined): boolean {
  const normalized = userId.trim();
  if (!normalized) return false;
  return parseAllowlist(rawAdminUserIds, false).includes(normalized);
}

/**
 * Grants admin privileges only when the immutable user ID is explicitly listed in `ADMIN_USER_IDS`,
 * or when `ADMIN_EMAILS` matches an identity whose email ownership was actually verified (Google
 * OAuth `google_sub` or `email_verified_at`). Unverified password accounts can never escalate via
 * `ADMIN_EMAILS`.
 */
function isAdminUser(
  row: Pick<UserRow, 'id' | 'email' | 'google_sub' | 'email_verified_at'>,
  env: WorkerEnv,
): boolean {
  if (isAdminUserId(row.id, env.ADMIN_USER_IDS)) return true;
  const verified = Boolean(row.google_sub) || (row.email_verified_at ?? null) !== null;
  return verified && isAdminEmail(row.email, env.ADMIN_EMAILS);
}

/** Updates `users.last_active_at` at most once per hour to avoid D1 write amplification. */
export async function touchUserActivity(
  db: D1Database,
  userId: string,
  now = Date.now(),
): Promise<void> {
  await db
    .prepare('UPDATE users SET last_active_at = ?1 WHERE id = ?2 AND last_active_at <= ?3')
    .bind(now, userId, now - ACTIVITY_TOUCH_INTERVAL_MS)
    .run();
}

function toPublicUser(row: UserRow, env: WorkerEnv): PublicUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    plan: row.plan,
    createdAt: row.created_at,
    isAdmin: isAdminUser(row, env),
  };
}

function getAuthProviders(env: WorkerEnv): AuthProviders {
  return {
    google: Boolean(env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim()),
    turnstileSiteKey: env.TURNSTILE_SITE_KEY?.trim() || null,
  };
}

function normalizeEmail(raw: unknown): { email: string; normalized: string } | null {
  if (typeof raw !== 'string') return null;
  const email = raw.trim();
  if (email.length < 3 || email.length > 254 || !EMAIL_PATTERN.test(email)) return null;
  return { email, normalized: email.toLowerCase() };
}

function validatePassword(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length < MIN_PASSWORD_LENGTH || raw.length > MAX_PASSWORD_LENGTH) return null;
  return raw;
}

function sanitizeDisplayName(raw: unknown, email: string): string {
  const candidate = typeof raw === 'string' ? raw.trim() : '';
  const fallback = email.split('@')[0]?.trim() || 'Reader';
  return (candidate || fallback).slice(0, MAX_DISPLAY_NAME_LENGTH);
}

/**
 * Atomic fixed-window rate limiter: one UPSERT…RETURNING statement, so concurrent requests can
 * never read the same count and all slip through (the old SELECT-then-UPDATE race). SQLite
 * evaluates every SET expression against the pre-update row, so both CASEs see the old window.
 */
async function consumeRateLimit(
  db: D1Database,
  bucketKey: string,
  limit = AUTH_RATE_LIMIT,
  windowMs = AUTH_RATE_WINDOW_MS,
): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO auth_rate_limits (bucket_key, count, window_start) VALUES (?1, 1, ?2)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = CASE WHEN ?2 - auth_rate_limits.window_start >= ?3 THEN 1
                      ELSE auth_rate_limits.count + 1 END,
         window_start = CASE WHEN ?2 - auth_rate_limits.window_start >= ?3 THEN ?2
                             ELSE auth_rate_limits.window_start END
       RETURNING count`,
    )
    .bind(bucketKey, Date.now(), windowMs)
    .first<{ count: number }>();
  return row !== null && row.count <= limit;
}

async function createSession(
  db: D1Database,
  userId: string,
  userAgent: string | null,
): Promise<string> {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_SECONDS * 1000;
  await db
    .prepare(
      'INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .bind(tokenHash, userId, expiresAt, now, now, userAgent?.slice(0, 256) ?? null)
    .run();
  return token;
}

export async function authenticateRequest(
  request: Request,
  env: WorkerEnv,
): Promise<PublicUser | null> {
  const token = readCookie(request, SESSION_COOKIE_NAME);
  if (!token) return null;

  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.email_normalized, u.display_name, u.password_hash, u.password_salt,
            u.google_sub, u.email_verified_at, u.plan, u.created_at, u.disabled_at, s.expires_at, s.last_seen_at
     FROM sessions s
     INNER JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
  )
    .bind(tokenHash)
    .first<SessionUserRow>();

  if (!row) return null;
  if (row.disabled_at !== null) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }
  if (row.expires_at <= now) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }

  if (now - row.last_seen_at >= SESSION_SLIDE_INTERVAL_MS) {
    const newExpires = now + SESSION_TTL_SECONDS * 1000;
    await env.DB.prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?')
      .bind(now, newExpires, tokenHash)
      .run();
    await touchUserActivity(env.DB, row.id, now);
  }

  return toPublicUser(row, env);
}

async function handleMe(request: Request, env: WorkerEnv): Promise<Response> {
  const user = await authenticateRequest(request, env);
  return jsonResponse({
    authenticated: user !== null,
    user,
    providers: getAuthProviders(env),
  });
}

async function handleRegister(request: Request, env: WorkerEnv): Promise<Response> {
  const ip = getClientIp(request);
  const allowed = await consumeRateLimit(env.DB, `register:${ip}`);
  if (!allowed) {
    return errorResponse(429, 'RATE_LIMITED', 'Too many attempts. Please try again later.');
  }

  const parsed = await parseJsonBody<RegisterBody>(request, MAX_AUTH_BODY_BYTES);
  if (!parsed.ok) return parsed.response;

  const turnstile = await verifyTurnstileToken(parsed.data.turnstileToken, ip, env);
  if (!turnstile.ok) {
    return errorResponse(403, 'TURNSTILE_FAILED', 'Bot verification failed. Please try again.');
  }

  const emailInfo = normalizeEmail(parsed.data.email);
  if (!emailInfo) {
    return errorResponse(400, 'INVALID_EMAIL', 'Please enter a valid email address.');
  }

  const password = validatePassword(parsed.data.password);
  if (!password) {
    return errorResponse(
      400,
      'INVALID_PASSWORD',
      `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
    );
  }

  if (isAdminEmail(emailInfo.email, env.ADMIN_EMAILS)) {
    return errorResponse(
      403,
      'ADMIN_EMAIL_RESERVED',
      'This email is reserved for verified sign-in and cannot be registered with a password.',
    );
  }

  const existing = await env.DB.prepare('SELECT id FROM users WHERE email_normalized = ?')
    .bind(emailInfo.normalized)
    .first<{ id: string }>();
  if (existing) {
    return errorResponse(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
  }

  const { hash, salt } = await hashPassword(password);
  const now = Date.now();
  const userId = crypto.randomUUID();
  const displayName = sanitizeDisplayName(parsed.data.displayName, emailInfo.email);

  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO users (id, email, email_normalized, display_name, password_hash, password_salt, plan, created_at, updated_at, last_active_at)
     VALUES (?, ?, ?, ?, ?, ?, 'free', ?, ?, ?)`,
  )
    .bind(userId, emailInfo.email, emailInfo.normalized, displayName, hash, salt, now, now, now)
    .run();
  if ((inserted.meta?.changes ?? 0) === 0) {
    return errorResponse(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
  }

  await ensureUserReferralCode(env.DB, userId);
  await maybeRecordReferral(env, {
    refereeUserId: userId,
    refereeEmail: emailInfo.email,
    rawReferralCode: parsed.data.referralCode,
    ip,
    now,
  });
  const trialGranted = await maybeGrantStarterTrial(env, {
    userId,
    email: emailInfo.email,
    ip,
    now,
  });

  const token = await createSession(env.DB, userId, request.headers.get('user-agent'));
  const user: PublicUser = {
    id: userId,
    email: emailInfo.email,
    displayName,
    plan: 'free',
    createdAt: now,
    isAdmin: isAdminUser({ id: userId, email: emailInfo.email, google_sub: null }, env),
  };

  return jsonResponse(
    { user, providers: getAuthProviders(env), trialGranted },
    201,
    { 'Set-Cookie': buildSessionCookie(token, isSecureRequest(request), SESSION_TTL_SECONDS) },
  );
}

async function handleLogin(request: Request, env: WorkerEnv): Promise<Response> {
  const ip = getClientIp(request);
  if (!(await consumeRateLimit(env.DB, `login-ip:${ip}`))) {
    return errorResponse(429, 'RATE_LIMITED', 'Too many sign-in attempts. Try again later.');
  }

  const parsed = await parseJsonBody<LoginBody>(request, MAX_AUTH_BODY_BYTES);
  if (!parsed.ok) return parsed.response;

  const emailInfo = normalizeEmail(parsed.data.email);
  const rawPassword = typeof parsed.data.password === 'string' ? parsed.data.password : '';
  // Bound PBKDF2 input like registration does; an over-long password can never be valid.
  const password = rawPassword.length <= MAX_PASSWORD_LENGTH ? rawPassword : '';
  if (!emailInfo || !password) {
    return errorResponse(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  }

  if (!(await consumeRateLimit(env.DB, `login-email:${emailInfo.normalized}`))) {
    return errorResponse(429, 'RATE_LIMITED', 'Too many sign-in attempts. Try again later.');
  }

  const row = await env.DB.prepare(
    `SELECT id, email, email_normalized, display_name, password_hash, password_salt, google_sub, email_verified_at, plan, created_at, disabled_at
     FROM users WHERE email_normalized = ?`,
  )
    .bind(emailInfo.normalized)
    .first<UserRow>();

  const hasPassword = Boolean(row?.password_hash && row.password_salt);
  const valid = await verifyPassword(
    password,
    hasPassword ? row!.password_hash! : DUMMY_PASSWORD_HASH,
    hasPassword ? row!.password_salt! : DUMMY_PASSWORD_SALT,
  );
  if (!row || !hasPassword || !valid) {
    return errorResponse(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  }
  if (row.disabled_at !== null) {
    return errorResponse(403, 'ACCOUNT_DISABLED', 'This account has been disabled.');
  }

  await touchUserActivity(env.DB, row.id);
  const token = await createSession(env.DB, row.id, request.headers.get('user-agent'));
  return jsonResponse(
    { user: toPublicUser(row, env), providers: getAuthProviders(env) },
    200,
    { 'Set-Cookie': buildSessionCookie(token, isSecureRequest(request), SESSION_TTL_SECONDS) },
  );
}

async function handleLogout(request: Request, env: WorkerEnv): Promise<Response> {
  const token = readCookie(request, SESSION_COOKIE_NAME);
  if (token) {
    const tokenHash = await sha256Hex(token);
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
  }
  return jsonResponse(
    { ok: true },
    200,
    { 'Set-Cookie': clearSessionCookie(isSecureRequest(request)) },
  );
}

async function handleGoogleStart(request: Request, url: URL, env: WorkerEnv): Promise<Response> {
  if (!getAuthProviders(env).google) {
    return errorResponse(404, 'OAUTH_DISABLED', 'Google sign-in is not configured.');
  }

  const state = randomToken(24);
  const codeVerifier = randomToken(32);
  const browserBinding = randomToken(32);
  const stateHash = await sha256Hex(state);
  const bindingHash = await sha256Hex(browserBinding);
  const codeChallenge = await sha256Base64Url(codeVerifier);
  const expiresAt = Date.now() + OAUTH_STATE_TTL_MS;
  const referralCode = normalizeReferralCode(url.searchParams.get('ref'));

  await env.DB.prepare(
    `INSERT INTO oauth_states (state_hash, code_verifier, redirect_to, expires_at, browser_binding_hash, referral_code)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(stateHash, codeVerifier, '/', expiresAt, bindingHash, referralCode)
    .run();

  const redirectUri = `${url.origin}/api/auth/google/callback`;
  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', env.GOOGLE_CLIENT_ID!.trim());
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', 'openid email profile');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('prompt', 'select_account');

  return new Response(null, {
    status: 302,
    headers: {
      Location: authUrl.toString(),
      'Set-Cookie': buildCookie(OAUTH_BINDING_COOKIE, browserBinding, {
        secure: isSecureRequest(request),
        maxAgeSeconds: OAUTH_STATE_TTL_MS / 1000,
        path: OAUTH_COOKIE_PATH,
      }),
      'Cache-Control': 'no-store',
    },
  });
}

async function exchangeGoogleCode(
  code: string,
  codeVerifier: string,
  redirectUri: string,
  env: WorkerEnv,
): Promise<{ sub: string; email: string; name?: string } | null> {
  const tokenEndpoint = env.GOOGLE_TOKEN_ENDPOINT ?? 'https://oauth2.googleapis.com/token';
  const tokenResponse = await fetch(tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID!.trim(),
      client_secret: env.GOOGLE_CLIENT_SECRET!.trim(),
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    }),
  });
  if (!tokenResponse.ok) return null;

  const tokenData = (await tokenResponse.json()) as { access_token?: string };
  if (!tokenData.access_token) return null;

  const userInfoEndpoint =
    env.GOOGLE_USERINFO_ENDPOINT ?? 'https://openidconnect.googleapis.com/v1/userinfo';
  const profileResponse = await fetch(userInfoEndpoint, {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });
  if (!profileResponse.ok) return null;

  const profile = (await profileResponse.json()) as {
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
  };
  if (!profile.sub || !profile.email || profile.email_verified !== true) return null;

  return {
    sub: profile.sub,
    email: profile.email,
    ...(profile.name ? { name: profile.name } : {}),
  };
}

/**
 * Resolves the account for a verified Google identity. Accounts are matched by `google_sub`
 * only. Local email/password registration never proves mailbox ownership, so a Google login
 * whose email matches an existing account is **not** auto-linked (that would let whoever
 * pre-registered the address — or whoever owns the Google account — take over the library).
 */
async function resolveGoogleUser(
  db: D1Database,
  profile: { sub: string; email: string; name?: string },
): Promise<
  { userId: string; created: boolean } | { error: 'account_exists' | 'account_disabled' }
> {
  const normalized = profile.email.trim().toLowerCase();
  const bySub = await db
    .prepare('SELECT id, disabled_at FROM users WHERE google_sub = ?')
    .bind(profile.sub)
    .first<{ id: string; disabled_at: number | null }>();
  if (bySub) {
    if (bySub.disabled_at !== null) return { error: 'account_disabled' };
    await touchUserActivity(db, bySub.id);
    return { userId: bySub.id, created: false };
  }

  const now = Date.now();
  const userId = crypto.randomUUID();
  const displayName = sanitizeDisplayName(profile.name, profile.email);
  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO users (
         id, email, email_normalized, display_name, google_sub, email_verified_at,
         plan, created_at, updated_at, last_active_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'free', ?, ?, ?)`,
    )
    .bind(userId, profile.email.trim(), normalized, displayName, profile.sub, now, now, now, now)
    .run();
  return (inserted.meta?.changes ?? 0) > 0
    ? { userId, created: true }
    : { error: 'account_exists' };
}

function oauthErrorRedirect(request: Request, url: URL, code: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${url.origin}/?authError=${code}`,
      'Set-Cookie': clearOAuthBindingCookie(request),
      'Cache-Control': 'no-store',
    },
  });
}

function clearOAuthBindingCookie(request: Request): string {
  return buildCookie(OAUTH_BINDING_COOKIE, '', {
    secure: isSecureRequest(request),
    maxAgeSeconds: 0,
    path: OAUTH_COOKIE_PATH,
  });
}

/** Consumes the one-time state and checks it was issued to this browser (login-CSRF defence). */
async function consumeBoundOAuthState(
  request: Request,
  env: WorkerEnv,
  state: string,
): Promise<OAuthStateRow | null> {
  const stateHash = await sha256Hex(state);
  const stored = await env.DB.prepare(
    `SELECT code_verifier, redirect_to, expires_at, browser_binding_hash, referral_code
     FROM oauth_states WHERE state_hash = ?`,
  )
    .bind(stateHash)
    .first<OAuthStateRow>();
  await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash = ?').bind(stateHash).run();
  if (!stored || stored.expires_at <= Date.now() || !stored.browser_binding_hash) return null;

  const binding = readCookie(request, OAUTH_BINDING_COOKIE);
  if (!binding) return null;
  const bindingHash = await sha256Hex(binding);
  return timingSafeEqualString(bindingHash, stored.browser_binding_hash) ? stored : null;
}

async function handleGoogleCallback(request: Request, url: URL, env: WorkerEnv): Promise<Response> {
  if (!getAuthProviders(env).google) {
    return errorResponse(404, 'OAUTH_DISABLED', 'Google sign-in is not configured.');
  }

  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state) {
    return oauthErrorRedirect(request, url, 'oauth_cancelled');
  }

  const stored = await consumeBoundOAuthState(request, env, state);
  if (!stored) {
    return oauthErrorRedirect(request, url, 'oauth_expired');
  }

  const profile = await exchangeGoogleCode(
    code,
    stored.code_verifier,
    `${url.origin}/api/auth/google/callback`,
    env,
  );
  if (!profile) {
    return oauthErrorRedirect(request, url, 'oauth_failed');
  }

  const resolved = await resolveGoogleUser(env.DB, profile);
  if ('error' in resolved) {
    return oauthErrorRedirect(request, url, `oauth_${resolved.error}`);
  }

  if (resolved.created) {
    const ip = getClientIp(request);
    await ensureUserReferralCode(env.DB, resolved.userId);
    await maybeRecordReferral(env, {
      refereeUserId: resolved.userId,
      refereeEmail: profile.email,
      rawReferralCode: stored.referral_code,
      ip,
    });
    await maybeGrantStarterTrial(env, {
      userId: resolved.userId,
      email: profile.email,
      googleSub: profile.sub,
      ip,
    });
  }

  const token = await createSession(env.DB, resolved.userId, request.headers.get('user-agent'));
  const target = stored.redirect_to.startsWith('/') && !stored.redirect_to.startsWith('//')
    ? stored.redirect_to
    : '/';

  const headers = new Headers({ Location: `${url.origin}${target}`, 'Cache-Control': 'no-store' });
  headers.append(
    'Set-Cookie',
    buildSessionCookie(token, isSecureRequest(request), SESSION_TTL_SECONDS),
  );
  headers.append('Set-Cookie', clearOAuthBindingCookie(request));
  return new Response(null, { status: 302, headers });
}

export async function handleAuthRoute(
  request: Request,
  url: URL,
  env: WorkerEnv,
): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === '/api/auth/me' && method === 'GET') return handleMe(request, env);
  if (path === '/api/auth/register' && method === 'POST') return handleRegister(request, env);
  if (path === '/api/auth/login' && method === 'POST') return handleLogin(request, env);
  if (path === '/api/auth/logout' && method === 'POST') return handleLogout(request, env);
  if (path === '/api/auth/google' && method === 'GET') return handleGoogleStart(request, url, env);
  if (path === '/api/auth/google/callback' && method === 'GET') {
    return handleGoogleCallback(request, url, env);
  }

  return null;
}
