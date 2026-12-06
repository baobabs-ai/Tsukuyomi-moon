import './setup';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computed, createApp, defineComponent, h, nextTick, ref, type App } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';
import PrimeVue from 'primevue/config';
import { createAppI18n } from '../i18n/vue';
import { provideTaskCenter } from '../composables/task-center/useTaskCenter';
import { APP_NAME } from '../constants/app';

const stub = (name: string) => ({
  default: defineComponent({ setup: () => () => h('button', { class: name, type: 'button' }) }),
});

vi.mock('src/components/dialogs/ToastHistoryDialog.vue', () => stub('stub-history'));
vi.mock('src/components/sync/SyncStatusPanel.vue', () => stub('stub-sync-panel'));
vi.mock('src/composables/layout/useSystemBar', () => ({
  useSystemBar: () => ({
    unreadCount: ref(0),
    pendingCount: ref(0),
    syncState: computed(() => 'idle'),
    nextSyncTime: ref(null),
    toastHistoryRef: ref(null),
    syncPanelRef: ref(null),
    toggleHistory: () => undefined,
    toggleSync: () => undefined,
  }),
}));

const { default: AppHeader } = await import('src/components/layout/AppHeader.vue');
const { default: TabletSysBar } = await import('src/components/layout/TabletSysBar.vue');
const { default: MobileSysBar } = await import('src/components/layout/MobileSysBar.vue');

let app: App | undefined;

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function mountComponent(component: unknown) {
  setActivePinia(createPinia());
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    media: '',
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:any(.*)*', component: { render: () => null } }],
  });
  await router.push('/');
  const host = document.body.appendChild(document.createElement('div'));
  app = createApp(
    defineComponent({
      setup() {
        provideTaskCenter();
        return () => h(component as never);
      },
    }),
  );
  app.use(router).use(createAppI18n('en-US')).use(PrimeVue).mount(host);
  await nextTick();
  return host;
}

describe('Top bar brand & typography harmonization', () => {
  it('loads shared Source Serif 4 and Inter fonts alongside CJK families', () => {
    const root = resolve(__dirname, '../..');
    const html = readFileSync(resolve(root, 'index.html'), 'utf8');
    const tailwindConfig = readFileSync(resolve(root, 'tailwind.config.cjs'), 'utf8');

    expect(html).toContain('Source+Serif+4');
    expect(html).toContain('Inter');
    expect(tailwindConfig).toContain('"Source Serif 4"');
    expect(tailwindConfig).toContain('"Inter"');
  });

  it('renders full Salted Fish Translator brand and sentence-case subtitle in Desktop AppHeader', async () => {
    const host = await mountComponent(AppHeader);
    expect(APP_NAME.description.en).toBe('AI novel translator');
    expect(host.querySelector('.dsk-brand-logo')?.getAttribute('src')).toContain(
      'android-chrome-512x512.png',
    );
    expect(host.querySelector('.dsk-brand-name')?.textContent?.trim()).toBe(
      'Salted Fish Translator',
    );
    expect(host.querySelector('.dsk-brand-desc')?.textContent?.trim()).toBe('AI novel translator');
  });

  it('renders the Mermaid brand logo alongside Salted Fish Translator in TabletSysBar', async () => {
    const host = await mountComponent(TabletSysBar);
    expect(host.querySelector('.tst-brand-logo')?.getAttribute('src')).toContain(
      'android-chrome-512x512.png',
    );
    expect(host.querySelector('.tst-brand-name')?.textContent?.trim()).toBe(
      'Salted Fish Translator',
    );
  });

  it('renders the Mermaid brand logo and brand name in MobileSysBar', async () => {
    const host = await mountComponent(MobileSysBar);
    expect(host.querySelector('.sys-brand img')?.getAttribute('src')).toContain(
      'android-chrome-512x512.png',
    );
    expect(host.querySelector('.sys-brand-name')?.textContent?.trim()).toBe('Salted Fish');
  });
});
