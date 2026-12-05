import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import PrimeVue from 'primevue/config';
import messages from '../i18n';
import enAiUi from 'src/i18n/en-US/ai-ui';
import { READER_SITE_URL, getReaderSiteUrl } from 'src/utils/project-links';
import * as localStorageUsage from 'src/services/local-storage-usage';
import SidebarStoragePill from 'src/components/layout/SidebarStoragePill.vue';
import HelpPageDesktop from 'src/pages/help-page/HelpPageDesktop.vue';
import HelpPageTablet from 'src/pages/help-page/HelpPageTablet.vue';
import HelpPageMobile from 'src/pages/help-page/HelpPageMobile.vue';
import { provideHelpPage } from 'src/composables/help-page/useHelpPage';
import { HelpService } from 'src/services/help-service';

vi.mock('src/composables/useDeviceVariant', async () => {
  const { ref } = await import('vue');
  return {
    useDeviceVariant: () => ({ variant: ref('desktop') }),
  };
});

let app: App | undefined;

async function flush() {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

describe('Wave 2 PR 2.0 frontend polish & performance', () => {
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

  it('resolves locale-aware reader site URLs (/en/ vs /zh/)', () => {
    expect(READER_SITE_URL).toBe('https://saltedfishstories.com/en/');
    expect(getReaderSiteUrl('en-US')).toBe('https://saltedfishstories.com/en/');
    expect(getReaderSiteUrl('zh-CN')).toBe('https://saltedfishstories.com/zh/');
    expect(getReaderSiteUrl('zh-TW')).toBe('https://saltedfishstories.com/zh/');
    expect(getReaderSiteUrl(undefined)).toBe('https://saltedfishstories.com/en/');
  });

  it('uses ASCII apostrophe in en-US BYOK banner strings to prevent monospace kerning gap', () => {
    expect(enAiUi.aiUi.byokIndexed).toContain("device's");
    expect(enAiUi.aiUi.byokIndexed).not.toContain('device’s');
    expect(enAiUi.aiUi.byokLocal).toContain("device's");
    expect(enAiUi.aiUi.byokLocal).not.toContain('device’s');
  });

  it('SidebarStoragePill uses fast navigator.storage.estimate() instead of full-IDB getLocalStorageUsage scan', async () => {
    const deepScanSpy = vi.spyOn(localStorageUsage, 'getLocalStorageUsage');
    const estimateSpy = vi.fn().mockResolvedValue({ usage: 4_194_304, quota: 100_000_000 });
    const originalStorage = navigator.storage;
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { estimate: estimateSpy },
    });

    try {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
      });
      await router.push('/');

      app = createApp({ setup: () => () => h(SidebarStoragePill) });
      app
        .use(createPinia())
        .use(createI18n({ legacy: false, locale: 'en-US', messages }))
        .use(router)
        .use(PrimeVue)
        .mount(document.body.appendChild(document.createElement('div')));
      await flush();

      expect(estimateSpy).toHaveBeenCalled();
      expect(deepScanSpy).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain('4');
    } finally {
      Object.defineProperty(navigator, 'storage', {
        configurable: true,
        value: originalStorage,
      });
    }
  });

  it('HelpPage Desktop/Tablet/Mobile variants do not render nested <main> landmarks', async () => {
    vi.spyOn(HelpService, 'getIndex').mockResolvedValue([]);
    for (const [label, Variant] of [
      ['HelpPageDesktop', HelpPageDesktop],
      ['HelpPageTablet', HelpPageTablet],
      ['HelpPageMobile', HelpPageMobile],
    ] as const) {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
      });
      await router.push('/help');

      const container = document.body.appendChild(document.createElement('div'));
      app = createApp({
        setup() {
          provideHelpPage();
          return () => h(Variant);
        },
      });
      app
        .use(createPinia())
        .use(createI18n({ legacy: false, locale: 'en-US', messages }))
        .use(router)
        .use(PrimeVue)
        .mount(container);
      await flush();

      expect(container.querySelectorAll('main').length, `${label} nested <main>`).toBe(0);

      app.unmount();
      app = undefined;
      document.body.innerHTML = '';
    }
  });
});
