import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import PrimeVue from 'primevue/config';
import messages from '../i18n';
import AuthDialog from 'src/components/auth/AuthDialog.vue';
import { useAuthStore } from 'src/stores/auth';

vi.mock('src/composables/useToastHistory', () => ({
  useToastWithHistory: () => ({ add: vi.fn() }),
}));
vi.mock('src/composables/useGistUploadWithConflictCheck', () => ({
  useGistSync: () => ({ sync: vi.fn(), syncWithResult: vi.fn() }),
}));
vi.mock('src/composables/useSyncPendingChanges', () => ({
  useSyncPendingChanges: () => ({ pendingCount: 0, hasPendingChanges: false }),
}));

let app: App | undefined;

async function mountDialog(plan: string, locale: 'en-US' | 'zh-CN' | 'zh-TW') {
  const pinia = createPinia();
  setActivePinia(pinia);
  const authStore = useAuthStore(pinia);
  authStore.user = {
    id: 'u-1',
    email: 'reader@example.com',
    displayName: 'Reader',
    plan,
    createdAt: 1_700_000_000_000,
  };
  authStore.dialogVisible = true;
  authStore.dialogMode = 'account';

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
  });
  await router.push('/');

  app = createApp({ setup: () => () => h(AuthDialog) });
  app
    .use(pinia)
    .use(createI18n({ legacy: false, locale, messages }))
    .use(router)
    .use(PrimeVue)
    .mount(document.body.appendChild(document.createElement('div')));
  await nextTick();
  await nextTick();
}

describe('AuthDialog plan badge', () => {
  beforeEach(() => {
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

  it.each([
    ['free', 'en-US', 'Free'],
    ['free', 'zh-CN', '免费版'],
    ['free', 'zh-TW', '免費版'],
    ['reader', 'en-US', 'Reader'],
    ['pro', 'en-US', 'Pro'],
    ['reader', 'zh-CN', '阅读版'],
    ['pro', 'zh-CN', '专业版'],
    ['reader', 'zh-TW', '閱讀版'],
    ['pro', 'zh-TW', '專業版'],
  ] as const)(
    'renders localized plan badge for %s in %s as "%s"',
    async (plan, locale, expected) => {
      await mountDialog(plan, locale);
      const dialogText = document.querySelector('.p-dialog')?.textContent ?? '';
      expect(dialogText).toContain(expected);
      expect(dialogText).not.toContain('Free (BYOK)');
      expect(dialogText).not.toContain('免费版（自带密钥）');
      expect(dialogText).not.toContain('免費版（自帶金鑰）');
    },
  );
});
