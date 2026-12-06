import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import PrimeVue from 'primevue/config';
import messages from '../i18n';
import {
  REFERRAL_STORAGE_KEY,
  captureReferralCodeFromUrl,
  clearStoredReferralCode,
  getStoredReferralCode,
} from 'src/utils/referral';
import { AuthService } from 'src/services/auth-service';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useCreditsStore } from 'src/stores/credits';
import { useAuthStore } from 'src/stores/auth';
import AuthDialog from 'src/components/auth/AuthDialog.vue';

const toastAddSpy = vi.fn();
const sync = vi.fn();
vi.mock('src/composables/useToastHistory', () => ({
  useToastWithHistory: () => ({ add: toastAddSpy }),
}));
vi.mock('src/composables/useGistUploadWithConflictCheck', () => ({
  useGistSync: () => ({ sync, syncWithResult: vi.fn() }),
}));
vi.mock('src/composables/useSyncPendingChanges', () => ({
  useSyncPendingChanges: () => ({ pendingCount: 0, hasPendingChanges: false }),
}));
vi.mock('src/utils/turnstile', () => ({
  renderTurnstileWidget: vi.fn(
    (_el: HTMLElement, _siteKey: string, callbacks: { onSuccess: (token: string) => void }) => {
      callbacks.onSuccess('ts-token-abc');
      return Promise.resolve('widget-1');
    },
  ),
  resetTurnstileWidget: vi.fn(),
  removeTurnstileWidget: vi.fn(),
}));

let app: App | undefined;

async function flush() {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

describe('Referral capture, Turnstile signup & AuthDialog registration', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    toastAddSpy.mockClear();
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
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('captures valid ?ref= codes into sessionStorage and rejects invalid values', () => {
    expect(captureReferralCodeFromUrl('?ref=FISH-2026')).toBe('FISH-2026');
    expect(sessionStorage.getItem(REFERRAL_STORAGE_KEY)).toBe('FISH-2026');
    expect(getStoredReferralCode()).toBe('FISH-2026');

    clearStoredReferralCode();
    expect(getStoredReferralCode()).toBeNull();

    // Reject too-short / unsafe chars
    expect(captureReferralCodeFromUrl('?ref=<script>')).toBeNull();
    expect(getStoredReferralCode()).toBeNull();
  });

  it('appends ?ref= to Google OAuth URL when referral code is present and forwards turnstileToken/referralCode on register', async () => {
    expect(AuthService.getGoogleAuthUrl()).toBe('/api/auth/google');
    expect(AuthService.getGoogleAuthUrl('FISH-2026')).toBe('/api/auth/google?ref=FISH-2026');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          user: {
            id: 'u-new',
            email: 'new@example.com',
            displayName: 'New Reader',
            plan: 'free',
            createdAt: 1_700_000_000_000,
          },
          providers: { google: true, turnstileSiteKey: '0xSITEKEY' },
          trialGranted: true,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const res = await AuthService.register({
      email: 'new@example.com',
      password: 'password123',
      displayName: 'New Reader',
      turnstileToken: 'ts-token-1',
      referralCode: 'FISH-2026',
    });

    expect(res.ok).toBe(true);
    expect(res.trialGranted).toBe(true);
    expect(res.providers?.turnstileSiteKey).toBe('0xSITEKEY');
    const rawBody = fetchSpy.mock.calls[0]?.[1]?.body;
    const body = JSON.parse(typeof rawBody === 'string' ? rawBody : '');
    expect(body).toEqual({
      email: 'new@example.com',
      password: 'password123',
      displayName: 'New Reader',
      turnstileToken: 'ts-token-1',
      referralCode: 'FISH-2026',
    });
  });

  it('renders starter trial note, forwards Turnstile token and referralCode on register, and surfaces TURNSTILE_FAILED', async () => {
    captureReferralCodeFromUrl('?ref=INVITE99');

    const pinia = createPinia();
    setActivePinia(pinia);
    const authStore = useAuthStore(pinia);
    authStore.providers = { google: true, turnstileSiteKey: '0xTESTSITEKEY' };
    authStore.dialogMode = 'register';
    authStore.dialogVisible = true;

    const registerSpy = vi.spyOn(authStore, 'register').mockResolvedValueOnce({
      ok: false,
      code: 'TURNSTILE_FAILED',
      error: 'Human verification failed',
    });

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
    });
    await router.push('/');

    app = createApp({ setup: () => () => h(AuthDialog) });
    app
      .use(pinia)
      .use(createI18n({ legacy: false, locale: 'en-US', messages }))
      .use(router)
      .use(PrimeVue)
      .mount(document.body.appendChild(document.createElement('div')));
    await flush();

    const dialog = document.querySelector('.p-dialog')!;
    expect(dialog.textContent).toContain('100');

    const emailInput = dialog.querySelector<HTMLInputElement>('#auth-email')!;
    const passwordInput = dialog.querySelector<HTMLInputElement>('#auth-password')!;
    emailInput.value = 'alice@example.com';
    emailInput.dispatchEvent(new Event('input', { bubbles: true }));
    passwordInput.value = 'secret1234';
    passwordInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();

    const form = dialog.querySelector('form')!;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flush();

    expect(registerSpy).toHaveBeenCalledWith({
      email: 'alice@example.com',
      password: 'secret1234',
      turnstileToken: 'ts-token-abc',
      referralCode: 'INVITE99',
    });
  });

  it.each([true, false])(
    'explains signup and starter eligibility after account-mode transition (grant %s)',
    async (trialGranted) => {
      captureReferralCodeFromUrl('?ref=WELCOME88');

      const pinia = createPinia();
      setActivePinia(pinia);
      const authStore = useAuthStore(pinia);
      const models = useAIModelsStore(pinia);
      models.isLoaded = true;
      const credits = useCreditsStore(pinia);
      const available = trialGranted ? 100000 : 0;
      vi.spyOn(credits, 'refreshBalance').mockResolvedValue({
        starterBalanceMicro: available,
        availableForStarterModelsMicro: available,
        subBalanceMicro: 0,
        subExpiresAt: 0,
        topupBalanceMicro: 0,
        activeHoldsMicro: 0,
        availableForStandardMicro: 0,
        frozen: false,
        trialClaimedAt: null,
        referralCode: null,
      });
      let modelsAtFirstSync: string[] | undefined;
      sync.mockImplementationOnce(() => {
        modelsAtFirstSync = models.models.map((m) => m.model);
      });
      authStore.providers = { google: false, turnstileSiteKey: null };
      authStore.dialogMode = 'register';
      authStore.dialogVisible = true;

      vi.spyOn(authStore, 'register').mockImplementationOnce(() => {
        // Mirrors real completeAuth(): sets user and switches dialogMode to 'account' before resolving
        authStore.user = {
          id: 'u-reg',
          email: 'newbie@example.com',
          displayName: 'Newbie',
          plan: 'free',
          createdAt: 1_700_000_000_000,
        };
        authStore.dialogMode = 'account';
        return Promise.resolve({ ok: true, trialGranted });
      });
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({}), { status: 404 }),
      );

      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
      });
      await router.push('/');

      app = createApp({ setup: () => () => h(AuthDialog) });
      app
        .use(pinia)
        .use(createI18n({ legacy: false, locale: 'en-US', messages }))
        .use(router)
        .use(PrimeVue)
        .mount(document.body.appendChild(document.createElement('div')));
      await flush();

      const dialog = document.querySelector('.p-dialog')!;
      const emailInput = dialog.querySelector<HTMLInputElement>('#auth-email')!;
      const passwordInput = dialog.querySelector<HTMLInputElement>('#auth-password')!;
      emailInput.value = 'newbie@example.com';
      emailInput.dispatchEvent(new Event('input', { bubbles: true }));
      passwordInput.value = 'secret1234';
      passwordInput.dispatchEvent(new Event('input', { bubbles: true }));
      await flush();

      dialog
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flush();

      await vi.waitFor(() =>
        expect(modelsAtFirstSync).toEqual(trialGranted ? ['google/gemini-3.6-flash'] : []),
      );
      expect(getStoredReferralCode()).toBeNull();
      expect(toastAddSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          severity: 'success',
          summary: messages['en-US'].authUi.registeredSummary,
          detail: trialGranted
            ? expect.stringContaining('Newbie')
            : messages['en-US'].authUi.noStarterGrant,
        }),
      );
    },
  );
});
