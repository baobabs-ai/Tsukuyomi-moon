// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyMoneyWallet, moneyResult } from '../../shared/admin-money';
import type { MoneyReport, MoneyWalletPage } from '../../shared/admin-money';
import { handleWorkerRequest } from '../index';
import { reconcileProcessingFees } from '../processing-fees';
import { createStripeClient } from '../stripe-client';
import type { StripeBillingClient } from '../types';
import { apiRequest, createTestEnv, extractSessionCookie } from './harness';

describe('Owner money report', () => {
  let ctx: ReturnType<typeof createTestEnv>;
  let cookie: string;
  let ownerId: string;
  const request = (path = '', method = 'GET', body?: Record<string, unknown>) =>
    handleWorkerRequest(apiRequest('/api/admin/money' + path, { cookie, method, body }), ctx.env);
  const report = async () => (await (await request()).json()) as MoneyReport;

  beforeEach(async () => {
    ctx = createTestEnv();
    const registration = await handleWorkerRequest(
      apiRequest('/api/auth/register', {
        method: 'POST',
        body: { email: 'owner@example.test', password: 'test-password-12345' },
      }),
      ctx.env,
    );
    expect(registration.status).toBe(201);
    ownerId = ((await registration.json()) as { user: { id: string } }).user.id;
    cookie = extractSessionCookie(registration);
    ctx.env.ADMIN_USER_IDS = ownerId;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    ctx.sqlite.close();
  });

  it('restricts the report and saves statement totals with a revision check', async () => {
    expect((await handleWorkerRequest(apiRequest('/api/admin/money'), ctx.env)).status).toBe(401);
    const totals = {
      stripeOtherCents: 25,
      operatingCents: 400,
      fundingCents: 35,
      taxCents: 90,
      revision: 0,
    };
    ctx.env.ADMIN_USER_IDS = '';
    expect((await request()).status).toBe(403);
    expect((await request('/costs', 'PUT', totals)).status).toBe(403);
    ctx.env.ADMIN_USER_IDS = ownerId;
    expect((await request('/costs', 'PUT', { ...totals, operatingCents: -1 })).status).toBe(400);
    expect((await request('/costs', 'PUT', totals)).status).toBe(200);
    expect((await request('/costs', 'PUT', totals)).status).toBe(409);
    expect((await report()).costs).toEqual({ ...totals, revision: 1 });
  });

  it('uses settled provider spend and outstanding positive balances across wallet pages', async () => {
    const addUser = ctx.sqlite.prepare(
      'INSERT INTO users(id, email, email_normalized, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)',
    );
    for (let i = 0; i < 24; i++) {
      const id = 'z' + String(i).padStart(2, '0');
      addUser.run(id, id, id, id);
    }
    const ledger = ctx.env.CREDIT_LEDGER!.getByName(ownerId);
    await ledger.grantCredits({
      txId: 'fund',
      kind: 'topup',
      topupDeltaMicro: 5000,
      subSetMicro: 2000,
      subExpiresAt: Date.now() - 1000,
    });
    const hold = { holdId: 'job', estimatedMicro: 60000, starterEligible: true, model: 'fast' };
    expect((await ledger.reserveHold(hold)).ok).toBe(true);
    const usage = {
      holdId: 'job',
      actualMicro: 54859,
      metadata: { openrouterCostUsd: 0.04063425 },
    };
    await ledger.settleHold(usage);
    await ledger.settleHold(usage);
    await ledger.settleHold({
      holdId: 'rejected',
      actualMicro: 0,
      metadata: { reason: 'upstream_http_error' },
    });
    await ledger.reserveHold({ ...hold, holdId: 'working', estimatedMicro: 1000 });
    const other = ctx.env.CREDIT_LEDGER!.getByName('z23');
    await other.clawbackCredits({ txId: 'owed', amountMicro: 500, targetBucket: 'topup' });
    await other.grantCredits({
      txId: 'sub',
      kind: 'sub_grant',
      subSetMicro: 3500,
      subExpiresAt: Date.now() + 86400000,
    });
    const first = (await (await request('/wallets')).json()) as MoneyWalletPage;
    expect(first.totals).toEqual({
      aiNanoUsd: 40634250,
      unpricedRequests: 0,
      starterMicro: 45141,
      subscriptionMicro: 0,
      topupMicro: 5000,
    });
    expect(first.next).toBe('z22');
    const second = (await (
      await request('/wallets?after=' + first.next)
    ).json()) as MoneyWalletPage;
    expect(second).toEqual({
      next: null,
      totals: { ...emptyMoneyWallet(), subscriptionMicro: 3500 },
    });
    const emptySales = await report();
    expect(moneyResult(emptySales, first.totals)).toMatchObject({
      profit: -0.04063425,
      margin: null,
    });
    await ledger.settleHold({
      holdId: 'unknown',
      actualMicro: 0,
      metadata: { reason: 'stream_no_usage' },
    });
    const incomplete = await ledger.getMoneyTotals();
    expect(incomplete.unpricedRequests).toBe(1);
    expect(moneyResult(emptySales, incomplete).profit).toBeNull();
  });

  it('uses Stripe balance transactions for fees, refunds and dispute reversals, and retries missing costs', async () => {
    const stripe = createStripeClient('sk_test_local') as unknown as StripeBillingClient;
    ctx.env.STRIPE_CLIENT_OVERRIDE = stripe;
    ctx.sqlite
      .prepare(
        `INSERT INTO payments(id,user_id,stripe_payment_intent_id,kind,amount_cents,
      amount_refunded_cents,credits_micro,status,created_at,updated_at) VALUES ('p',?,'pi','topup',1500,400,10000000,'partially_refunded',0,0)`,
      )
      .run(ownerId);
    const charge = {
      id: 'ch',
      currency: 'usd',
      amount: 1500,
      amount_refunded: 400,
      disputed: true,
      balance_transaction: { currency: 'usd', fee: 74 },
    };
    const chargeLookup = vi
      .spyOn(stripe.paymentIntents, 'retrieve')
      .mockResolvedValueOnce({ latest_charge: null })
      .mockResolvedValue({ latest_charge: charge });
    const refund = (id: string, amount: number, fee: number) => ({
      id,
      amount,
      status: 'succeeded',
      balance_transaction: { currency: 'usd', fee },
    });
    const refunds = vi
      .spyOn(stripe.refunds, 'list')
      .mockResolvedValueOnce({ data: [refund('r1', 250, -3)], has_more: true })
      .mockResolvedValueOnce({ data: [refund('r2', 150, 0)], has_more: false })
      .mockResolvedValue({ data: [refund('r1', 250, -3), refund('r2', 150, 0)], has_more: false });
    vi.spyOn(stripe.disputes, 'list')
      .mockResolvedValueOnce({
        has_more: false,
        data: [
          {
            id: 'd',
            status: 'won',
            balance_transactions: [{ currency: 'usd', amount: -300, fee: 100 }],
          },
        ],
      })
      .mockResolvedValue({
        has_more: false,
        data: [
          {
            id: 'd',
            status: 'won',
            balance_transactions: [
              { currency: 'usd', amount: -300, fee: 100 },
              { currency: 'usd', amount: 300, fee: -100 },
            ],
          },
        ],
      });
    const now = Date.now();
    expect((await request('/fees', 'POST')).status).toBe(200);
    const pending = await report();
    expect(pending.sales.pendingFees).toBe(1);
    expect(moneyResult(pending, emptyMoneyWallet()).profit).toBeNull();
    await reconcileProcessingFees(ctx.env, now + 61000);
    expect((await report()).sales.pendingFees).toBe(1);
    await reconcileProcessingFees(ctx.env, now + 122000);
    await reconcileProcessingFees(ctx.env, now + 183000);
    expect(chargeLookup).toHaveBeenCalledTimes(3);
    expect(refunds.mock.calls[1]?.[0]).toMatchObject({ starting_after: 'r1' });
    const settled = await report();
    expect(settled.sales).toEqual({
      grossCents: 1500,
      refundCents: 400,
      disputedCents: 0,
      processingFeeCents: 71,
      pendingFees: 0,
      otherCurrencyPayments: 0,
    });
    const result = moneyResult(
      {
        ...settled,
        costs: {
          stripeOtherCents: 10,
          fundingCents: 5,
          operatingCents: 60,
          taxCents: 100,
          revision: 1,
        },
      },
      { ...emptyMoneyWallet(), aiNanoUsd: 100000000 },
    );
    expect(result.salesAfterRefunds).toBe(11);
    expect(result.profit).toBeCloseTo(8.44);
    expect(result.margin).toBeCloseTo(0.844);
    ctx.sqlite.prepare("UPDATE payments SET currency='eur' WHERE id='p'").run();
    const foreign = await report();
    expect(foreign.sales.otherCurrencyPayments).toBe(1);
    expect(moneyResult(foreign, emptyMoneyWallet()).profit).toBeNull();
  });
});
