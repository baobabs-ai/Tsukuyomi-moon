import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, type App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import PrimeVue from 'primevue/config';
import ToastService from 'primevue/toastservice';
import { createAppI18n } from '../i18n/vue';
import { useSettingsStore } from '../stores/settings';
import GeneralSettingsTab from '../components/settings/GeneralSettingsTab.vue';

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(isElectron = true) {
  // 语言下拉（PrimeVue Select）依赖 matchMedia，jsdom 没有
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  if (isElectron) {
    Object.defineProperty(window, 'electronAPI', {
      value: { isElectron: true },
      configurable: true,
      writable: true,
    });
  } else {
    delete (window as { electronAPI?: unknown }).electronAPI;
  }
  setActivePinia(createPinia());
  const settings = useSettingsStore();
  const update = vi.spyOn(settings, 'updateSettings').mockResolvedValue();
  const root = document.createElement('div');
  app = createApp({ render: () => h(GeneralSettingsTab) });
  app.use(PrimeVue).use(ToastService).use(createAppI18n('zh-CN')).mount(root);
  return { root, settings, update };
}

describe('设置 → 通用设置：桌宠开关（仅桌面端）', () => {
  it('桌面端缺省为开启，切换后写入设置', async () => {
    const { root, settings, update } = mount(true);
    expect(settings.deskPetEnabled).toBe(true);
    const input = root.querySelector<HTMLInputElement>('#desk-pet-enabled')!;
    expect(input).not.toBeNull();
    expect(root.textContent).toContain('显示咸鱼桌宠');
    expect(input.checked).toBe(true);

    // jsdom 里点击复选框不会触发 change，直接派发 ToggleSwitch 监听的 change
    input.dispatchEvent(new Event('change'));
    await nextTick();
    expect(update).toHaveBeenCalledWith({ showDeskPet: false });
  });

  it('桌面端设置已关闭时开关为关', async () => {
    const { root, settings } = mount(true);
    settings.settings.showDeskPet = false;
    await nextTick();
    expect(settings.deskPetEnabled).toBe(false);
    expect(root.querySelector<HTMLInputElement>('#desk-pet-enabled')!.checked).toBe(false);
  });

  it('Web 端隐藏仅桌面端可用的桌宠开关', () => {
    const { root } = mount(false);
    expect(root.querySelector('#desk-pet-enabled')).toBeNull();
  });
});
