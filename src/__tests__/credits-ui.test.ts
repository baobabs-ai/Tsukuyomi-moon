import ManagedModelCatalog from 'src/components/ai/ManagedModelCatalog.vue';
import { useAIModelsStore } from 'src/stores/ai-models';
import { BillingService } from 'src/services/billing-service';
import { listManagedModels } from '../../worker/managed-models';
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
    expect(btn?.textContent?.trim()).toBe('100 cr');
    expect(btn?.textContent).not.toContain('~');
    expect(btn?.textContent).not.toMatch(/\bch\b|chapter/i);
  });

  it('previews all six managed models, shows actual wallet access, and adds distinct presets once', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const auth = useAuthStore(pinia);
    const credits = useCreditsStore(pinia);
    const models = useAIModelsStore(pinia);
    models.isLoaded = true;
    const catalog = listManagedModels();
    vi.spyOn(BillingService, 'getManagedModels').mockResolvedValue(catalog);
    app = createApp({ setup: () => () => h(ManagedModelCatalog) });
    app
      .use(pinia)
      .use(createI18n({ legacy: false, locale: 'en-US', messages }))
      .use(PrimeVue)
      .mount(document.body.appendChild(document.createElement('div')));
    await flush();
    const rows = () => [...document.querySelectorAll<HTMLLIElement>('.managed-catalog li')];
    expect(rows().map((row) => row.querySelector('strong')?.textContent)).toEqual(
      catalog.map((model) => model.name),
    );
    expect(rows()[0]?.querySelector('button')).toBeNull();
    credits.applyWalletSnapshot({
      starterBalanceMicro: 100_000,
      subBalanceMicro: 0,
      topupBalanceMicro: 0,
      availableForStandardMicro: 0,
      availableForStarterModelsMicro: 100_000,
      activeHoldsMicro: 0,
      frozen: false,
      subExpiresAt: 0,
      trialClaimedAt: 1,
      referralCode: null,
    });
    auth.user = {
      id: 'reader',
      email: 'reader@example.com',
      displayName: 'Reader',
      plan: 'free',
      createdAt: 1,
    };
    await flush();
    expect(rows()[0]?.textContent).toContain('Unlocked');
    expect(rows().at(-1)?.textContent).toContain('Paid credits only');
    const first = rows()[0]!.querySelector('button')!;
    first.click();
    first.click();
    await vi.waitFor(() => expect(first.disabled).toBe(true));
    await flush();
    const second = rows().at(-1)!.querySelector('button')!;
    await vi.waitFor(() => expect(second.disabled).toBe(false));
    second.click();
    await vi.waitFor(() => expect(models.models).toHaveLength(2));
    expect(models.models.map((m) => m.model)).toEqual([catalog[0]!.id, catalog.at(-1)!.id]);
    expect(models.getDefaultModelForTask('translation')?.model).toBe(catalog[0]!.id);
    credits.applyWalletSnapshot({
      ...credits.wallet!,
      topupBalanceMicro: 5000,
      availableForStandardMicro: 5000,
    });
    await flush();
    expect(rows().at(-1)?.textContent).toContain('Unlocked');
    credits.applyWalletSnapshot({ ...credits.wallet!, frozen: true });
    await flush();
    expect(rows()[0]?.textContent).toContain('Managed AI access paused');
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
    creditsStore.handleBillingError({
      code: 'AI_INSUFFICIENT_CREDITS',
      message: '',
      starterEligible: true,
      requiredMicro: 1600,
      balance: {
        ...creditsStore.wallet!,
        activeHoldsMicro: 99_500,
        availableForStarterModelsMicro: 500,
      },
    });
    await flush();
    const held = document.querySelector('.p-dialog')?.textContent;
    expect(held).toContain('1.6 credits');
    expect(held).toContain('0.5 available');
    expect(held).toContain('99.5');
  });
});
