import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import PrimeVue from 'primevue/config';
import messages from '../i18n';
import { useAuthStore } from 'src/stores/auth';
import { useCreditsStore } from 'src/stores/credits';
import CreditsPill from 'src/components/billing/CreditsPill.vue';
import InsufficientCreditsDialog from 'src/components/billing/InsufficientCreditsDialog.vue';

let app: App | undefined;

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

describe('CreditsPill & InsufficientCreditsDialog UI', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
  });

  afterEach(() => {
    app?.unmount();
    app = undefined;
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders live credits pill only when authenticated with wallet snapshot', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const authStore = useAuthStore(pinia);
    const creditsStore = useCreditsStore(pinia);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
    });
    await router.push('/');

    app = createApp({ setup: () => () => h(CreditsPill) });
    app
      .use(pinia)
      .use(createI18n({ legacy: false, locale: 'en-US', messages }))
      .use(router)
      .use(PrimeVue)
      .mount(document.body.appendChild(document.createElement('div')));
    await flush();

    // Hidden while signed out
    expect(document.querySelector('button.credits-pill')).toBeNull();

    // Visible once signed in with starter credits
    authStore.user = {
      id: 'u-1',
      email: 'a@example.com',
      displayName: 'Alice',
      plan: 'free',
      createdAt: 1_700_000_000_000,
    };
    creditsStore.applyWalletSnapshot({
      subBalanceMicro: 0,
      subExpiresAt: 0,
      topupBalanceMicro: 0,
      starterBalanceMicro: 100_000,
      activeHoldsMicro: 0,
      availableForStandardMicro: 0,
      availableForStarterModelsMicro: 100_000,
      frozen: false,
      trialClaimedAt: 1_700_000_000_000,
      referralCode: null,
    });
    await flush();

    const btn = document.querySelector<HTMLButtonElement>('button.credits-pill');
    expect(btn).not.toBeNull();
    expect(btn?.textContent).toContain('100 cr · ~6 ch');
  });

  it('shows starter-only model mismatch guidance in InsufficientCreditsDialog', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const creditsStore = useCreditsStore(pinia);
    creditsStore.handleBillingError({
      code: 'AI_INSUFFICIENT_CREDITS',
      message: 'Need paid credits',
      model: 'anthropic/claude-sonnet-4',
      starterEligible: false,
      balance: {
        subBalanceMicro: 0,
        subExpiresAt: 0,
        topupBalanceMicro: 0,
        starterBalanceMicro: 100_000,
        activeHoldsMicro: 0,
        availableForStandardMicro: 0,
        availableForStarterModelsMicro: 100_000,
        frozen: false,
        trialClaimedAt: 1_700_000_000_000,
        referralCode: null,
      },
    });

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
    });
    await router.push('/');

    app = createApp({ setup: () => () => h(InsufficientCreditsDialog) });
    app
      .use(pinia)
      .use(createI18n({ legacy: false, locale: 'en-US', messages }))
      .use(router)
      .use(PrimeVue)
      .mount(document.body.appendChild(document.createElement('div')));
    await flush();

    const dialogText = document.querySelector('.p-dialog')?.textContent ?? '';
    expect(dialogText).toContain('Not enough managed AI credits');
    expect(dialogText).toContain('anthropic/claude-sonnet-4');
    expect(dialogText).toContain('100');
  });
});
