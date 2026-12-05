import {
  buildPublicCatalog,
  getPlanById,
  getPlanPriceId,
  getTopUpById,
  getTopUpPriceId,
  isStripeConfigured,
} from './billing-catalog';
import { errorResponse, jsonResponse, parseJsonBody } from './http';
import { getReferralSummary } from './referrals';
import { resolveStripeClient } from './stripe-client';
import { ensureUserReferralCode } from './turnstile';
import type {
  BillingSubscriptionDto,
  BillingSummaryResponse,
  PublicUser,
  StripeBillingClient,
  WalletSnapshot,
  WorkerEnv,
} from './types';

const MAX_BILLING_BODY_BYTES = 16 * 1024;
const ACTIVE_SUBSCRIPTION_STATUSES = new Set(['active', 'trialing', 'past_due']);

interface SubscriptionDbRow {
  stripe_subscription_id: string;
  plan: string;
  status: string;
  current_period_start: number;
  current_period_end: number;
  cancel_at_period_end: number;
}

function emptyWalletSnapshot(): WalletSnapshot {
  return {
    subBalanceMicro: 0,
    subExpiresAt: 0,
    topupBalanceMicro: 0,
    starterBalanceMicro: 0,
    activeHoldsMicro: 0,
    availableForStandardMicro: 0,
    availableForStarterModelsMicro: 0,
    frozen: false,
  };
}

async function loadUserBalanceSnapshot(
  env: WorkerEnv,
  userId: string,
): Promise<WalletSnapshot & { trialClaimedAt: number | null; referralCode: string | null }> {
  const [wallet, userRow, referralCode] = await Promise.all([
    env.CREDIT_LEDGER
      ? env.CREDIT_LEDGER.getByName(userId).getBalance()
      : Promise.resolve(emptyWalletSnapshot()),
    env.DB.prepare('SELECT trial_claimed_at FROM users WHERE id = ?')
      .bind(userId)
      .first<{ trial_claimed_at: number | null }>(),
    ensureUserReferralCode(env.DB, userId),
  ]);
  return {
    ...wallet,
    trialClaimedAt:
      userRow?.trial_claimed_at === null || userRow?.trial_claimed_at === undefined
        ? null
        : Number(userRow.trial_claimed_at),
    referralCode,
  };
}

async function loadLatestSubscription(
  env: WorkerEnv,
  userId: string,
): Promise<BillingSubscriptionDto | null> {
  const row = await env.DB.prepare(
    `SELECT stripe_subscription_id, plan, status, current_period_start, current_period_end, cancel_at_period_end
     FROM subscriptions
     WHERE user_id = ?
     ORDER BY CASE WHEN status IN ('active', 'trialing', 'past_due') THEN 0 ELSE 1 END, updated_at DESC
     LIMIT 1`,
  )
    .bind(userId)
    .first<SubscriptionDbRow>();
  if (!row) return null;
  return {
    stripeSubscriptionId: row.stripe_subscription_id,
    plan: row.plan,
    status: row.status,
    currentPeriodStart: Number(row.current_period_start),
    currentPeriodEnd: Number(row.current_period_end),
    cancelAtPeriodEnd: Number(row.cancel_at_period_end) === 1,
  };
}

async function getOrCreateStripeCustomer(
  env: WorkerEnv,
  stripe: StripeBillingClient,
  user: PublicUser,
): Promise<string> {
  const existing = await env.DB.prepare(
    'SELECT stripe_customer_id FROM stripe_customers WHERE user_id = ?',
  )
    .bind(user.id)
    .first<{ stripe_customer_id: string }>();
  if (existing) return existing.stripe_customer_id;

  const created = await stripe.customers.create({
    email: user.email,
    name: user.displayName,
    metadata: { userId: user.id },
  });
  await env.DB.prepare(
    'INSERT OR IGNORE INTO stripe_customers (user_id, stripe_customer_id, created_at) VALUES (?, ?, ?)',
  )
    .bind(user.id, created.id, Date.now())
    .run();

  const persisted = await env.DB.prepare(
    'SELECT stripe_customer_id FROM stripe_customers WHERE user_id = ?',
  )
    .bind(user.id)
    .first<{ stripe_customer_id: string }>();
  return persisted?.stripe_customer_id ?? created.id;
}

async function ensureAccountNotFrozen(env: WorkerEnv, userId: string): Promise<Response | null> {
  if (!env.CREDIT_LEDGER) return null;
  const bal = await env.CREDIT_LEDGER.getByName(userId).getBalance();
  if (!bal.frozen) return null;
  return errorResponse(
    403,
    'ACCOUNT_FROZEN',
    'Your billing account is currently frozen. Please contact support.',
  );
}

async function handleBillingSummary(
  url: URL,
  env: WorkerEnv,
  user: PublicUser,
): Promise<Response> {
  const [balance, subscription, customerRow, referrals] = await Promise.all([
    loadUserBalanceSnapshot(env, user.id),
    loadLatestSubscription(env, user.id),
    env.DB.prepare('SELECT stripe_customer_id FROM stripe_customers WHERE user_id = ?')
      .bind(user.id)
      .first<{ stripe_customer_id: string }>(),
    getReferralSummary(env.DB, user.id, url.origin),
  ]);

  const response: BillingSummaryResponse = {
    balance,
    plan: user.plan,
    stripeConfigured: isStripeConfigured(env),
    hasCustomer: customerRow !== null,
    subscription,
    catalog: buildPublicCatalog(env),
    referrals,
  };
  return jsonResponse(response);
}

async function handleSubscriptionCheckout(
  request: Request,
  url: URL,
  env: WorkerEnv,
  user: PublicUser,
): Promise<Response> {
  const parsed = await parseJsonBody<{ planId?: unknown }>(request, MAX_BILLING_BODY_BYTES);
  if (!parsed.ok) return parsed.response;

  const plan = getPlanById(typeof parsed.data.planId === 'string' ? parsed.data.planId : '');
  if (!plan) {
    return errorResponse(400, 'INVALID_PLAN', 'Please select a valid subscription plan.');
  }

  const stripe = resolveStripeClient(env);
  const priceId = getPlanPriceId(env, plan.id);
  if (!stripe || !priceId) {
    return errorResponse(503, 'BILLING_NOT_CONFIGURED', 'Stripe subscriptions are not configured.');
  }

  const frozenError = await ensureAccountNotFrozen(env, user.id);
  if (frozenError) return frozenError;

  const customerId = await getOrCreateStripeCustomer(env, stripe, user);
  const existingSub = await loadLatestSubscription(env, user.id);
  if (existingSub && ACTIVE_SUBSCRIPTION_STATUSES.has(existingSub.status)) {
    const portal = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${url.origin}/billing`,
    });
    return jsonResponse({ url: portal.url, portal: true });
  }

  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer: customerId,
    client_reference_id: user.id,
    line_items: [{ price: priceId, quantity: 1 }],
    allow_promotion_codes: true,
    subscription_data: {
      billing_mode: { type: 'flexible' },
      metadata: { userId: user.id, planId: plan.id },
    },
    success_url: `${url.origin}/billing?checkout=success&kind=subscription`,
    cancel_url: `${url.origin}/billing?checkout=cancelled`,
  });

  if (!session.url) {
    return errorResponse(502, 'CHECKOUT_FAILED', 'Stripe did not return a checkout URL.');
  }
  return jsonResponse({ url: session.url, portal: false });
}

async function handleTopUpCheckout(
  request: Request,
  url: URL,
  env: WorkerEnv,
  user: PublicUser,
): Promise<Response> {
  const parsed = await parseJsonBody<{ packId?: unknown }>(request, MAX_BILLING_BODY_BYTES);
  if (!parsed.ok) return parsed.response;

  const pack = getTopUpById(typeof parsed.data.packId === 'string' ? parsed.data.packId : '');
  if (!pack) {
    return errorResponse(400, 'INVALID_PACK', 'Please select a valid credit top-up pack.');
  }

  const stripe = resolveStripeClient(env);
  const priceId = getTopUpPriceId(env, pack.id);
  if (!stripe || !priceId) {
    return errorResponse(503, 'BILLING_NOT_CONFIGURED', 'Stripe top-up packs are not configured.');
  }

  const frozenError = await ensureAccountNotFrozen(env, user.id);
  if (frozenError) return frozenError;

  const customerId = await getOrCreateStripeCustomer(env, stripe, user);
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    customer: customerId,
    client_reference_id: user.id,
    line_items: [{ price: priceId, quantity: 1 }],
    metadata: { userId: user.id, packId: pack.id },
    payment_intent_data: {
      metadata: { userId: user.id, packId: pack.id },
    },
    success_url: `${url.origin}/billing?checkout=success&kind=topup`,
    cancel_url: `${url.origin}/billing?checkout=cancelled`,
  });

  if (!session.url) {
    return errorResponse(502, 'CHECKOUT_FAILED', 'Stripe did not return a checkout URL.');
  }
  return jsonResponse({ url: session.url });
}

async function handleBillingPortal(url: URL, env: WorkerEnv, user: PublicUser): Promise<Response> {
  const stripe = resolveStripeClient(env);
  if (!stripe) {
    return errorResponse(503, 'BILLING_NOT_CONFIGURED', 'Stripe billing portal is not configured.');
  }

  const customerRow = await env.DB.prepare(
    'SELECT stripe_customer_id FROM stripe_customers WHERE user_id = ?',
  )
    .bind(user.id)
    .first<{ stripe_customer_id: string }>();
  if (!customerRow) {
    return errorResponse(400, 'NO_BILLING_CUSTOMER', 'No billing account exists for this user yet.');
  }

  const portal = await stripe.billingPortal.sessions.create({
    customer: customerRow.stripe_customer_id,
    return_url: `${url.origin}/billing`,
  });
  return jsonResponse({ url: portal.url });
}

export async function handleBillingRoute(
  request: Request,
  url: URL,
  env: WorkerEnv,
  user: PublicUser,
): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === '/api/billing/balance' && method === 'GET') {
    return jsonResponse(await loadUserBalanceSnapshot(env, user.id));
  }
  if (path === '/api/billing/ledger' && method === 'GET') {
    if (!env.CREDIT_LEDGER) {
      return errorResponse(503, 'BILLING_UNAVAILABLE', 'Credit ledger is not configured.');
    }
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50));
    const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
    return jsonResponse(await env.CREDIT_LEDGER.getByName(user.id).listEntries(limit, offset));
  }
  if (path === '/api/billing/summary' && method === 'GET') {
    return handleBillingSummary(url, env, user);
  }
  if (path === '/api/billing/referrals' && method === 'GET') {
    return jsonResponse(await getReferralSummary(env.DB, user.id, url.origin));
  }
  if (path === '/api/billing/checkout/subscription' && method === 'POST') {
    return handleSubscriptionCheckout(request, url, env, user);
  }
  if (path === '/api/billing/checkout/topup' && method === 'POST') {
    return handleTopUpCheckout(request, url, env, user);
  }
  if (path === '/api/billing/portal' && method === 'POST') {
    return handleBillingPortal(url, env, user);
  }
  return null;
}
