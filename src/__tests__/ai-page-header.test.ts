import { afterEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { createApp, h, nextTick, type App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import ConfirmationService from 'primevue/confirmationservice';
import messages from '../i18n';
import { provideAIPage } from '../composables/ai-page/useAIPage';
import { useAIModelsStore } from '../stores/ai-models';
import type { AIModel } from '../services/ai/types/ai-model';

const feedback = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('src/composables/useToastHistory', () => ({ useToastWithHistory: () => feedback }));

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.innerHTML = '';
});

const OFF = { enabled: false, temperature: 0.7 };
const NO_DEFAULTS: AIModel['isDefault'] = {
  translation: OFF,
  proofreading: OFF,
  termsTranslation: OFF,
  assistant: OFF,
};

async function mount(models: Partial<AIModel>[] = []) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useAIModelsStore().models = models as AIModel[];
  useAIModelsStore().isLoaded = true;
  let context!: ReturnType<typeof provideAIPage>;
  app = createApp({
    setup() {
      context = provideAIPage();
      return () => h('div');
    },
  });
  app
    .use(pinia)
    .use(createI18n({ legacy: false, locale: 'en-US', messages }))
    .use(ConfirmationService)
    .mount(document.body.appendChild(document.createElement('div')));
  await nextTick();
  return context;
}

describe('AI 模型页页头（桌面与平板共用）', () => {
  it('groups same-origin managed presets separately and allows assigning a second one', async () => {
    const context = await mount([
      {
        id: 'own',
        name: 'My key',
        provider: 'openai',
        model: 'gpt-4.1',
        enabled: true,
        isDefault: NO_DEFAULTS,
      },
      {
        id: 'deep',
        name: 'Managed editor',
        provider: 'openai',
        baseUrl: '/api/managed-ai/v1',
        model: 'openai/gpt-4.1',
        enabled: true,
        isDefault: NO_DEFAULTS,
      },
    ]);
    expect(context.providerGroups.value.map((g) => g.label)).toEqual([
      'OpenAI',
      'Salted Fish Managed',
    ]);
    expect(context.getTaskRoutingOptions('proofreading')).toContainEqual({
      value: 'deep',
      label: 'Salted Fish Managed · Managed editor',
    });
    await context.setTaskRoutingModelId('proofreading', 'deep');
    expect(context.getTaskRoutingSelectValue('proofreading')).toBe('deep');
  });

  it('preserves a synced task routing pointing to an enabled managed preset even before task flags are toggled', async () => {
    const { useSettingsStore } = await import('../stores/settings');
    const pinia = createPinia();
    setActivePinia(pinia);
    const settings = useSettingsStore();
    await settings.loadSettings();
    await settings.setTaskDefaultModelId('translation', 'managed-2');
    useAIModelsStore().models = [
      {
        id: 'managed-2',
        name: 'DeepSeek V4.1 Flash',
        provider: 'openai',
        baseUrl: '/api/managed-ai/v1',
        model: 'deepseek/deepseek-v4.1-flash',
        enabled: true,
        isDefault: NO_DEFAULTS,
      } as AIModel,
    ];
    useAIModelsStore().isLoaded = true;
    let context!: ReturnType<typeof provideAIPage>;
    app = createApp({
      setup() {
        context = provideAIPage();
        return () => h('div');
      },
    });
    app
      .use(pinia)
      .use(createI18n({ legacy: false, locale: 'en-US', messages }))
      .use(ConfirmationService)
      .mount(document.body.appendChild(document.createElement('div')));
    await nextTick();
    await nextTick();
    expect(context.getTaskRoutingSelectValue('translation')).toBe('managed-2');
    expect(settings.getTaskDefaultModelId('translation')).toBe('managed-2');
  });

  it('标题、说明与统计：模型总数 / 已启用 / 已配置的任务路由', async () => {
    const context = await mount([
      { id: 'a', name: 'A', provider: 'openai', model: 'm', enabled: true, isDefault: NO_DEFAULTS },
      {
        id: 'b',
        name: 'B',
        provider: 'openai',
        model: 'm',
        enabled: false,
        isDefault: NO_DEFAULTS,
      },
    ]);
    const header = context.pageHeader.value;
    expect(header.eyebrow).toBe('AI models');
    expect(header.title).toBe('AI model workbench');
    expect(header.description).toBe('Manage models, task defaults and routing in one place.');
    expect(header.stats.map((item) => item.label)).toEqual(['Models', 'Enabled', 'Task routing']);
    expect(header.stats[0]!.value).toBe(2);
    expect(header.stats[1]!.value).toBe(1);
    expect(header.stats[2]!.value).toMatch(/^\d+\/\d+$/);
  });

  it('搜索时说明改为筛选结果数', async () => {
    const context = await mount([
      {
        id: 'a',
        name: 'Alpha',
        provider: 'openai',
        model: 'm',
        enabled: true,
        isDefault: NO_DEFAULTS,
      },
    ]);
    context.searchQuery.value = 'alpha';
    await nextTick();
    expect(context.pageHeader.value.description).toBe(
      'Showing 1 models. Edit, duplicate or adjust task routing.',
    );
  });
});
