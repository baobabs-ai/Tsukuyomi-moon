// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleWorkerRequest } from '../index';
import { runScheduledMaintenance } from '../maintenance';
import { createStripeClient } from '../stripe-client';
import type {
  BillingSummaryResponse,
  ReferralSummaryDto,
  StripeBillingClient,
  WalletSnapshot,
  WorkerEnv,
} from '../types';
import { apiRequest, createTestEnv, extractSessionCookie } from './harness';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEBHOOK_SECRET = 'whsec_test_wave22_secret_987654321';

describe('Wave 2 PR 2.2 Stripe Subscriptions, Top-Ups, Portal, Webhooks & Referrals', () => {
  let sqlite: DatabaseSync;
  let env: WorkerEnv;
  let mockStripe: {
    client: StripeBillingClient;
    customersCreate: ReturnType<typeof vi.fn>;
    checkoutCreate: ReturnType<typeof vi.fn>;
    checkoutRetrieve: ReturnType<typeof vi.fn>;
    portalCreate: ReturnType<typeof vi.fn>;
    subscriptionsRetrieve: ReturnType<typeof vi.fn>;
    invoicePaymentsList: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    ({ sqlite, env } = createTestEnv());
    env.STRIPE_SECRET_KEY = 'sk_test_wave22';
    env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
    env.STRIPE_PRICE_READER_MONTHLY = 'price_reader_999';
    env.STRIPE_PRICE_PRO_MONTHLY = 'price_pro_1999';
    env.STRIPE_PRICE_TOPUP_5 = 'price_topup_500';
    env.STRIPE_PRICE_TOPUP_15 = 'price_topup_1500';
    env.STRIPE_PRICE_TOPUP_30 = 'price_topup_3000';

    const customersCreate = vi.fn().mockResolvedValue({ id: 'cus_test_1' });
    const checkoutCreate = vi.fn().mockResolvedValue({
      id: 'cs_test_1',
      url: 'https://checkout.stripe.com/c/pay/cs_test_1',
    });
    const checkoutRetrieve = vi.fn();
    const portalCreate = vi.fn().mockResolvedValue({
      url: 'https://billing.stripe.com/p/session/bps_test_1',
    });
    const subscriptionsRetrieve = vi.fn();
    const invoicePaymentsList = vi.fn().mockResolvedValue({ data: [] });

    mockStripe = {
      customersCreate,
      checkoutCreate,
      checkoutRetrieve,
      portalCreate,
      subscriptionsRetrieve,
      invoicePaymentsList,
      client: {
        charges: { retrieve: vi.fn() },
        disputes: { list: vi.fn() },
        paymentIntents: { retrieve: vi.fn() },
        refunds: { list: vi.fn() },
        customers: { create: customersCreate },
        checkout: { sessions: { create: checkoutCreate, retrieve: checkoutRetrieve } },
        billingPortal: { sessions: { create: portalCreate } },
        subscriptions: { retrieve: subscriptionsRetrieve },
        invoicePayments: { list: invoicePaymentsList },
      },
    };
    env.STRIPE_CLIENT_OVERRIDE = mockStripe.client;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sqlite.close();
  });

  async function registerUser(email: string, options: { referralCode?: string; ip?: string } = {}) {
    const res = await handleWorkerRequest(
      apiRequest('/api/auth/register', {
        method: 'POST',
        headers: options.ip ? { 'cf-connecting-ip': options.ip } : undefined,
        body: {
          email,
          password: 'StrongPassword123!',
          ...(options.referralCode ? { referralCode: options.referralCode } : {}),
        },
      }),
      env,
    );
    expect(res.status).toBe(201);
    const json = (await res.json()) as { user: { id: string; email: string } };
    return { cookie: extractSessionCookie(res), userId: json.user.id };
  }

  async function postSignedWebhook(event: Record<string, unknown>, tamperBody = false) {
    const payload = JSON.stringify(event);
    const signer = createStripeClient('sk_test_wave22');
    const sig = await signer.webhooks.generateTestHeaderStringAsync({
      payload,
      secret: WEBHOOK_SECRET,
    });
    const wireBody = tamperBody ? `${payload} ` : payload;
    // Notice: server-to-server Stripe webhook sends NO Origin header (must bypass assertSameOrigin!)
    return handleWorkerRequest(
      new Request('https://app.saltedfishstories.com/api/webhooks/stripe', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': sig,
        },
        body: wireBody,
      }),
      env,
    );
  }

  describe('Billing Summary, Checkout & Portal Routes', () => {
    it('returns summary catalog, creates subscription/top-up checkout sessions, reuses Stripe customer, and redirects active subscribers to Portal', async () => {
      const user = await registerUser('buyer@example.com', { ip: '198.51.100.1' });

      // 1) GET /api/billing/summary returns authoritative catalog, balance, referral code
      const sumRes = await handleWorkerRequest(
        apiRequest('/api/billing/summary', { cookie: user.cookie }),
        env,
      );
      expect(sumRes.status).toBe(200);
      const summary = (await sumRes.json()) as BillingSummaryResponse;
      expect(summary.stripeConfigured).toBe(true);
      expect(summary.hasCustomer).toBe(false);
      expect(summary.plan).toBe('free');
      expect(summary.subscription).toBeNull();
      expect(summary.catalog.plans.map((p) => [p.id, p.monthlyCreditsMicro])).toEqual([
        ['reader', 6_000_000],
        ['pro', 13_000_000],
      ]);
      expect(summary.catalog.topUps.map((t) => [t.id, t.creditsMicro])).toEqual([
        ['topup_5', 3_200_000],
        ['topup_15', 10_000_000],
        ['topup_30', 21_000_000],
      ]);
      expect(summary.referrals.shareUrl).toBe(
        `https://app.saltedfishstories.com/?ref=${summary.referrals.code}`,
      );

      // 2) Portal before customer exists -> 400 NO_BILLING_CUSTOMER
      const noCustPortal = await handleWorkerRequest(
        apiRequest('/api/billing/portal', { method: 'POST', cookie: user.cookie }),
        env,
      );
      expect(noCustPortal.status).toBe(400);
      expect(((await noCustPortal.json()) as { code: string }).code).toBe('NO_BILLING_CUSTOMER');

      // 3) POST /api/billing/checkout/subscription creates Stripe customer + flexible subscription Checkout
      const subCheckout = await handleWorkerRequest(
        apiRequest('/api/billing/checkout/subscription', {
          method: 'POST',
          cookie: user.cookie,
          body: { planId: 'reader' },
        }),
        env,
      );
      expect(subCheckout.status).toBe(200);
      expect(await subCheckout.json()).toEqual({
        url: 'https://checkout.stripe.com/c/pay/cs_test_1',
        portal: false,
      });
      expect(mockStripe.customersCreate).toHaveBeenCalledTimes(1);
      expect(mockStripe.checkoutCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'subscription',
          customer: 'cus_test_1',
          client_reference_id: user.userId,
          allow_promotion_codes: true,
          line_items: [{ price: 'price_reader_999', quantity: 1 }],
          subscription_data: expect.objectContaining({
            billing_mode: { type: 'flexible' },
            metadata: { userId: user.userId, planId: 'reader' },
          }),
        }),
      );

      // 4) POST /api/billing/checkout/topup reuses the SAME Stripe customer (no duplicate customer created!)
      const topupCheckout = await handleWorkerRequest(
        apiRequest('/api/billing/checkout/topup', {
          method: 'POST',
          cookie: user.cookie,
          body: { packId: 'topup_15' },
        }),
        env,
      );
      expect(topupCheckout.status).toBe(200);
      expect(mockStripe.customersCreate).toHaveBeenCalledTimes(1);
      expect(mockStripe.checkoutCreate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mode: 'payment',
          customer: 'cus_test_1',
          client_reference_id: user.userId,
          line_items: [{ price: 'price_topup_1500', quantity: 1 }],
          metadata: { userId: user.userId, packId: 'topup_15' },
          payment_intent_data: { metadata: { userId: user.userId, packId: 'topup_15' } },
        }),
      );

      // 5) POST /api/billing/portal now succeeds using stored customer
      const portalRes = await handleWorkerRequest(
        apiRequest('/api/billing/portal', { method: 'POST', cookie: user.cookie }),
        env,
      );
      expect(portalRes.status).toBe(200);
      expect(await portalRes.json()).toEqual({
        url: 'https://billing.stripe.com/p/session/bps_test_1',
      });

      // 6) Invalid plan/pack -> 400; frozen account -> 403
      expect(
        (
          await handleWorkerRequest(
            apiRequest('/api/billing/checkout/subscription', {
              method: 'POST',
              cookie: user.cookie,
              body: { planId: 'enterprise' },
            }),
            env,
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await handleWorkerRequest(
            apiRequest('/api/billing/checkout/topup', {
              method: 'POST',
              cookie: user.cookie,
              body: { packId: 'topup_999' },
            }),
            env,
          )
        ).status,
      ).toBe(400);

      // 7) Active subscriber hitting checkout/subscription redirects to Customer Portal (`portal: true`)
      const now = Date.now();
      sqlite
        .prepare(
          `INSERT INTO subscriptions (stripe_subscription_id, user_id, stripe_customer_id, plan, price_id, status, current_period_start, current_period_end, cancel_at_period_end, updated_at)
           VALUES (?, ?, ?, 'reader', 'price_reader_999', 'active', ?, ?, 0, ?)`,
        )
        .run('sub_existing_1', user.userId, 'cus_test_1', now, now + 30 * DAY_MS, now);

      const activeRedirect = await handleWorkerRequest(
        apiRequest('/api/billing/checkout/subscription', {
          method: 'POST',
          cookie: user.cookie,
          body: { planId: 'pro' },
        }),
        env,
      );
      expect(activeRedirect.status).toBe(200);
      expect(await activeRedirect.json()).toEqual({
        url: 'https://billing.stripe.com/p/session/bps_test_1',
        portal: true,
      });

      // Frozen user blocked from checkout with 403 ACCOUNT_FROZEN
      await env.CREDIT_LEDGER!.getByName(user.userId).setFrozen(true);
      const frozenCheckout = await handleWorkerRequest(
        apiRequest('/api/billing/checkout/topup', {
          method: 'POST',
          cookie: user.cookie,
          body: { packId: 'topup_5' },
        }),
        env,
      );
      expect(frozenCheckout.status).toBe(403);
      expect(((await frozenCheckout.json()) as { code: string }).code).toBe('ACCOUNT_FROZEN');
    });
  });

  describe('Stripe Webhooks (2026-09-30.endive), Idempotency, Subscriptions, Top-Ups, Refunds & Disputes', () => {
    it('verifies HMAC-SHA256 signatures, rejects tampered payloads (400), and enforces strict replay idempotency across 3x deliveries', async () => {
      const user = await registerUser('webhook@example.com', { ip: '198.51.100.10' });

      // Tampered payload -> 400 INVALID_SIGNATURE
      const tampered = await postSignedWebhook(
        { id: 'evt_bad_1', object: 'event', type: 'checkout.session.completed', data: { object: {} } },
        true,
      );
      expect(tampered.status).toBe(400);

      // Missing signature header -> 400
      const noSig = await handleWorkerRequest(
        new Request('https://app.saltedfishstories.com/api/webhooks/stripe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        env,
      );
      expect(noSig.status).toBe(400);

      // Top-up checkout.session.completed delivered 3 times -> credits strictly ONCE (3_200_000 µ)
      mockStripe.checkoutRetrieve.mockResolvedValue({
        id: 'cs_topup_1',
        mode: 'payment',
        payment_status: 'paid',
        customer: 'cus_topup_1',
        client_reference_id: user.userId,
        amount_total: 500,
        line_items: { data: [{ price: { id: 'price_topup_500' } }] },
        payment_intent: {
          id: 'pi_topup_1',
          latest_charge: 'ch_topup_1',
          payment_method: { card: { fingerprint: 'fp_card_alpha' } },
        },
      });

      const topupEvent = {
        id: 'evt_topup_1',
        object: 'event',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_topup_1',
            mode: 'payment',
            payment_status: 'paid',
            customer: 'cus_topup_1',
            client_reference_id: user.userId,
          },
        },
      };

      for (let i = 0; i < 3; i++) {
        const res = await postSignedWebhook({ ...topupEvent, id: `evt_topup_replay_${i}` });
        expect(res.status).toBe(200);
      }

      const bal = (await (
        await handleWorkerRequest(apiRequest('/api/billing/balance', { cookie: user.cookie }), env)
      ).json()) as WalletSnapshot;
      expect(bal.topupBalanceMicro).toBe(3_200_000);
      expect(bal.starterBalanceMicro).toBe(100_000);
    });

    it('handles full subscription lifecycle: create, renewal (preserves top-up), mid-cycle upgrade (adds delta), payment_failed, and delete', async () => {
      const user = await registerUser('sublife@example.com', { ip: '198.51.100.11' });

      // Seed 3_200_000 topup balance first to verify subscription events NEVER wipe top-up credits
      await env.CREDIT_LEDGER!.getByName(user.userId).grantCredits({
        txId: 'topup:seed',
        kind: 'topup',
        topupDeltaMicro: 3_200_000,
      });

      // 1) checkout.session.completed (mode: subscription) links customer ONLY (grants 0 credits)
      const csSubRes = await postSignedWebhook({
        id: 'evt_cs_sub_1',
        object: 'event',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_sub_1',
            mode: 'subscription',
            customer: 'cus_sub_1',
            client_reference_id: user.userId,
          },
        },
      });
      expect(csSubRes.status).toBe(200);
      expect((await env.CREDIT_LEDGER!.getByName(user.userId).getBalance()).subBalanceMicro).toBe(0);

      // 2) invoice.paid (subscription_create -> Reader 6_000_000 µ) delivered TWICE -> strictly 6_000_000 µ
      const period1Start = Math.floor(Date.now() / 1000);
      const period1End = period1Start + 30 * 24 * 3600;
      mockStripe.subscriptionsRetrieve.mockResolvedValue({
        id: 'sub_life_1',
        customer: 'cus_sub_1',
        status: 'active',
        cancel_at_period_end: false,
        metadata: { userId: user.userId, planId: 'reader' },
        items: {
          data: [
            {
              price: { id: 'price_reader_999' },
              current_period_start: period1Start,
              current_period_end: period1End,
            },
          ],
        },
      });
      mockStripe.invoicePaymentsList.mockResolvedValue({
        data: [
          {
            payment: {
              payment_intent: {
                id: 'pi_sub_create_1',
                latest_charge: 'ch_sub_create_1',
                payment_method: { card: { fingerprint: 'fp_sub_card' } },
              },
            },
          },
        ],
      });

      const invCreateEvent = {
        id: 'evt_inv_create_1',
        object: 'event',
        type: 'invoice.paid',
        data: {
          object: {
            id: 'in_create_1',
            customer: 'cus_sub_1',
            billing_reason: 'subscription_create',
            amount_paid: 999,
            parent: {
              type: 'subscription_details',
              subscription_details: { subscription: 'sub_life_1' },
            },
          },
        },
      };
      expect((await postSignedWebhook(invCreateEvent)).status).toBe(200);
      expect((await postSignedWebhook({ ...invCreateEvent, id: 'evt_inv_create_dup' })).status).toBe(
        200,
      );

      let bal = await env.CREDIT_LEDGER!.getByName(user.userId).getBalance();
      expect(bal.subBalanceMicro).toBe(6_000_000);
      expect(bal.topupBalanceMicro).toBe(3_200_000);

      // Spend 2_000_000 µ from monthly sub (leaving 4_000_000 µ remaining)
      const hold = await env.CREDIT_LEDGER!.getByName(user.userId).reserveHold({
        holdId: 'h-mid-cycle',
        estimatedMicro: 2_000_000,
        model: 'google/gemini-2.5-pro',
        starterEligible: false,
      });
      expect(hold.ok).toBe(true);
      await env.CREDIT_LEDGER!.getByName(user.userId).settleHold({
        holdId: 'h-mid-cycle',
        actualMicro: 2_000_000,
      });
      expect((await env.CREDIT_LEDGER!.getByName(user.userId).getBalance()).subBalanceMicro).toBe(
        4_000_000,
      );

      // 3) Mid-cycle upgrade ($9.99 Reader -> $19.99 Pro): invoice.paid (billing_reason: subscription_update)
      //    adds delta (13M - 6M = 7M) WITHOUT wiping remaining 4M -> 11_000_000 µ!
      mockStripe.subscriptionsRetrieve.mockResolvedValue({
        id: 'sub_life_1',
        customer: 'cus_sub_1',
        status: 'active',
        cancel_at_period_end: false,
        metadata: { userId: user.userId, planId: 'pro' },
        items: {
          data: [
            {
              price: { id: 'price_pro_1999' },
              current_period_start: period1Start,
              current_period_end: period1End,
            },
          ],
        },
      });
      const invUpgradeRes = await postSignedWebhook({
        id: 'evt_inv_upgrade_1',
        object: 'event',
        type: 'invoice.paid',
        data: {
          object: {
            id: 'in_upgrade_1',
            customer: 'cus_sub_1',
            billing_reason: 'subscription_update',
            amount_paid: 1000,
            parent: {
              type: 'subscription_details',
              subscription_details: { subscription: 'sub_life_1' },
            },
          },
        },
      });
      expect(invUpgradeRes.status).toBe(200);
      bal = await env.CREDIT_LEDGER!.getByName(user.userId).getBalance();
      expect(bal.subBalanceMicro).toBe(11_000_000);
      expect(bal.topupBalanceMicro).toBe(3_200_000);

      // 4) Next billing cycle renewal resets sub_balance to 13_000_000 µ while preserving 3_200_000 top-up!
      const period2End = period1End + 30 * 24 * 3600;
      mockStripe.subscriptionsRetrieve.mockResolvedValue({
        id: 'sub_life_1',
        customer: 'cus_sub_1',
        status: 'active',
        cancel_at_period_end: false,
        metadata: { userId: user.userId, planId: 'pro' },
        items: {
          data: [
            {
              price: { id: 'price_pro_1999' },
              current_period_start: period1End,
              current_period_end: period2End,
            },
          ],
        },
      });
      expect(
        (
          await postSignedWebhook({
            id: 'evt_inv_cycle_1',
            object: 'event',
            type: 'invoice.paid',
            data: {
              object: {
                id: 'in_cycle_1',
                customer: 'cus_sub_1',
                billing_reason: 'subscription_cycle',
                amount_paid: 1999,
                parent: {
                  type: 'subscription_details',
                  subscription_details: { subscription: 'sub_life_1' },
                },
              },
            },
          })
        ).status,
      ).toBe(200);
      bal = await env.CREDIT_LEDGER!.getByName(user.userId).getBalance();
      expect(bal.subBalanceMicro).toBe(13_000_000);
      expect(bal.topupBalanceMicro).toBe(3_200_000);

      // 5) invoice.payment_failed marks past_due without revoking already-paid credits
      expect(
        (
          await postSignedWebhook({
            id: 'evt_inv_fail_1',
            object: 'event',
            type: 'invoice.payment_failed',
            data: {
              object: {
                id: 'in_fail_1',
                customer: 'cus_sub_1',
                parent: {
                  type: 'subscription_details',
                  subscription_details: { subscription: 'sub_life_1' },
                },
              },
            },
          })
        ).status,
      ).toBe(200);
      const subAfterFail = sqlite
        .prepare('SELECT status FROM subscriptions WHERE stripe_subscription_id = ?')
        .get('sub_life_1') as { status: string };
      expect(subAfterFail.status).toBe('past_due');
      expect((await env.CREDIT_LEDGER!.getByName(user.userId).getBalance()).subBalanceMicro).toBe(
        13_000_000,
      );

      // 6) customer.subscription.deleted reverts users.plan = 'free' and NEVER touches topup_balance
      expect(
        (
          await postSignedWebhook({
            id: 'evt_sub_del_1',
            object: 'event',
            type: 'customer.subscription.deleted',
            data: { object: { id: 'sub_life_1', customer: 'cus_sub_1', status: 'canceled' } },
          })
        ).status,
      ).toBe(200);
      const userRow = sqlite
        .prepare('SELECT plan FROM users WHERE id = ?')
        .get(user.userId) as { plan: string };
      expect(userRow.plan).toBe('free');
      expect((await env.CREDIT_LEDGER!.getByName(user.userId).getBalance()).topupBalanceMicro).toBe(
        3_200_000,
      );
    });

    it('handles incremental partial & full refunds and dispute freeze / dispute-won restore', async () => {
      const user = await registerUser('refunds@example.com', { ip: '198.51.100.12' });

      // Fulfill $15 top-up (10_000_000 µ)
      mockStripe.checkoutRetrieve.mockResolvedValue({
        id: 'cs_ref_1',
        mode: 'payment',
        payment_status: 'paid',
        customer: 'cus_ref_1',
        client_reference_id: user.userId,
        amount_total: 1500,
        line_items: { data: [{ price: { id: 'price_topup_1500' } }] },
        payment_intent: {
          id: 'pi_ref_1',
          latest_charge: 'ch_ref_1',
          payment_method: { card: { fingerprint: 'fp_ref_card' } },
        },
      });
      expect(
        (
          await postSignedWebhook({
            id: 'evt_cs_ref_1',
            object: 'event',
            type: 'checkout.session.completed',
            data: { object: { id: 'cs_ref_1', mode: 'payment', customer: 'cus_ref_1', client_reference_id: user.userId } },
          })
        ).status,
      ).toBe(200);
      expect((await env.CREDIT_LEDGER!.getByName(user.userId).getBalance()).topupBalanceMicro).toBe(
        10_000_000,
      );

      // Partial refund of $3 (300/1500 = 20% -> 2_000_000 µ clawed back)
      expect(
        (
          await postSignedWebhook({
            id: 'evt_ref_part_1',
            object: 'event',
            type: 'charge.refunded',
            data: {
              object: {
                id: 'ch_ref_1',
                payment_intent: 'pi_ref_1',
                amount: 1500,
                amount_refunded: 300,
              },
            },
          })
        ).status,
      ).toBe(200);
      expect((await env.CREDIT_LEDGER!.getByName(user.userId).getBalance()).topupBalanceMicro).toBe(
        8_000_000,
      );

      // Remaining $12 full refund (delta 1200/1500 = 80% -> 8_000_000 µ clawed back, total 0)
      expect(
        (
          await postSignedWebhook({
            id: 'evt_ref_full_1',
            object: 'event',
            type: 'charge.refunded',
            data: {
              object: {
                id: 'ch_ref_1',
                payment_intent: 'pi_ref_1',
                amount: 1500,
                amount_refunded: 1500,
              },
            },
          })
        ).status,
      ).toBe(200);
      expect((await env.CREDIT_LEDGER!.getByName(user.userId).getBalance()).topupBalanceMicro).toBe(0);

      // Second $5 top-up (3_200_000 µ), then dispute created -> frozen + clawed back; dispute won -> restored + unfrozen
      mockStripe.checkoutRetrieve.mockResolvedValue({
        id: 'cs_disp_1',
        mode: 'payment',
        payment_status: 'paid',
        customer: 'cus_ref_1',
        client_reference_id: user.userId,
        amount_total: 500,
        line_items: { data: [{ price: { id: 'price_topup_500' } }] },
        payment_intent: { id: 'pi_disp_1', latest_charge: 'ch_disp_1' },
      });
      await postSignedWebhook({
        id: 'evt_cs_disp_1',
        object: 'event',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_disp_1', mode: 'payment', customer: 'cus_ref_1', client_reference_id: user.userId } },
      });
      expect((await env.CREDIT_LEDGER!.getByName(user.userId).getBalance()).topupBalanceMicro).toBe(
        3_200_000,
      );

      await postSignedWebhook({
        id: 'evt_disp_created_1',
        object: 'event',
        type: 'charge.dispute.created',
        data: { object: { id: 'dp_1', charge: 'ch_disp_1', payment_intent: 'pi_disp_1', amount: 500 } },
      });
      let bal = await env.CREDIT_LEDGER!.getByName(user.userId).getBalance();
      expect(bal.frozen).toBe(true);
      expect(bal.topupBalanceMicro).toBe(0);

      await postSignedWebhook({
        id: 'evt_disp_won_1',
        object: 'event',
        type: 'charge.dispute.closed',
        data: {
          object: {
            id: 'dp_1',
            charge: 'ch_disp_1',
            payment_intent: 'pi_disp_1',
            status: 'won',
            amount: 500,
          },
        },
      });
      bal = await env.CREDIT_LEDGER!.getByName(user.userId).getBalance();
      expect(bal.frozen).toBe(false);
      expect(bal.topupBalanceMicro).toBe(3_200_000);
    });
  });

  describe('Referral Anti-Farming, 14-Day Vesting & Refund Cancellation', () => {
    it('rejects same card.fingerprint farming, cancels pending referral on refund, and vests qualifying $15 top-up referrals after 14 days', async () => {
      const referrer = await registerUser('referrer@example.com', { ip: '198.51.100.40' });
      const refSummaryRes = await handleWorkerRequest(
        apiRequest('/api/billing/referrals', { cookie: referrer.cookie }),
        env,
      );
      expect(refSummaryRes.status).toBe(200);
      const refCode = ((await refSummaryRes.json()) as ReferralSummaryDto).code;

      // Referrer makes a payment with card fingerprint `fp_shared_card`
      mockStripe.checkoutRetrieve.mockResolvedValueOnce({
        id: 'cs_referrer_own',
        mode: 'payment',
        payment_status: 'paid',
        customer: 'cus_referrer_1',
        client_reference_id: referrer.userId,
        amount_total: 500,
        line_items: { data: [{ price: { id: 'price_topup_500' } }] },
        payment_intent: {
          id: 'pi_referrer_own',
          latest_charge: 'ch_referrer_own',
          payment_method: { card: { fingerprint: 'fp_shared_card' } },
        },
      });
      await postSignedWebhook({
        id: 'evt_referrer_own',
        object: 'event',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_referrer_own', mode: 'payment', customer: 'cus_referrer_1', client_reference_id: referrer.userId } },
      });

      // 1) Alt account signs up with referrer's code and pays with the SAME card fingerprint -> REJECTED!
      const altFarmer = await registerUser('altfarmer@example.com', {
        referralCode: refCode,
        ip: '198.51.100.41',
      });
      mockStripe.checkoutRetrieve.mockResolvedValueOnce({
        id: 'cs_alt_farm',
        mode: 'payment',
        payment_status: 'paid',
        customer: 'cus_alt_1',
        client_reference_id: altFarmer.userId,
        amount_total: 1500,
        line_items: { data: [{ price: { id: 'price_topup_1500' } }] },
        payment_intent: {
          id: 'pi_alt_farm',
          latest_charge: 'ch_alt_farm',
          payment_method: { card: { fingerprint: 'fp_shared_card' } },
        },
      });
      await postSignedWebhook({
        id: 'evt_alt_farm',
        object: 'event',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_alt_farm', mode: 'payment', customer: 'cus_alt_1', client_reference_id: altFarmer.userId } },
      });
      const altRefRow = sqlite
        .prepare('SELECT status FROM referrals WHERE referee_user_id = ?')
        .get(altFarmer.userId) as { status: string };
      expect(altRefRow.status).toBe('rejected');

      // 2) Second referee qualifies ($15 top-up, distinct card), then refunds -> pending referral CANCELLED!
      const refunder = await registerUser('refunder@example.com', {
        referralCode: refCode,
        ip: '198.51.100.42',
      });
      mockStripe.checkoutRetrieve.mockResolvedValueOnce({
        id: 'cs_refunder',
        mode: 'payment',
        payment_status: 'paid',
        customer: 'cus_refunder',
        client_reference_id: refunder.userId,
        amount_total: 1500,
        line_items: { data: [{ price: { id: 'price_topup_1500' } }] },
        payment_intent: {
          id: 'pi_refunder',
          latest_charge: 'ch_refunder',
          payment_method: { card: { fingerprint: 'fp_refunder_card' } },
        },
      });
      await postSignedWebhook({
        id: 'evt_refunder_pay',
        object: 'event',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_refunder', mode: 'payment', customer: 'cus_refunder', client_reference_id: refunder.userId } },
      });
      expect(
        (
          sqlite
            .prepare('SELECT status FROM referrals WHERE referee_user_id = ?')
            .get(refunder.userId) as { status: string }
        ).status,
      ).toBe('pending_vesting');

      await postSignedWebhook({
        id: 'evt_refunder_refund',
        object: 'event',
        type: 'charge.refunded',
        data: { object: { id: 'ch_refunder', payment_intent: 'pi_refunder', amount: 1500, amount_refunded: 1500 } },
      });
      expect(
        (
          sqlite
            .prepare('SELECT status FROM referrals WHERE referee_user_id = ?')
            .get(refunder.userId) as { status: string }
        ).status,
      ).toBe('cancelled');

      // 3) Third genuine friend pays $15 with distinct card -> pending_vesting -> vests after 14 days via maintenance!
      const friend = await registerUser('goodfriend@example.com', {
        referralCode: refCode,
        ip: '198.51.100.43',
      });
      mockStripe.checkoutRetrieve.mockResolvedValueOnce({
        id: 'cs_friend',
        mode: 'payment',
        payment_status: 'paid',
        customer: 'cus_friend',
        client_reference_id: friend.userId,
        amount_total: 1500,
        line_items: { data: [{ price: { id: 'price_topup_1500' } }] },
        payment_intent: {
          id: 'pi_friend',
          latest_charge: 'ch_friend',
          payment_method: { card: { fingerprint: 'fp_friend_card' } },
        },
      });
      await postSignedWebhook({
        id: 'evt_friend_pay',
        object: 'event',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_friend', mode: 'payment', customer: 'cus_friend', client_reference_id: friend.userId } },
      });

      // Before 14 days: maintenance does NOT vest early
      const earlyMaint = await runScheduledMaintenance(env, Date.now() + 5 * DAY_MS);
      expect(earlyMaint.referralsVested).toBe(0);

      // After 14 days: maintenance vests referrer (+1_500_000 µ) AND referee (+750_000 µ) into topup_balance!
      const vestedMaint = await runScheduledMaintenance(env, Date.now() + 15 * DAY_MS);
      expect(vestedMaint.referralsVested).toBe(1);

      const referrerBal = await env.CREDIT_LEDGER!.getByName(referrer.userId).getBalance();
      // 3_200_000 (own $5 top-up) + 1_500_000 (referrer bonus) = 4_700_000 µ
      expect(referrerBal.topupBalanceMicro).toBe(4_700_000);

      const friendBal = await env.CREDIT_LEDGER!.getByName(friend.userId).getBalance();
      // 10_000_000 ($15 top-up) + 750_000 (referee bonus) = 10_750_000 µ
      expect(friendBal.topupBalanceMicro).toBe(10_750_000);

      // Running maintenance again is idempotent (0 newly vested)
      expect((await runScheduledMaintenance(env, Date.now() + 16 * DAY_MS)).referralsVested).toBe(0);

      // Summary masks referee emails and reflects accurate counts
      const afterSum = (await (
        await handleWorkerRequest(apiRequest('/api/billing/referrals', { cookie: referrer.cookie }), env)
      ).json()) as ReferralSummaryDto;
      expect(afterSum.counts.granted).toBe(1);
      expect(afterSum.totalEarnedMicro).toBe(1_500_000);
      expect(afterSum.referrals.every((r) => !r.maskedEmail.includes('goodfriend'))).toBe(true);
      expect(afterSum.referrals.some((r) => r.maskedEmail === 'g***@example.com')).toBe(true);
    });

    it.each([
      ['reader', 999],
      ['pro', 1999],
    ] as const)(
      'qualifies the first paid %s invoice after smaller top-ups',
      async (plan, amount) => {
        const owner = await registerUser('invite@example.com', { ip: '198.51.100.11' });
        const { code } = (await (
          await handleWorkerRequest(
            apiRequest('/api/billing/referrals', { cookie: owner.cookie }),
            env,
          )
        ).json()) as ReferralSummaryDto;
        const buyer = await registerUser('reader@example.com', {
          referralCode: code,
          ip: '198.51.100.12',
        });
        const status = () =>
          sqlite.prepare('SELECT status FROM referrals WHERE referee_user_id = ?').get(buyer.userId)
            ?.status;
        for (const [index, paid, price, tax] of [
          [1, 500, 500, 0],
          [2, 500, 500, 0],
          [3, 1500, 1500, 1],
        ]) {
          const session = {
            id: 'cs_' + index,
            mode: 'payment',
            customer: 'cus_friend',
            client_reference_id: buyer.userId,
            payment_status: 'paid',
            currency: 'usd',
            amount_total: paid,
            total_details: { amount_tax: tax },
            line_items: { data: [{ price: { id: 'price_topup_' + price } }] },
          };
          mockStripe.checkoutRetrieve.mockResolvedValueOnce(session);
          expect(
            (
              await postSignedWebhook({
                id: 'evt_cs_' + index,
                object: 'event',
                type: 'checkout.session.completed',
                data: { object: session },
              })
            ).status,
          ).toBe(200);
          expect(status()).toBe('signed_up');
        }
        const start = Math.floor(Date.now() / 1000);
        mockStripe.subscriptionsRetrieve.mockResolvedValue({
          id: 'sub_offer',
          customer: 'cus_friend',
          status: 'active',
          metadata: { userId: buyer.userId },
          items: {
            data: [
              {
                price: { id: 'price_' + plan + '_' + amount },
                current_period_start: start,
                current_period_end: start + 2592000,
              },
            ],
          },
        });
        for (const paid of [0, amount]) {
          const invoice = {
            id: 'in_' + paid,
            customer: 'cus_friend',
            billing_reason: 'subscription_cycle',
            amount_paid: paid,
            parent: {
              type: 'subscription_details',
              subscription_details: { subscription: 'sub_offer' },
            },
          };
          expect(
            (
              await postSignedWebhook({
                id: 'evt_in_' + paid,
                object: 'event',
                type: 'invoice.paid',
                data: { object: invoice },
              })
            ).status,
          ).toBe(200);
          expect(status()).toBe(paid ? 'pending_vesting' : 'signed_up');
        }
      },
    );

    it('handles customer.subscription.updated, radar.early_fraud_warning.created, invoicePayments refund resolution, and <$5 non-qualifying referral', async () => {
      const referrer = await registerUser('ref-edge@example.com', { ip: '198.51.100.60' });
      const refCode = (
        (await (
          await handleWorkerRequest(apiRequest('/api/billing/referrals', { cookie: referrer.cookie }), env)
        ).json()) as ReferralSummaryDto
      ).code;
      const smallBuyer = await registerUser('small-buyer@example.com', {
        referralCode: refCode,
        ip: '198.51.100.61',
      });

      // <$5 payment ($3.00) must NOT qualify referral
      mockStripe.checkoutRetrieve.mockResolvedValueOnce({
        id: 'cs_small_300',
        mode: 'payment',
        payment_status: 'paid',
        customer: 'cus_small_1',
        client_reference_id: smallBuyer.userId,
        amount_total: 300,
        line_items: { data: [{ price: { id: 'price_topup_500' } }] },
        payment_intent: { id: 'pi_small_300', latest_charge: 'ch_small_300' },
      });
      expect(
        (
          await postSignedWebhook({
            id: 'evt_small_300',
            object: 'event',
            type: 'checkout.session.completed',
            data: {
              object: {
                id: 'cs_small_300',
                mode: 'payment',
                customer: 'cus_small_1',
                client_reference_id: smallBuyer.userId,
              },
            },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          sqlite
            .prepare('SELECT status FROM referrals WHERE referee_user_id = ?')
            .get(smallBuyer.userId) as { status: string }
        ).status,
      ).toBe('signed_up');

      // customer.subscription.updated re-fetches subscription and syncs cancel_at_period_end + plan
      const nowSec = Math.floor(Date.now() / 1000);
      mockStripe.subscriptionsRetrieve.mockResolvedValueOnce({
        id: 'sub_upd_1',
        customer: 'cus_small_1',
        status: 'active',
        cancel_at_period_end: true,
        metadata: { userId: smallBuyer.userId, planId: 'pro' },
        items: {
          data: [
            {
              price: { id: 'price_pro_1999' },
              current_period_start: nowSec,
              current_period_end: nowSec + 30 * 24 * 3600,
            },
          ],
        },
      });
      expect(
        (
          await postSignedWebhook({
            id: 'evt_sub_upd_1',
            object: 'event',
            type: 'customer.subscription.updated',
            data: { object: { id: 'sub_upd_1' } },
          })
        ).status,
      ).toBe(200);
      const syncedSub = sqlite
        .prepare('SELECT plan, cancel_at_period_end FROM subscriptions WHERE stripe_subscription_id = ?')
        .get('sub_upd_1') as { plan: string; cancel_at_period_end: number };
      expect(syncedSub).toEqual({ plan: 'pro', cancel_at_period_end: 1 });

      // Refund on a subscription invoice resolved via stripe.invoicePayments.list
      sqlite
        .prepare(
          `INSERT INTO payments (id, user_id, stripe_invoice_id, kind, amount_cents, amount_refunded_cents, credits_micro, status, created_at, updated_at)
           VALUES ('inv:in_lookup_1', ?, 'in_lookup_1', 'subscription', 999, 0, 6000000, 'paid', ?, ?)`,
        )
        .run(smallBuyer.userId, Date.now(), Date.now());
      await env.CREDIT_LEDGER!.getByName(smallBuyer.userId).grantCredits({
        txId: 'stripe_inv:in_lookup_1',
        kind: 'sub_grant',
        subSetMicro: 6_000_000,
        subExpiresAt: Date.now() + 30 * DAY_MS,
      });
      mockStripe.invoicePaymentsList.mockResolvedValueOnce({
        data: [{ invoice: 'in_lookup_1' }],
      });
      expect(
        (
          await postSignedWebhook({
            id: 'evt_ref_inv_lookup',
            object: 'event',
            type: 'charge.refunded',
            data: {
              object: {
                id: 'ch_unknown_to_d1',
                payment_intent: 'pi_resolves_to_inv',
                amount: 999,
                amount_refunded: 999,
              },
            },
          })
        ).status,
      ).toBe(200);
      expect(
        (await env.CREDIT_LEDGER!.getByName(smallBuyer.userId).getBalance()).subBalanceMicro,
      ).toBe(0);

      // radar.early_fraud_warning.created freezes account and claws back payment credits
      expect(
        (
          await postSignedWebhook({
            id: 'evt_efw_1',
            object: 'event',
            type: 'radar.early_fraud_warning.created',
            data: {
              object: { id: 'issfr_1', charge: 'ch_small_300', payment_intent: 'pi_small_300' },
            },
          })
        ).status,
      ).toBe(200);
      const afterFraud = await env.CREDIT_LEDGER!.getByName(smallBuyer.userId).getBalance();
      expect(afterFraud.frozen).toBe(true);
      expect(afterFraud.topupBalanceMicro).toBe(0);
    });

    it('handles out-of-order subscription.updated before invoice.paid, invoicePayments expand, dispute dedup + won topup restore + multi-dispute freeze, refund retry, and 1 MiB webhook cap', async () => {
      const user = await registerUser('audit-stripe@example.com', { ip: '198.51.100.70' });
      const nowSec = Math.floor(Date.now() / 1000);
      const periodEndSec = nowSec + 30 * 24 * 3600;

      // 1) Initial Reader subscription via invoice.paid -> verify `expand` passed to invoicePayments.list
      mockStripe.subscriptionsRetrieve.mockResolvedValue({
        id: 'sub_ooo_1',
        customer: 'cus_ooo_1',
        status: 'active',
        cancel_at_period_end: false,
        metadata: { userId: user.userId, planId: 'reader' },
        items: {
          data: [
            {
              price: { id: 'price_reader_999' },
              current_period_start: nowSec,
              current_period_end: periodEndSec,
            },
          ],
        },
      });
      mockStripe.invoicePaymentsList.mockResolvedValueOnce({
        data: [
          {
            payment: {
              payment_intent: {
                id: 'pi_ooo_reader',
                latest_charge: 'ch_ooo_reader',
                payment_method: { card: { fingerprint: 'fp_ooo_card' } },
              },
            },
          },
        ],
      });
      expect(
        (
          await postSignedWebhook({
            id: 'evt_ooo_create',
            object: 'event',
            type: 'invoice.paid',
            data: {
              object: {
                id: 'in_ooo_create',
                customer: 'cus_ooo_1',
                billing_reason: 'subscription_create',
                amount_paid: 999,
                parent: {
                  type: 'subscription_details',
                  subscription_details: { subscription: 'sub_ooo_1' },
                },
              },
            },
          })
        ).status,
      ).toBe(200);
      // Finding #2: invoicePayments.list MUST expand payment_intent.payment_method & charge
      expect(mockStripe.invoicePaymentsList).toHaveBeenCalledWith(
        expect.objectContaining({
          invoice: 'in_ooo_create',
          status: 'paid',
          expand: ['data.payment.payment_intent.payment_method', 'data.payment.charge'],
        }),
      );
      expect((await env.CREDIT_LEDGER!.getByName(user.userId).getBalance()).subBalanceMicro).toBe(
        6_000_000,
      );

      // 2) Finding #3: Out-of-order `customer.subscription.updated` (Pro) arrives BEFORE `invoice.paid`
      mockStripe.subscriptionsRetrieve.mockResolvedValue({
        id: 'sub_ooo_1',
        customer: 'cus_ooo_1',
        status: 'active',
        cancel_at_period_end: false,
        metadata: { userId: user.userId, planId: 'pro' },
        items: {
          data: [
            {
              price: { id: 'price_pro_1999' },
              current_period_start: nowSec,
              current_period_end: periodEndSec,
            },
          ],
        },
      });
      expect(
        (
          await postSignedWebhook({
            id: 'evt_ooo_sub_upd',
            object: 'event',
            type: 'customer.subscription.updated',
            data: { object: { id: 'sub_ooo_1' } },
          })
        ).status,
      ).toBe(200);

      // Simulate transient DO failure on first `invoice.paid` delivery, then Stripe retry succeeds!
      const userLedger = env.CREDIT_LEDGER!.getByName(user.userId);
      const grantSpy = vi
        .spyOn(userLedger, 'grantCredits')
        .mockRejectedValueOnce(new Error('transient DO timeout'));
      const upgradeInvoice = {
        id: 'evt_ooo_inv_upgrade_1',
        object: 'event',
        type: 'invoice.paid',
        data: {
          object: {
            id: 'in_ooo_upgrade',
            customer: 'cus_ooo_1',
            billing_reason: 'subscription_update',
            amount_paid: 1000,
            parent: {
              type: 'subscription_details',
              subscription_details: { subscription: 'sub_ooo_1' },
            },
          },
        },
      };
      expect((await postSignedWebhook(upgradeInvoice)).status).toBe(500);
      grantSpy.mockRestore();

      // Retry after transient failure MUST STILL grant the full 7_000_000 µ delta!
      expect((await postSignedWebhook({ ...upgradeInvoice, id: 'evt_ooo_inv_upgrade_retry' })).status).toBe(
        200,
      );
      expect((await userLedger.getBalance()).subBalanceMicro).toBe(13_000_000);

      // 3) Finding #4: Fraud warning + dispute created on SAME subscription payment = strictly 1x clawback,
      //    and winning dispute 60 days later (after sub expired!) restores to topup_balance cleanly!
      await postSignedWebhook({
        id: 'evt_ooo_efw',
        object: 'event',
        type: 'radar.early_fraud_warning.created',
        data: { object: { id: 'issfr_ooo_1', charge: 'ch_ooo_reader', payment_intent: 'pi_ooo_reader' } },
      });
      await postSignedWebhook({
        id: 'evt_ooo_disp',
        object: 'event',
        type: 'charge.dispute.created',
        data: { object: { id: 'dp_ooo_1', charge: 'ch_ooo_reader', payment_intent: 'pi_ooo_reader' } },
      });
      // Clawed back 6_000_000 ONCE (13M - 6M = 7M), NOT twice (would have been 1M)!
      let bal = await userLedger.getBalance();
      expect(bal.frozen).toBe(true);
      expect(bal.subBalanceMicro).toBe(7_000_000);

      // Add a 2nd disputed top-up payment to verify winning dispute #1 does NOT prematurely unfreeze!
      mockStripe.checkoutRetrieve.mockResolvedValueOnce({
        id: 'cs_ooo_topup2',
        mode: 'payment',
        payment_status: 'paid',
        customer: 'cus_ooo_1',
        client_reference_id: user.userId,
        amount_total: 500,
        line_items: { data: [{ price: { id: 'price_topup_500' } }] },
        payment_intent: { id: 'pi_ooo_topup2', latest_charge: 'ch_ooo_topup2' },
      });
      await postSignedWebhook({
        id: 'evt_ooo_cs2',
        object: 'event',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_ooo_topup2', mode: 'payment', customer: 'cus_ooo_1', client_reference_id: user.userId } },
      });
      await postSignedWebhook({
        id: 'evt_ooo_disp2',
        object: 'event',
        type: 'charge.dispute.created',
        data: { object: { id: 'dp_ooo_2', charge: 'ch_ooo_topup2', payment_intent: 'pi_ooo_topup2' } },
      });

      // Win dispute #1 (60 days later, after sub_expires_at has expired!):
      // restored to non-expiring topup_balance (6_000_000), AND stays frozen because dp_ooo_2 is still disputed!
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * DAY_MS);
      await postSignedWebhook({
        id: 'evt_ooo_disp1_won',
        object: 'event',
        type: 'charge.dispute.closed',
        data: {
          object: {
            id: 'dp_ooo_1',
            charge: 'ch_ooo_reader',
            payment_intent: 'pi_ooo_reader',
            status: 'won',
          },
        },
      });
      bal = await userLedger.getBalance(Date.now());
      expect(bal.subBalanceMicro).toBe(0); // monthly sub expired
      expect(bal.topupBalanceMicro).toBe(6_000_000); // won dispute preserved in non-expiring topup!
      expect(bal.frozen).toBe(true); // STILL frozen while 2nd payment is disputed!

      // Win dispute #2 -> restores 3_200_000 and NOW unfreezes cleanly!
      await postSignedWebhook({
        id: 'evt_ooo_disp2_won',
        object: 'event',
        type: 'charge.dispute.closed',
        data: {
          object: {
            id: 'dp_ooo_2',
            charge: 'ch_ooo_topup2',
            payment_intent: 'pi_ooo_topup2',
            status: 'won',
          },
        },
      });
      bal = await userLedger.getBalance(Date.now());
      expect(bal.topupBalanceMicro).toBe(9_200_000);
      expect(bal.frozen).toBe(false);
      vi.restoreAllMocks();

      // 4) Finding #5a: Transient DO failure during refund lets Stripe retry without losing delta
      const clawSpy = vi
        .spyOn(userLedger, 'clawbackCredits')
        .mockRejectedValueOnce(new Error('DO hiccup'));
      const refundEvent = {
        id: 'evt_ooo_refund_retry',
        object: 'event',
        type: 'charge.refunded',
        data: {
          object: { id: 'ch_ooo_topup2', payment_intent: 'pi_ooo_topup2', amount: 500, amount_refunded: 500 },
        },
      };
      expect((await postSignedWebhook(refundEvent)).status).toBe(500);
      clawSpy.mockRestore();
      expect((await postSignedWebhook({ ...refundEvent, id: 'evt_ooo_refund_retry_2' })).status).toBe(
        200,
      );
      expect((await userLedger.getBalance(Date.now() + 60 * DAY_MS)).topupBalanceMicro).toBe(
        6_000_000,
      );

      // 5) Finding #5b: Oversized (> 1 MiB) webhook body rejected with 413 PAYLOAD_TOO_LARGE
      const hugeBody = 'x'.repeat(1024 * 1024 + 64);
      const bigRes = await handleWorkerRequest(
        new Request('https://app.saltedfishstories.com/api/webhooks/stripe', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=abc' },
          body: hugeBody,
        }),
        env,
      );
      expect(bigRes.status).toBe(413);
      expect(((await bigRes.json()) as { code: string }).code).toBe('PAYLOAD_TOO_LARGE');
    });
  });
});
