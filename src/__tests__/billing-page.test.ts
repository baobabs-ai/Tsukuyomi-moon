import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import PrimeVue from 'primevue/config';
import messages from '../i18n';
import {
  BillingService,
  formatUsdFromCents,
  type BillingSummaryDto,
} from 'src/services/billing-service';
import {
  billingRuntime,
  injectBillingPage,
  provideBillingPage,
} from 'src/composables/billing/useBillingPage';
import { useAuthStore } from 'src/stores/auth';
import { useCreditsStore } from 'src/stores/credits';
import BillingBalanceCards from 'src/components/billing/BillingBalanceCards.vue';
import BillingPlansSection from 'src/components/billing/BillingPlansSection.vue';
import BillingTopUpSection from 'src/components/billing/BillingTopUpSection.vue';
import routes from 'src/router/routes';

const toastMock = { add: vi.fn() };
vi.mock('src/composables/useToastHistory', () => ({
  useToastWithHistory: () => toastMock,
}));

const sampleSummary: BillingSummaryDto = {
  balance: {
    subBalanceMicro: 6_000_000,
    subExpiresAt: 1_800_000_000_000,
    topupBalanceMicro: 3_200_000,
    starterBalanceMicro: 100_000,
    activeHoldsMicro: 0,
    availableForStandardMicro: 9_200_000,
    availableForStarterModelsMicro: 9_300_000,
    frozen: false,
    trialClaimedAt: 1_700_000_000_000,
    referralCode: 'FISH2026',
  },
  plan: 'reader',
  stripeConfigured: true,
  hasCustomer: true,
  subscription: {
    stripeSubscriptionId: 'sub_123',
    plan: 'reader',
    status: 'active',
    currentPeriodStart: 1_790_000_000_000,
    currentPeriodEnd: 1_800_000_000_000,
    cancelAtPeriodEnd: false,
  },
  catalog: {
    plans: [
      {
        id: 'reader',
        name: 'Reader',
        priceCents: 999,
        currency: 'usd',
        interval: 'month',
        monthlyCreditsMicro: 6_000_000,
        storageQuotaBytes: 262_144_000,
        configured: true,
      },
      {
        id: 'pro',
        name: 'Pro',
        priceCents: 1999,
        currency: 'usd',
        interval: 'month',
        monthlyCreditsMicro: 13_000_000,
        storageQuotaBytes: 1_073_741_824,
        configured: true,
      },
    ],
    topUps: [
      {
        id: 'topup_5',
        name: '$5 Top-Up',
        priceCents: 500,
        currency: 'usd',
        creditsMicro: 3_200_000,
        bonusPercent: 0,
        configured: true,
      },
      {
        id: 'topup_15',
        name: '$15 Top-Up',
        priceCents: 1500,
        currency: 'usd',
        creditsMicro: 10_000_000,
        bonusPercent: 4,
        configured: true,
      },
      {
        id: 'topup_30',
        name: '$30 Top-Up',
        priceCents: 3000,
        currency: 'usd',
        creditsMicro: 21_000_000,
        bonusPercent: 9,
        configured: true,
      },
    ],
  },
  referrals: {
    code: 'FISH2026',
    shareUrl: 'https://app.saltedfishstories.com/?ref=FISH2026',
    referrerRewardMicro: 1_500_000,
    refereeRewardMicro: 750_000,
    vestingDays: 14,
    minQualifyingPaymentCents: 1500,
    counts: { signedUp: 2, pendingVesting: 1, granted: 3 },
    totalEarnedMicro: 4_500_000,
    referrals: [
      {
        id: 'ref-1',
        maskedEmail: 'a***@example.com',
        status: 'pending_vesting',
        referrerRewardMicro: 1_500_000,
        refereeRewardMicro: 750_000,
        vestsAt: 1_750_000_000_000,
        grantedAt: null,
        createdAt: 1_740_000_000_000,
      },
    ],
  },
};

let app: App | undefined;

async function flush() {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

describe('BillingService, useBillingPage & /billing route', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    toastMock.add.mockClear();
  });

  afterEach(() => {
    app?.unmount();
    app = undefined;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  async function mountBillingHarness(options: { authenticated: boolean; initialPath?: string }) {
    const pinia = createPinia();
    setActivePinia(pinia);
    const authStore = useAuthStore(pinia);
    const creditsStore = useCreditsStore(pinia);
    authStore.checked = true;
    authStore.backendAvailable = true;
    authStore.user = options.authenticated
      ? {
          id: 'user-1',
          email: 'reader@example.com',
          displayName: 'Reader',
          plan: 'reader',
          createdAt: 1_700_000_000_000,
        }
      : null;

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { render: () => null } },
        { path: '/billing', component: { render: () => null } },
      ],
    });
    await router.push(options.initialPath ?? '/billing');
    await router.isReady();

    let capturedCtx!: ReturnType<typeof provideBillingPage>;
    const Child = defineComponent({
      setup() {
        capturedCtx = injectBillingPage();
        return () => h('div');
      },
    });
    const Parent = defineComponent({
      setup() {
        provideBillingPage();
        return () => h(Child);
      },
    });

    app = createApp(Parent);
    app
      .use(pinia)
      .use(createI18n({ legacy: false, locale: 'en-US', messages }))
      .use(router)
      .use(PrimeVue)
      .mount(document.body.appendChild(document.createElement('div')));
    await flush();

    return { ctx: capturedCtx, authStore, creditsStore, router };
  }

  it('formats USD cents cleanly ($5, $9.99, $19.99) and calls BillingService checkout/portal endpoints', async () => {
    expect(formatUsdFromCents(500)).toBe('$5');
    expect(formatUsdFromCents(999)).toBe('$9.99');
    expect(formatUsdFromCents(1999)).toBe('$19.99');

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleSummary), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ url: 'https://checkout.stripe.com/sub', portal: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ url: 'https://checkout.stripe.com/topup' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ url: 'https://billing.stripe.com/portal' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    expect(await BillingService.getSummary()).toEqual(sampleSummary);
    expect(await BillingService.createSubscriptionCheckout('pro')).toEqual({
      url: 'https://checkout.stripe.com/sub',
      portal: false,
    });
    expect(await BillingService.createTopUpCheckout('topup_15')).toEqual({
      url: 'https://checkout.stripe.com/topup',
    });
    expect(await BillingService.createPortalSession()).toEqual({
      url: 'https://billing.stripe.com/portal',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it('loads summary + ledger, syncs credits store, handles checkout/portal redirects, referral copy, and ledger pagination', async () => {
    vi.spyOn(BillingService, 'getSummary').mockResolvedValue(sampleSummary);
    const ledgerSpy = vi
      .spyOn(BillingService, 'getLedger')
      .mockImplementation((limit = 20, offset = 0) =>
        Promise.resolve({
          entries: Array.from({ length: offset === 0 ? 20 : 5 }, (_, i) => ({
            txId: `tx-${offset + i}`,
            kind: i === 0 ? 'sub_grant' : 'usage',
            starterDeltaMicro: 0,
            subDeltaMicro: i === 0 ? 6_000_000 : -15_000,
            topupDeltaMicro: 0,
            totalDeltaMicro: i === 0 ? 6_000_000 : -15_000,
            metadata: {},
            createdAt: 1_750_000_000_000 - i * 1000,
          })),
          total: 25,
          limit,
          offset,
        }),
      );
    const redirectSpy = vi.spyOn(billingRuntime, 'redirect').mockImplementation(() => undefined);
    vi.spyOn(BillingService, 'createSubscriptionCheckout').mockResolvedValue({
      url: 'https://checkout.stripe.com/pro',
      portal: false,
    });
    vi.spyOn(BillingService, 'createTopUpCheckout').mockResolvedValue({
      url: 'https://checkout.stripe.com/topup5',
    });
    vi.spyOn(BillingService, 'createPortalSession').mockResolvedValue({
      url: 'https://billing.stripe.com/p',
    });

    const { ctx, creditsStore } = await mountBillingHarness({ authenticated: true });

    expect(ctx.summary.value?.plan).toBe('reader');
    expect(creditsStore.totalAvailableCredits).toBe(9300);
    expect(ctx.hasPrevLedger.value).toBe(false);
    expect(ctx.hasMoreLedger.value).toBe(true);

    // Pagination forward & back
    await ctx.nextLedgerPage();
    expect(ledgerSpy).toHaveBeenLastCalledWith(20, 20);
    expect(ctx.hasPrevLedger.value).toBe(true);
    expect(ctx.hasMoreLedger.value).toBe(false);

    await ctx.prevLedgerPage();
    expect(ledgerSpy).toHaveBeenLastCalledWith(20, 0);

    // Checkout & portal redirects
    await ctx.subscribe('pro');
    expect(redirectSpy).toHaveBeenLastCalledWith('https://checkout.stripe.com/pro');
    await ctx.buyTopUp('topup_5');
    expect(redirectSpy).toHaveBeenLastCalledWith('https://checkout.stripe.com/topup5');
    await ctx.openPortal();
    expect(redirectSpy).toHaveBeenLastCalledWith('https://billing.stripe.com/p');

    // Referral copy
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    await ctx.copyReferralLink();
    expect(writeText).toHaveBeenCalledWith('https://app.saltedfishstories.com/?ref=FISH2026');
    expect(toastMock.add).toHaveBeenCalledWith(expect.objectContaining({ severity: 'success' }));
  });

  it('handles ?checkout=success query param by showing toast, refreshing session, and cleaning URL', async () => {
    vi.spyOn(BillingService, 'getSummary').mockResolvedValue(sampleSummary);
    vi.spyOn(BillingService, 'getLedger').mockResolvedValue({
      entries: [],
      total: 0,
      limit: 20,
      offset: 0,
    });
    const { router } = await mountBillingHarness({
      authenticated: true,
      initialPath: '/billing?checkout=success&kind=topup',
    });

    await vi.waitFor(() => {
      expect(router.currentRoute.value.query.checkout).toBeUndefined();
    });
    expect(toastMock.add).toHaveBeenCalledWith(expect.objectContaining({ severity: 'success' }));
  });

  it('does not call billing APIs when visitor is signed out and registers /billing route', async () => {
    const summarySpy = vi.spyOn(BillingService, 'getSummary');
    await mountBillingHarness({ authenticated: false });
    expect(summarySpy).not.toHaveBeenCalled();

    const children = routes[0]?.children ?? [];
    expect(children.some((entry) => entry.path === 'billing')).toBe(true);
  });

  it('shows "No active monthly plan" instead of a past reset date when subscription is canceled', async () => {
    const canceledSummary: BillingSummaryDto = {
      ...sampleSummary,
      plan: 'free',
      balance: {
        ...sampleSummary.balance,
        subBalanceMicro: 0,
        subExpiresAt: 1_700_000_000_000,
      },
      subscription: {
        stripeSubscriptionId: 'sub_old',
        plan: 'reader',
        status: 'canceled',
        currentPeriodStart: 1_690_000_000_000,
        currentPeriodEnd: 1_700_000_000_000,
        cancelAtPeriodEnd: false,
      },
    };

    app = createApp({
      setup: () => () => h(BillingBalanceCards, { summary: canceledSummary, busyAction: null }),
    });
    app
      .use(createPinia())
      .use(createI18n({ legacy: false, locale: 'en-US', messages }))
      .use(PrimeVue)
      .mount(document.body.appendChild(document.createElement('div')));
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('No active monthly plan');
    expect(text).not.toContain('Resets');
  });

  it('displays exact credit amounts without chapter-per-credit estimates across balance, plans, and top-ups', async () => {
    app = createApp({
      setup: () => () =>
        h('div', [
          h(BillingBalanceCards, { summary: sampleSummary, busyAction: null }),
          h(BillingPlansSection, {
            summary: sampleSummary,
            currentPlan: 'reader',
            busyAction: null,
          }),
          h(BillingTopUpSection, { summary: sampleSummary, busyAction: null }),
        ]),
    });
    app
      .use(createPinia())
      .use(createI18n({ legacy: false, locale: 'en-US', messages }))
      .use(PrimeVue)
      .mount(document.body.appendChild(document.createElement('div')));
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('9,300 credits available');
    expect(text).toContain('6,000 monthly credits');
    expect(text).toContain('13,000 monthly credits');
    expect(text).toContain('3,200 cr');
    expect(text).toContain('10,000 cr');
    expect(text).toContain('21,000 cr');
    expect(text).not.toContain('~');
    expect(text).not.toMatch(/chapter/i);
  });
});
