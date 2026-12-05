import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import PrimeVue from 'primevue/config';
import axios from 'axios';
import messages from '../i18n';
import { resetDbForTests } from 'src/utils/indexed-db';
import { useSettingsStore } from 'src/stores/settings';
import { useUiStore } from 'src/stores/ui';
import { useQuickStartGuide } from 'src/composables/useQuickStartGuide';
import QuickStartGuideDialog from 'src/components/dialogs/QuickStartGuideDialog.vue';

let app: App | undefined;

async function flush() {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

function mockHelpDocs() {
  vi.spyOn(axios, 'get').mockImplementation((url) => {
    if (String(url).endsWith('index.json')) {
      return Promise.resolve({
        data: [
          {
            id: 'front-page',
            title: 'Quick start',
            description: '',
            category: 'guides',
            path: 'help/en-US',
            file: 'front-page.md',
          },
        ],
      });
    }
    return Promise.resolve({ data: '# Quick start {#start}\nWelcome.' });
  });
}

describe('QuickStartGuideDialog close (X) & concurrent loadSettings race', () => {
  beforeEach(async () => {
    await resetDbForTests();
    localStorage.clear();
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

  it('deduplicates concurrent loadSettings calls so dismissing QuickStartGuide cannot be clobbered', async () => {
    const settingsStore = useSettingsStore();
    const { quickStartGuideVisible, dismissQuickStartGuide } = useQuickStartGuide();

    // Simulate App.vue + MainLayout.vue calling loadSettings() concurrently on cold boot
    const p1 = settingsStore.loadSettings();
    const p2 = settingsStore.loadSettings();
    await p1;
    await flush();
    expect(quickStartGuideVisible.value).toBe(true);

    // Dismiss immediately while p2 is resolving
    await dismissQuickStartGuide();
    await p2;
    await flush();

    expect(quickStartGuideVisible.value).toBe(false);
    expect(settingsStore.settings.quickStartDismissed).toBe(true);
  });

  it('stays dismissed for the session even if persisting quickStartDismissed fails and settings reload', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const settingsStore = useSettingsStore();
    await settingsStore.loadSettings();

    const { quickStartGuideVisible, dismissQuickStartGuide } = useQuickStartGuide();
    await flush();
    expect(quickStartGuideVisible.value).toBe(true);

    vi.spyOn(settingsStore, 'setQuickStartDismissed').mockRejectedValueOnce(
      new Error('IDB blocked'),
    );
    await dismissQuickStartGuide();
    await flush();
    expect(quickStartGuideVisible.value).toBe(false);
    expect(consoleErrorSpy).toHaveBeenCalled();

    // Simulate reactive settings refresh where quickStartDismissed is still false
    settingsStore.isLoaded = false;
    await flush();
    settingsStore.isLoaded = true;
    await flush();
    expect(quickStartGuideVisible.value).toBe(false);
  });

  it('clicking header Close (X) button dismisses QuickStartGuideDialog on desktop and mobile', async () => {
    mockHelpDocs();
    for (const deviceType of ['desktop', 'phone'] as const) {
      await resetDbForTests();
      localStorage.clear();
      const pinia = createPinia();
      setActivePinia(pinia);
      const settingsStore = useSettingsStore(pinia);
      const uiStore = useUiStore(pinia);
      uiStore.setDeviceType(deviceType);
      await settingsStore.loadSettings();

      let guideState!: ReturnType<typeof useQuickStartGuide>;
      app = createApp({
        setup() {
          guideState = useQuickStartGuide();
          return () =>
            h(QuickStartGuideDialog, {
              visible: guideState.quickStartGuideVisible.value,
              onDismiss: guideState.dismissQuickStartGuide,
            });
        },
      });
      app
        .use(pinia)
        .use(createI18n({ legacy: false, locale: 'en-US', messages }))
        .use(PrimeVue)
        .mount(document.body.appendChild(document.createElement('div')));
      await flush();

      expect(guideState.quickStartGuideVisible.value).toBe(true);
      const selector = deviceType === 'phone' ? '.mbs-close' : '.p-dialog-close-button';
      const closeBtn = document.querySelector<HTMLButtonElement>(selector);
      expect(closeBtn, `${deviceType} close button`).not.toBeNull();

      closeBtn!.click();
      await vi.waitFor(() => {
        expect(guideState.quickStartGuideVisible.value, `${deviceType} visible`).toBe(false);
        expect(settingsStore.settings.quickStartDismissed, `${deviceType} persisted`).toBe(true);
      });

      app.unmount();
      app = undefined;
      document.body.innerHTML = '';
    }
  });
});
