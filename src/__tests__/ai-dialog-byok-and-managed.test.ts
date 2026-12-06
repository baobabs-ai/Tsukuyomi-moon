import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import type { App, Slots } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import PrimeVue from 'primevue/config';
import { createAppI18n } from '../i18n/vue';
import AIModelDialog from '../components/dialogs/AIModelDialog.vue';
import AIModelSettingsTab from '../components/settings/AIModelSettingsTab.vue';
import { AIServiceFactory } from '../services/ai/ai-service-factory';
import { useAIModelsStore } from '../stores/ai-models';
import { useSettingsStore } from '../stores/settings';
import { createDefaultManagedAIModel } from '../services/ai/core/managed-ai';
import type { AIModel } from '../services/ai/types/ai-model';

const selectSnapshots: Array<{
  id?: string | undefined;
  inputId?: string | undefined;
  modelValue: unknown;
  options: Array<{ label: string; value: unknown }>;
  editable?: boolean | undefined;
}> = [];
const selectUpdaters = new Map<string, (value: unknown) => void>();

vi.mock('src/components/layout/AdaptiveDialog.vue', () => ({
  default: {
    props: ['visible', 'header'],
    setup:
      (props: { visible: boolean; header: string }, { slots }: { slots: Slots }) =>
      () =>
        props.visible
          ? h('section', { class: 'mock-dialog' }, [
              h('h2', props.header),
              slots.default?.(),
              slots.footer?.(),
            ])
          : null,
  },
}));

vi.mock('primevue/select', () => ({
  default: {
    props: ['id', 'inputId', 'modelValue', 'options', 'editable'],
    emits: ['update:modelValue'],
    setup(
      props: {
        id?: string;
        inputId?: string;
        modelValue: unknown;
        options?: Array<{ label: string; value: unknown }>;
        editable?: boolean;
      },
      { emit }: { emit: (event: 'update:modelValue', value: unknown) => void },
    ) {
      const key = props.id || props.inputId || 'unnamed';
      selectUpdaters.set(key, (v) => emit('update:modelValue', v));
      return () => {
        const snapshot = {
          id: props.id,
          inputId: props.inputId,
          modelValue: props.modelValue,
          options: props.options ?? [],
          editable: props.editable,
        };
        const existingIndex = selectSnapshots.findIndex(
          (item) => (item.id || item.inputId) === key,
        );
        if (existingIndex >= 0) selectSnapshots[existingIndex] = snapshot;
        else selectSnapshots.push(snapshot);
        const valueStr =
          typeof props.modelValue === 'string' || typeof props.modelValue === 'number'
            ? String(props.modelValue)
            : '';
        return h('div', {
          'data-select': key,
          'data-value': valueStr,
          'data-option-count': String(props.options?.length ?? 0),
        });
      };
    },
  },
}));

vi.mock('src/composables/useToastHistory', () => ({
  useToastWithHistory: () => ({ add: vi.fn() }),
}));

let app: App | undefined;

beforeEach(() => {
  selectSnapshots.length = 0;
  selectUpdaters.clear();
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function getSelect(key: string) {
  return selectSnapshots.find((s) => (s.id || s.inputId) === key);
}

describe('BYOK dialog quick-fill presets, catalog model suggestions, and Managed edit/settings fixes', () => {
  it('shows OpenAI-compatible Base URL presets and populates catalog models per provider without an API key', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    app = createApp({
      setup: () => () => h(AIModelDialog, { visible: true, mode: 'add' }),
    });
    app
      .use(pinia)
      .use(PrimeVue)
      .use(createAppI18n('en-US'))
      .mount(document.body.appendChild(document.createElement('div')));

    // Wait for async bundled catalog load
    await vi.waitFor(() => {
      const modelSelect = getSelect('-model');
      expect(modelSelect?.options.some((o) => o.value === 'gpt-4.1')).toBe(true);
    });

    // Provider option labels should clearly identify OpenAI-compatible
    const providerSelect = getSelect('-provider');
    expect(providerSelect?.options.map((o) => o.label)).toContain('OpenAI compatible');

    // Quick-fill Base URL presets are visible for OpenAI-compatible provider
    const openRouterBtn = [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'OpenRouter',
    );
    expect(openRouterBtn).toBeDefined();
    openRouterBtn!.click();
    await nextTick();

    const baseUrlInput = document.querySelector<HTMLInputElement>('#-baseUrl');
    expect(baseUrlInput?.value).toBe('https://openrouter.ai/api/v1');

    // Switching Base URL to OpenRouter immediately updates Model ID suggestions to OpenRouter models
    await vi.waitFor(() => {
      const modelSelect = getSelect('-model');
      expect(modelSelect?.options.some((o) => o.value === 'anthropic/claude-sonnet-4.6')).toBe(
        true,
      );
    });

    // Switching Provider to Anthropic hides OpenAI presets and shows Claude models immediately
    selectUpdaters.get('-provider')?.('anthropic');
    await nextTick();
    const openRouterBtnAfter = [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'OpenRouter',
    );
    expect(openRouterBtnAfter).toBeUndefined();
    await vi.waitFor(() => {
      const modelSelect = getSelect('-model');
      expect(modelSelect?.options.some((o) => o.value === 'claude-sonnet-4-6')).toBe(true);
    });

    // Switching Provider to Gemini shows Gemini chat models immediately
    selectUpdaters.get('-provider')?.('gemini');
    await nextTick();
    await vi.waitFor(() => {
      const modelSelect = getSelect('-model');
      expect(modelSelect?.options.some((o) => o.value === 'gemini-2.5-flash')).toBe(true);
    });
  });

  it('keeps the saved Managed model ID immediately selectable in edit mode before the catalog fetch resolves', async () => {
    vi.spyOn(AIServiceFactory, 'getAvailableModels').mockImplementation(
      () => new Promise(() => {}),
    );
    const managedModel = createDefaultManagedAIModel({
      id: 'managed-edit-1',
      name: 'Salted Fish Fast (Managed)',
      modelId: 'google/gemini-3.6-flash',
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    app = createApp({
      setup: () => () => h(AIModelDialog, { visible: true, mode: 'edit', model: managedModel }),
    });
    app
      .use(pinia)
      .use(PrimeVue)
      .use(createAppI18n('en-US'))
      .mount(document.body.appendChild(document.createElement('div')));
    await nextTick();

    const modelSelect = getSelect('edit-model');
    expect(modelSelect?.editable).toBe(false);
    expect(modelSelect?.modelValue).toBe('google/gemini-3.6-flash');
    expect(modelSelect?.options.some((o) => o.value === 'google/gemini-3.6-flash')).toBe(true);
  });

  it('lists and assigns a second Managed model in Settings -> AI Models even when its task defaults start disabled', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const settingsStore = useSettingsStore();
    await settingsStore.loadSettings();
    const modelsStore = useAIModelsStore();
    await modelsStore.loadModels();

    const first = createDefaultManagedAIModel({
      id: 'managed-first',
      name: 'Gemini 3.6 Flash',
      modelId: 'google/gemini-3.6-flash',
      setAsDefault: true,
    });
    const second = createDefaultManagedAIModel({
      id: 'managed-second',
      name: 'DeepSeek V4.1 Flash',
      modelId: 'deepseek/deepseek-v4.1-flash',
      setAsDefault: false,
    });
    await modelsStore.addModel(first);
    await modelsStore.addModel(second);

    app = createApp({ setup: () => () => h(AIModelSettingsTab) });
    app
      .use(pinia)
      .use(PrimeVue)
      .use(createAppI18n('en-US'))
      .mount(document.body.appendChild(document.createElement('div')));
    await nextTick();

    const translationSelect = getSelect('default-model-translation');
    expect(translationSelect?.options.map((o) => o.value)).toContain('managed-second');

    // Picking the 2nd Managed model in Settings persists the routing AND enables its task flag
    selectUpdaters.get('default-model-translation')?.('managed-second');
    await vi.waitFor(() => {
      expect(settingsStore.getTaskDefaultModelId('translation')).toBe('managed-second');
      const updated = modelsStore.getModelById('managed-second') as AIModel | undefined;
      expect(updated?.isDefault.translation.enabled).toBe(true);
    });
  });
});
