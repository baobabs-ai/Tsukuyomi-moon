import { getPlanById, resolvePlanByPriceId, resolveTopUpByPriceId } from './billing-catalog';
import { errorResponse, jsonResponse, readRequestTextCapped } from './http';
import { cancelPendingReferralForPayment, qualifyReferralOnPayment } from './referrals';
import { resolveStripeClient, verifyStripeWebhookEvent } from './stripe-client';
import type { D1Database, StripeBillingClient, WorkerEnv } from './types';

type Obj = Record<string, unknown>;

const MAX_STRIPE_WEBHOOK_BYTES = 1024 * 1024; // 1 MiB cap for incoming Stripe webhook bodies

interface PaymentRow {
  id: string;
  user_id: string;
  kind: string;
  amount_cents: number;
  amount_refunded_cents: number;
  credits_micro: number;
  status: string;
}

function asObj(value: unknown): Obj | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Obj)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function extractId(value: unknown): string | null {
  const direct = asString(value);
  if (direct) return direct;
  return asString(asObj(value)?.id);
}

function extractCardFingerprint(paymentIntentOrCharge: unknown): string | null {
  const obj = asObj(paymentIntentOrCharge);
  if (!obj) return null;
  // PaymentIntent -> payment_method.card.fingerprint
  const pmCard = asObj(asObj(obj.payment_method)?.card);
  const fromPm = asString(pmCard?.fingerprint);
  if (fromPm) return fromPm;
  // Direct Charge -> payment_method_details.card.fingerprint
  const directChargeCard = asObj(asObj(obj.payment_method_details)?.card);
  const fromDirectCharge = asString(directChargeCard?.fingerprint);
  if (fromDirectCharge) return fromDirectCharge;
  // PaymentIntent -> latest_charge.payment_method_details.card.fingerprint
  const latestCharge = asObj(obj.latest_charge);
  const chargeCard = asObj(asObj(latestCharge?.payment_method_details)?.card);
  return asString(chargeCard?.fingerprint);
}

function computeUnrefundedCreditsMicro(payment: PaymentRow): number {
  const totalCredits = Number(payment.credits_micro);
  const totalCents = Number(payment.amount_cents);
  const refundedCents = Number(payment.amount_refunded_cents);
  if (totalCents <= 0 || refundedCents <= 0) return Math.max(0, totalCredits);
  const alreadyRefundedMicro = Math.min(
    totalCredits,
    Math.ceil((refundedCents / totalCents) * totalCredits),
  );
  return Math.max(0, totalCredits - alreadyRefundedMicro);
}

async function linkStripeCustomer(
  db: D1Database,
  userId: string,
  customerId: string | null,
  now: number,
): Promise<void> {
  if (!customerId) return;
  await db
    .prepare(
      'INSERT OR IGNORE INTO stripe_customers (user_id, stripe_customer_id, created_at) VALUES (?, ?, ?)',
    )
    .bind(userId, customerId, now)
    .run();
}

async function resolveUserIdByCustomer(db: D1Database, customerId: string | null): Promise<string | null> {
  if (!customerId) return null;
  const row = await db
    .prepare('SELECT user_id FROM stripe_customers WHERE stripe_customer_id = ?')
    .bind(customerId)
    .first<{ user_id: string }>();
  return row?.user_id ?? null;
}

async function resolveUserIdForSubscription(
  db: D1Database,
  sub: Obj,
  customerId: string | null,
): Promise<string | null> {
  const fromMeta = asString(asObj(sub.metadata)?.userId);
  if (fromMeta) return fromMeta;
  const subId = asString(sub.id);
  if (subId) {
    const existing = await db
      .prepare('SELECT user_id FROM subscriptions WHERE stripe_subscription_id = ?')
      .bind(subId)
      .first<{ user_id: string }>();
    if (existing) return existing.user_id;
  }
  return resolveUserIdByCustomer(db, customerId);
}

async function recordPaymentRow(
  db: D1Database,
  params: {
    id: string;
    userId: string;
    sessionId?: string | null;
    paymentIntentId?: string | null;
    chargeId?: string | null;
    invoiceId?: string | null;
    cardFingerprint?: string | null;
    kind: 'topup' | 'subscription';
    currency: string;
    amountCents: number;
    creditsMicro: number;
    now: number;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO payments (
         id, user_id, stripe_session_id, stripe_payment_intent_id, stripe_charge_id,
         stripe_invoice_id, card_fingerprint, kind, amount_cents, amount_refunded_cents,
         credits_micro, status, created_at, updated_at, currency
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'paid', ?, ?, ?)`,
    )
    .bind(
      params.id,
      params.userId,
      params.sessionId ?? null,
      params.paymentIntentId ?? null,
      params.chargeId ?? null,
      params.invoiceId ?? null,
      params.cardFingerprint ?? null,
      params.kind,
      params.amountCents,
      params.creditsMicro,
      params.now,
      params.now,
      params.currency,
    )
    .run();
}

async function handleCheckoutCompleted(
  env: WorkerEnv,
  stripe: StripeBillingClient,
  sessionEventObj: Obj,
  now: number,
): Promise<void> {
  const sessionId = asString(sessionEventObj.id);
  if (!sessionId) return;

  const mode = asString(sessionEventObj.mode);
  const customerId = extractId(sessionEventObj.customer);
  const metaUserId =
    asString(sessionEventObj.client_reference_id) ?? asString(asObj(sessionEventObj.metadata)?.userId);
  const userId = metaUserId ?? (await resolveUserIdByCustomer(env.DB, customerId));
  if (!userId) return;

  await linkStripeCustomer(env.DB, userId, customerId, now);

  // Subscriptions are fulfilled strictly by `invoice.paid` to prevent double-crediting.
  if (mode !== 'payment') return;

  const fullSession =
    (await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['line_items', 'payment_intent.payment_method'],
    })) ?? sessionEventObj;
  if (asString(fullSession.payment_status) !== 'paid') return;

  const lineItems = asObj(fullSession.line_items)?.data;
  const firstItem = Array.isArray(lineItems) ? asObj(lineItems[0]) : null;
  const priceId = extractId(asObj(firstItem?.price)?.id ?? firstItem?.price);
  const pack = resolveTopUpByPriceId(env, priceId);
  if (!pack || !env.CREDIT_LEDGER) return;

  const piObj = asObj(fullSession.payment_intent);
  const paymentIntentId = extractId(fullSession.payment_intent);
  const chargeId = extractId(piObj?.latest_charge);
  const cardFingerprint = extractCardFingerprint(piObj);
  const amountCents = Math.max(0, Number(fullSession.amount_total ?? pack.priceCents));
  const currency = asString(fullSession.currency)?.toLowerCase() ?? 'usd';
  const paymentId = paymentIntentId ?? `cs:${sessionId}`;

  await env.CREDIT_LEDGER.getByName(userId).grantCredits({
    txId: `stripe_cs:${sessionId}`,
    kind: 'topup',
    topupDeltaMicro: pack.creditsMicro,
    metadata: { packId: pack.id, sessionId, ...(paymentIntentId ? { paymentIntentId } : {}) },
    now,
  });

  await recordPaymentRow(env.DB, {
    id: paymentId,
    userId,
    sessionId,
    paymentIntentId,
    chargeId,
    cardFingerprint,
    kind: 'topup',
    currency,
    amountCents,
    creditsMicro: pack.creditsMicro,
    now,
  });

  const paidBeforeTax = amountCents - Number(asObj(fullSession.total_details)?.amount_tax ?? 0);
  if (currency === 'usd') {
    await qualifyReferralOnPayment(env, {
      userId, paymentId, purchase: 'topup',
      amountCents: Math.min(pack.priceCents, paidBeforeTax),
      cardFingerprint, now,
    });
  }
}

function extractSubscriptionIdFromInvoice(invoice: Obj): string | null {
  const parent = asObj(invoice.parent);
  if (asString(parent?.type) !== 'subscription_details') return null;
  const subDetails = asObj(parent?.subscription_details);
  return extractId(subDetails?.subscription);
}

function extractSubscriptionItemFields(sub: Obj): {
  priceId: string | null;
  periodStartMs: number;
  periodEndMs: number;
} {
  const itemsData = asObj(sub.items)?.data;
  const firstItem = Array.isArray(itemsData) ? asObj(itemsData[0]) : null;
  const priceId = extractId(firstItem?.price);
  const periodStartMs = Math.max(0, Number(firstItem?.current_period_start ?? 0)) * 1000;
  const periodEndMs = Math.max(0, Number(firstItem?.current_period_end ?? 0)) * 1000;
  return { priceId, periodStartMs, periodEndMs };
}

/**
 * Upserts subscription metadata in D1. `creditedPlan` is ONLY supplied by `handleInvoicePaid`
 * AFTER DO credit granting succeeds; `customer.subscription.updated` leaves `credited_plan`
 * untouched so out-of-order webhooks or transient DO retries can never zero an upgrade delta.
 */
async function upsertSubscriptionRow(
  db: D1Database,
  params: {
    subId: string;
    userId: string;
    customerId: string;
    planId: string;
    creditedPlan?: string;
    priceId: string;
    status: string;
    periodStartMs: number;
    periodEndMs: number;
    cancelAtPeriodEnd: boolean;
    now: number;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO subscriptions (
         stripe_subscription_id, user_id, stripe_customer_id, plan, credited_plan, price_id,
         status, current_period_start, current_period_end, cancel_at_period_end, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(stripe_subscription_id) DO UPDATE SET
         plan = excluded.plan,
         credited_plan = COALESCE(excluded.credited_plan, subscriptions.credited_plan),
         price_id = excluded.price_id,
         status = excluded.status,
         current_period_start = excluded.current_period_start,
         current_period_end = excluded.current_period_end,
         cancel_at_period_end = excluded.cancel_at_period_end,
         updated_at = excluded.updated_at`,
    )
    .bind(
      params.subId,
      params.userId,
      params.customerId,
      params.planId,
      params.creditedPlan ?? null,
      params.priceId,
      params.status,
      params.periodStartMs,
      params.periodEndMs,
      params.cancelAtPeriodEnd ? 1 : 0,
      params.now,
    )
    .run();
}

export async function extractInvoicePaymentDetails(
  stripe: StripeBillingClient,
  invoiceId: string,
): Promise<{ paymentIntentId: string | null; chargeId: string | null; cardFingerprint: string | null }> {
  try {
    const list = await stripe.invoicePayments.list({
      invoice: invoiceId,
      status: 'paid',
      expand: ['data.payment.payment_intent.payment_method', 'data.payment.charge'],
    });
    const first = asObj(list.data[0]);
    const payment = asObj(first?.payment);
    const piObj = asObj(payment?.payment_intent);
    const chargeObj = payment?.charge;
    return {
      paymentIntentId: extractId(payment?.payment_intent),
      chargeId: extractId(piObj?.latest_charge) ?? extractId(chargeObj),
      cardFingerprint: extractCardFingerprint(piObj) ?? extractCardFingerprint(chargeObj),
    };
  } catch {
    return { paymentIntentId: null, chargeId: null, cardFingerprint: null };
  }
}

async function grantSubscriptionInvoiceCredits(params: {
  env: WorkerEnv;
  userId: string;
  invoiceId: string;
  billingReason: string;
  previousCreditedPlanId: string | null;
  newPlanId: string;
  newPlanMonthlyMicro: number;
  periodEndMs: number;
  now: number;
}): Promise<number> {
  const {
    env,
    userId,
    invoiceId,
    billingReason,
    previousCreditedPlanId,
    newPlanId,
    newPlanMonthlyMicro,
    periodEndMs,
    now,
  } = params;
  const ledger = env.CREDIT_LEDGER!.getByName(userId);
  if (billingReason === 'subscription_update') {
    const oldPlan = getPlanById(previousCreditedPlanId);
    const deltaMicro =
      oldPlan && newPlanMonthlyMicro > oldPlan.monthlyCreditsMicro
        ? newPlanMonthlyMicro - oldPlan.monthlyCreditsMicro
        : 0;
    if (deltaMicro > 0) {
      await ledger.grantCredits({
        txId: `stripe_inv:${invoiceId}`,
        kind: 'sub_upgrade',
        subDeltaMicro: deltaMicro,
        subExpiresAt: periodEndMs,
        metadata: { invoiceId, fromPlan: oldPlan?.id, toPlan: newPlanId },
        now,
      });
    }
    return deltaMicro;
  }

  await ledger.grantCredits({
    txId: `stripe_inv:${invoiceId}`,
    kind: 'sub_grant',
    subSetMicro: newPlanMonthlyMicro,
    subExpiresAt: periodEndMs,
    metadata: { invoiceId, planId: newPlanId, billingReason },
    now,
  });
  return newPlanMonthlyMicro;
}

async function handleInvoicePaid(
  env: WorkerEnv,
  stripe: StripeBillingClient,
  invoice: Obj,
  now: number,
): Promise<void> {
  const invoiceId = asString(invoice.id);
  const subId = extractSubscriptionIdFromInvoice(invoice);
  if (!invoiceId || !subId || !env.CREDIT_LEDGER) return;

  const sub = await stripe.subscriptions.retrieve(subId);
  const customerId = extractId(sub.customer) ?? extractId(invoice.customer);
  const userId = await resolveUserIdForSubscription(env.DB, sub, customerId);
  if (!userId || !customerId) return;

  await linkStripeCustomer(env.DB, userId, customerId, now);

  const { priceId, periodStartMs, periodEndMs } = extractSubscriptionItemFields(sub);
  const plan = resolvePlanByPriceId(env, priceId);
  if (!plan || !priceId) return;

  const subStatus = asString(sub.status) ?? 'active';
  const prevSub = await env.DB.prepare(
    'SELECT plan, credited_plan FROM subscriptions WHERE stripe_subscription_id = ?',
  )
    .bind(subId)
    .first<{ plan: string; credited_plan: string | null }>();

  if (subStatus !== 'active') {
    await upsertSubscriptionRow(env.DB, {
      subId,
      userId,
      customerId,
      planId: plan.id,
      priceId,
      status: subStatus,
      periodStartMs,
      periodEndMs,
      cancelAtPeriodEnd: sub.cancel_at_period_end === true,
      now,
    });
    return;
  }

  // Grant credits in DO BEFORE updating `credited_plan` in D1 so retries preserve upgrade delta.
  const billingReason = asString(invoice.billing_reason) ?? 'subscription_create';
  const grantedMicro = await grantSubscriptionInvoiceCredits({
    env,
    userId,
    invoiceId,
    billingReason,
    previousCreditedPlanId: prevSub?.credited_plan ?? prevSub?.plan ?? null,
    newPlanId: plan.id,
    newPlanMonthlyMicro: plan.monthlyCreditsMicro,
    periodEndMs,
    now,
  });

  await upsertSubscriptionRow(env.DB, {
    subId,
    userId,
    customerId,
    planId: plan.id,
    creditedPlan: plan.id,
    priceId,
    status: subStatus,
    periodStartMs,
    periodEndMs,
    cancelAtPeriodEnd: sub.cancel_at_period_end === true,
    now,
  });

  await env.DB.prepare('UPDATE users SET plan = ?, updated_at = ? WHERE id = ?')
    .bind(plan.id, now, userId)
    .run();

  const amountPaid = Math.max(0, Number(invoice.amount_paid ?? 0));
  const paymentMeta = await extractInvoicePaymentDetails(stripe, invoiceId);
  const paymentId = paymentMeta.paymentIntentId ?? `inv:${invoiceId}`;
  await recordPaymentRow(env.DB, {
    id: paymentId,
    userId,
    paymentIntentId: paymentMeta.paymentIntentId,
    chargeId: paymentMeta.chargeId,
    invoiceId,
    cardFingerprint: paymentMeta.cardFingerprint,
    kind: 'subscription',
    currency: asString(invoice.currency)?.toLowerCase() ?? 'usd',
    amountCents: amountPaid,
    creditsMicro: grantedMicro,
    now,
  });

  if (amountPaid > 0) {
    await qualifyReferralOnPayment(env, {
      userId,
      paymentId,
      purchase: plan.id,
      amountCents: amountPaid,
      cardFingerprint: paymentMeta.cardFingerprint,
      now,
    });
  }
}

async function handleInvoicePaymentFailed(db: D1Database, invoice: Obj, now: number): Promise<void> {
  const subId = extractSubscriptionIdFromInvoice(invoice);
  if (!subId) return;
  await db
    .prepare(`UPDATE subscriptions SET status = 'past_due', updated_at = ? WHERE stripe_subscription_id = ?`)
    .bind(now, subId)
    .run();
}

async function handleSubscriptionUpdated(
  env: WorkerEnv,
  stripe: StripeBillingClient,
  eventSub: Obj,
  now: number,
): Promise<void> {
  const subId = asString(eventSub.id);
  if (!subId) return;
  const sub = await stripe.subscriptions.retrieve(subId);
  const customerId = extractId(sub.customer);
  const userId = await resolveUserIdForSubscription(env.DB, sub, customerId);
  if (!userId || !customerId) return;

  const { priceId, periodStartMs, periodEndMs } = extractSubscriptionItemFields(sub);
  const plan = resolvePlanByPriceId(env, priceId);
  const status = asString(sub.status) ?? 'active';
  const planId = plan?.id ?? 'free';

  await upsertSubscriptionRow(env.DB, {
    subId,
    userId,
    customerId,
    planId,
    priceId: priceId ?? '',
    status,
    periodStartMs,
    periodEndMs,
    cancelAtPeriodEnd: sub.cancel_at_period_end === true,
    now,
  });

  const effectivePlan =
    status === 'active' || status === 'trialing' || status === 'past_due' ? planId : 'free';
  await env.DB.prepare('UPDATE users SET plan = ?, updated_at = ? WHERE id = ?')
    .bind(effectivePlan, now, userId)
    .run();
}

async function handleSubscriptionDeleted(db: D1Database, eventSub: Obj, now: number): Promise<void> {
  const subId = asString(eventSub.id);
  if (!subId) return;
  const existing = await db
    .prepare('SELECT user_id FROM subscriptions WHERE stripe_subscription_id = ?')
    .bind(subId)
    .first<{ user_id: string }>();

  await db
    .prepare(
      `UPDATE subscriptions SET status = 'canceled', cancel_at_period_end = 0, updated_at = ?
       WHERE stripe_subscription_id = ?`,
    )
    .bind(now, subId)
    .run();

  if (existing) {
    // Reverts user plan to 'free' while NEVER touching non-expiring `topup_balance`.
    await db
      .prepare(`UPDATE users SET plan = 'free', updated_at = ? WHERE id = ?`)
      .bind(now, existing.user_id)
      .run();
  }
}

async function findPaymentForCharge(
  db: D1Database,
  stripe: StripeBillingClient,
  chargeId: string | null,
  paymentIntentId: string | null,
): Promise<PaymentRow | null> {
  if (chargeId) {
    const byCharge = await db
      .prepare(
        'SELECT id, user_id, kind, amount_cents, amount_refunded_cents, credits_micro, status FROM payments WHERE stripe_charge_id = ?',
      )
      .bind(chargeId)
      .first<PaymentRow>();
    if (byCharge) return byCharge;
  }
  if (paymentIntentId) {
    const byPi = await db
      .prepare(
        'SELECT id, user_id, kind, amount_cents, amount_refunded_cents, credits_micro, status FROM payments WHERE stripe_payment_intent_id = ?',
      )
      .bind(paymentIntentId)
      .first<PaymentRow>();
    if (byPi) return byPi;

    try {
      const invPayments = await stripe.invoicePayments.list({
        payment: { type: 'payment_intent', payment_intent: paymentIntentId },
        status: 'paid',
      });
      const invoiceId = extractId(asObj(invPayments.data[0])?.invoice);
      if (invoiceId) {
        return db
          .prepare(
            'SELECT id, user_id, kind, amount_cents, amount_refunded_cents, credits_micro, status FROM payments WHERE stripe_invoice_id = ?',
          )
          .bind(invoiceId)
          .first<PaymentRow>();
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function handleChargeRefunded(
  env: WorkerEnv,
  stripe: StripeBillingClient,
  charge: Obj,
  now: number,
): Promise<void> {
  if (!env.CREDIT_LEDGER) return;
  const chargeId = asString(charge.id);
  const paymentIntentId = extractId(charge.payment_intent);
  const payment = await findPaymentForCharge(env.DB, stripe, chargeId, paymentIntentId);
  if (!payment || !chargeId) return;

  const amountRefunded = Math.max(0, Number(charge.amount_refunded ?? 0));
  const deltaRefunded = Math.max(0, amountRefunded - Number(payment.amount_refunded_cents));
  if (deltaRefunded <= 0 || Number(payment.amount_cents) <= 0) return;

  const isFullRefund = amountRefunded >= Number(payment.amount_cents);
  const clawbackMicro = isFullRefund
    ? computeUnrefundedCreditsMicro(payment)
    : Math.min(
        Number(payment.credits_micro),
        Math.ceil((deltaRefunded / Number(payment.amount_cents)) * Number(payment.credits_micro)),
      );

  // Run idempotent DO clawback BEFORE updating D1 `amount_refunded_cents` so a transient DO failure
  // lets Stripe retry without losing the refund delta.
  await env.CREDIT_LEDGER.getByName(payment.user_id).clawbackCredits({
    txId: `refund:${chargeId}:${amountRefunded}`,
    kind: 'refund',
    amountMicro: clawbackMicro,
    targetBucket: payment.kind === 'topup' ? 'topup' : 'sub',
    metadata: { chargeId, deltaRefundedCents: deltaRefunded },
    now,
  });

  await env.DB.prepare(
    'UPDATE payments SET amount_refunded_cents = ?, status = ?, updated_at = ?, processing_fee_cents = NULL, fee_checked_at = 0, fee_revision = fee_revision + 1 WHERE id = ?',
  )
    .bind(amountRefunded, isFullRefund ? 'refunded' : 'partially_refunded', now, payment.id)
    .run();

  await cancelPendingReferralForPayment(env.DB, payment.id, now);
}

async function handleDisputeOrFraudCreated(
  env: WorkerEnv,
  stripe: StripeBillingClient,
  obj: Obj,
  now: number,
): Promise<void> {
  if (!env.CREDIT_LEDGER) return;
  const eventObjId = asString(obj.id) ?? crypto.randomUUID();
  const chargeId = extractId(obj.charge);
  const paymentIntentId = extractId(obj.payment_intent);
  const payment = await findPaymentForCharge(env.DB, stripe, chargeId, paymentIntentId);
  if (!payment) return;

  const unrefundedCredits = computeUnrefundedCreditsMicro(payment);
  const ledger = env.CREDIT_LEDGER.getByName(payment.user_id);

  // Payment-scoped txId prevents early_fraud_warning + charge.dispute.created from clawing back 2x.
  await ledger.clawbackCredits({
    txId: `dispute_payment:${payment.id}`,
    kind: 'dispute',
    amountMicro: unrefundedCredits,
    targetBucket: payment.kind === 'topup' ? 'topup' : 'sub',
    freezeAccount: true,
    metadata: { disputeId: eventObjId, paymentId: payment.id, ...(chargeId ? { chargeId } : {}) },
    now,
  });
  await ledger.setFrozen(true, now);

  await env.DB.prepare(`UPDATE payments SET status = 'disputed', updated_at = ? WHERE id = ?`)
    .bind(now, payment.id)
    .run();

  await cancelPendingReferralForPayment(env.DB, payment.id, now);
}

async function handleDisputeClosed(
  env: WorkerEnv,
  stripe: StripeBillingClient,
  dispute: Obj,
  now: number,
): Promise<void> {
  if (asString(dispute.status) !== 'won' || !env.CREDIT_LEDGER) return;
  const disputeId = asString(dispute.id);
  const chargeId = extractId(dispute.charge);
  const paymentIntentId = extractId(dispute.payment_intent);
  const payment = await findPaymentForCharge(env.DB, stripe, chargeId, paymentIntentId);
  if (!payment || !disputeId) return;

  const ledger = env.CREDIT_LEDGER.getByName(payment.user_id);
  const restoreAmount = computeUnrefundedCreditsMicro(payment);
  // Always restore won disputes to non-expiring `topup_balance` so 30-75d old subscription
  // disputes don't immediately vanish on next read and any negative top-up debt is cleared.
  await ledger.grantCredits({
    txId: `dispute_won_payment:${payment.id}`,
    kind: 'dispute_restore',
    topupDeltaMicro: restoreAmount,
    metadata: { disputeId, paymentId: payment.id },
    now,
  });

  await env.DB.prepare(`UPDATE payments SET status = 'paid', updated_at = ? WHERE id = ?`)
    .bind(now, payment.id)
    .run();

  const remainingDispute = await env.DB.prepare(
    `SELECT id FROM payments WHERE user_id = ? AND status = 'disputed' LIMIT 1`,
  )
    .bind(payment.user_id)
    .first<{ id: string }>();
  if (!remainingDispute) {
    await ledger.setFrozen(false, now);
  }
}

async function refreshDisputeFees(env: WorkerEnv, stripe: StripeBillingClient, dispute: Obj) {
  const payment = await findPaymentForCharge(
    env.DB, stripe, extractId(dispute.charge), extractId(dispute.payment_intent),
  );
  if (!payment) return;
  await env.DB.prepare(
    `UPDATE payments SET processing_fee_cents = NULL, fee_checked_at = 0,
     fee_revision = fee_revision + 1 WHERE id = ?`,
  ).bind(payment.id).run();
}

async function dispatchStripeEvent(
  env: WorkerEnv,
  stripe: StripeBillingClient,
  eventType: string,
  eventObj: Obj,
  now: number,
): Promise<void> {
  switch (eventType) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      await handleCheckoutCompleted(env, stripe, eventObj, now);
      return;
    case 'invoice.paid':
      await handleInvoicePaid(env, stripe, eventObj, now);
      return;
    case 'invoice.payment_failed':
      await handleInvoicePaymentFailed(env.DB, eventObj, now);
      return;
    case 'customer.subscription.updated':
      await handleSubscriptionUpdated(env, stripe, eventObj, now);
      return;
    case 'customer.subscription.deleted':
      await handleSubscriptionDeleted(env.DB, eventObj, now);
      return;
    case 'charge.refunded':
      await handleChargeRefunded(env, stripe, eventObj, now);
      return;
    case 'charge.dispute.funds_withdrawn':
    case 'charge.dispute.funds_reinstated':
      await refreshDisputeFees(env, stripe, eventObj);
      return;
    case 'charge.dispute.created':
      await refreshDisputeFees(env, stripe, eventObj);
      await handleDisputeOrFraudCreated(env, stripe, eventObj, now);
      return;
    case 'radar.early_fraud_warning.created':
      await handleDisputeOrFraudCreated(env, stripe, eventObj, now);
      return;
    case 'charge.dispute.closed':
      await refreshDisputeFees(env, stripe, eventObj);
      await handleDisputeClosed(env, stripe, eventObj, now);
      return;
    default:
      return;
  }
}

/**
 * Stripe webhook endpoint (`POST /api/webhooks/stripe`).
 * Must be invoked BEFORE browser same-origin CSRF checks and verified over the raw wire body.
 */
export async function handleStripeWebhook(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method.toUpperCase() !== 'POST') {
    return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Webhook endpoint requires POST.');
  }
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim();
  const stripe = resolveStripeClient(env);
  if (!webhookSecret || !stripe) {
    return errorResponse(503, 'BILLING_NOT_CONFIGURED', 'Stripe webhooks are not configured.');
  }

  const signature = request.headers.get('stripe-signature')?.trim();
  if (!signature) {
    return errorResponse(400, 'INVALID_SIGNATURE', 'Missing Stripe-Signature header.');
  }

  const raw = await readRequestTextCapped(request, MAX_STRIPE_WEBHOOK_BYTES);
  if (!raw.ok) {
    return raw.reason === 'too_large'
      ? errorResponse(413, 'PAYLOAD_TOO_LARGE', 'Webhook payload exceeds size limit.')
      : errorResponse(400, 'INVALID_BODY', 'Could not read webhook body.');
  }

  let event: { id: string; type: string; data: { object: unknown } };
  try {
    event = await verifyStripeWebhookEvent(raw.text, signature, webhookSecret);
  } catch {
    return errorResponse(400, 'INVALID_SIGNATURE', 'Invalid Stripe webhook signature.');
  }

  const now = Date.now();
  await env.DB.prepare(
    'INSERT OR IGNORE INTO stripe_webhook_events (event_id, event_type, received_at) VALUES (?, ?, ?)',
  )
    .bind(event.id, event.type, now)
    .run();

  const eventObj = asObj(event.data?.object);
  if (eventObj) {
    await dispatchStripeEvent(env, stripe, event.type, eventObj, now);
  }

  await env.DB.prepare('UPDATE stripe_webhook_events SET processed_at = ? WHERE event_id = ?')
    .bind(Date.now(), event.id)
    .run();

  return jsonResponse({ received: true });
}
