import { extractInvoicePaymentDetails } from './billing-webhooks';
import { resolveStripeClient } from './stripe-client';
import type { StripeBillingClient, StripeFeeCharge, WorkerEnv } from './types';

interface FeePayment {
  id: string;
  stripe_charge_id: string | null;
  stripe_payment_intent_id: string | null;
  stripe_invoice_id: string | null;
  amount_cents: number;
  amount_refunded_cents: number;
  fee_revision: number;
}

function usdFee(tx: StripeFeeCharge['balance_transaction']): number | null {
  return tx && typeof tx === 'object' && tx.currency === 'usd' && Number.isSafeInteger(tx.fee)
    ? tx.fee
    : null;
}

async function paymentCharge(stripe: StripeBillingClient, row: FeePayment) {
  let chargeId = row.stripe_charge_id;
  let intentId = row.stripe_payment_intent_id;
  if (!chargeId && !intentId && row.stripe_invoice_id) {
    const details = await extractInvoicePaymentDetails(stripe, row.stripe_invoice_id);
    chargeId = details.chargeId;
    intentId = details.paymentIntentId;
  }
  if (!chargeId && intentId) {
    const pi = await stripe.paymentIntents.retrieve(intentId, {
      expand: ['latest_charge.balance_transaction'],
    });
    if (typeof pi.latest_charge !== 'string') return pi.latest_charge;
    chargeId = pi.latest_charge;
  }
  return chargeId ? stripe.charges.retrieve(chargeId, { expand: ['balance_transaction'] }) : null;
}

async function refundFees(stripe: StripeBillingClient, charge: StripeFeeCharge) {
  let fee = 0;
  let refunded = 0;
  let cursor: string | undefined;
  do {
    const page = await stripe.refunds.list({
      charge: charge.id,
      expand: ['data.balance_transaction'],
      limit: 100,
      ...(cursor ? { starting_after: cursor } : {}),
    });
    for (const item of page.data) {
      if (item.status !== 'succeeded') continue;
      const adjustment = usdFee(item.balance_transaction);
      if (adjustment === null) return null;
      fee += adjustment;
      refunded += item.amount;
    }
    cursor = page.has_more ? page.data.at(-1)?.id : undefined;
  } while (cursor);
  return refunded === charge.amount_refunded ? fee : null;
}

async function disputeAdjustments(stripe: StripeBillingClient, chargeId: string) {
  let fee = 0;
  let withheld = 0;
  let cursor: string | undefined;
  do {
    const page = await stripe.disputes.list({
      charge: chargeId,
      limit: 100,
      ...(cursor ? { starting_after: cursor } : {}),
    });
    if (!page.data.length) return null;
    for (const dispute of page.data) {
      const movements = dispute.balance_transactions;
      if (
        !movements.length &&
        !dispute.status.startsWith('warning_') &&
        dispute.status !== 'prevented'
      )
        return null;
      let disputeWithheld = 0;
      for (const tx of movements) {
        if (usdFee(tx) === null || !Number.isSafeInteger(tx.amount)) return null;
        fee += tx.fee;
        disputeWithheld -= tx.amount;
      }
      // Reinstatement may follow the closing event. Retry until Stripe records the reversal.
      if (dispute.status === 'won' && disputeWithheld > 0) return null;
      withheld += disputeWithheld;
    }
    cursor = page.has_more ? page.data.at(-1)?.id : undefined;
  } while (cursor);
  return { fee, withheld };
}

async function chargeTotals(stripe: StripeBillingClient, row: FeePayment) {
  const charge = await paymentCharge(stripe, row);
  if (
    !charge ||
    charge.currency !== 'usd' ||
    charge.amount !== row.amount_cents ||
    charge.amount_refunded !== row.amount_refunded_cents
  )
    return null;
  const baseFee = usdFee(charge.balance_transaction);
  const refundFee = charge.amount_refunded ? await refundFees(stripe, charge) : 0;
  const dispute = charge.disputed
    ? await disputeAdjustments(stripe, charge.id)
    : { fee: 0, withheld: 0 };
  if (baseFee === null || refundFee === null || !dispute) return null;
  return { fee: baseFee + refundFee + dispute.fee, withheld: dispute.withheld };
}

/** Retry historical or asynchronously settled charges without delaying payment fulfillment. */
export async function reconcileProcessingFees(env: WorkerEnv, now = Date.now()): Promise<void> {
  const stripe = resolveStripeClient(env);
  if (!stripe) return;
  const rows = await env.DB.prepare(
    `SELECT id, stripe_charge_id, stripe_payment_intent_id, stripe_invoice_id, amount_cents, amount_refunded_cents, fee_revision
     FROM payments WHERE processing_fee_cents IS NULL AND amount_cents > 0 AND currency = 'usd'
       AND fee_checked_at <= ? ORDER BY fee_checked_at, id LIMIT 8`,
  )
    .bind(now - 60_000)
    .all<FeePayment>();
  for (const row of rows.results) {
    let totals: Awaited<ReturnType<typeof chargeTotals>> = null;
    try {
      totals = await chargeTotals(stripe, row);
    } catch {
      // Stripe may not have attached the balance transaction yet. Keep this payment pending.
    }
    await env.DB.prepare(
      `UPDATE payments SET processing_fee_cents = ?, dispute_cents = COALESCE(?, dispute_cents), fee_checked_at = ?
       WHERE id = ? AND processing_fee_cents IS NULL AND fee_revision = ?`,
    )
      .bind(totals?.fee ?? null, totals?.withheld ?? null, now, row.id, row.fee_revision)
      .run();
  }
}
