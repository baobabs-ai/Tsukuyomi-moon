<template>
  <div class="space-y-5">
    <!-- 启用状态 -->
    <div
      class="flex items-center justify-between py-3 px-3 bg-white/5 rounded-lg border border-white/10"
    >
      <label :for="`${idPrefix}-enabled`" class="block text-sm font-medium text-moon/90">{{
        t('aiUi.enableModel')
      }}</label>
      <ToggleSwitch :input-id="`${idPrefix}-enabled`" v-model="formData.enabled" />
    </div>

    <!-- CORS 代理（仅浏览器模式显示） -->
    <div
      v-if="isBrowser && !managed"
      class="flex items-center justify-between py-3 px-3 bg-white/5 rounded-lg border border-white/10"
    >
      <div>
        <label :for="`${idPrefix}-useCorsProxy`" class="block text-sm font-medium text-moon/90">{{
          t('aiUi.useCors')
        }}</label>
        <small class="text-xs text-moon/60">{{ t('aiUi.corsHint') }}</small>
      </div>
      <ToggleSwitch :input-id="`${idPrefix}-useCorsProxy`" v-model="formData.useCorsProxy" />
    </div>

    <!-- 模型名称 -->
    <div class="space-y-2">
      <label :for="`${idPrefix}-name`" class="block text-sm font-medium text-moon/90">{{
        t('aiUi.modelName')
      }}</label>
      <InputText
        :id="`${idPrefix}-name`"
        v-model="formData.name"
        :placeholder="t('aiUi.modelNamePlaceholder')"
        class="w-full"
        :class="{ 'p-invalid': formErrors.name }"
      />
      <small v-if="formErrors.name" class="p-error block mt-1">{{ t(formErrors.name) }}</small>
    </div>

    <!-- 温度开关：部分新模型已不支持温度参数 -->
    <div
      class="flex items-center justify-between py-3 px-3 bg-white/5 rounded-lg border border-white/10"
    >
      <div>
        <label
          :for="`${idPrefix}-temperatureEnabled`"
          class="block text-sm font-medium text-moon/90"
          >{{ t('aiUi.sendTemperature') }}</label
        >
        <small class="text-xs text-moon/60">{{ t('aiUi.sendTemperatureHint') }}</small>
      </div>
      <ToggleSwitch
        :input-id="`${idPrefix}-temperatureEnabled`"
        :model-value="formData.temperatureEnabled !== false"
        @update:model-value="formData.temperatureEnabled = $event"
      />
    </div>

    <!-- 温度 -->
    <div v-if="formData.temperatureEnabled !== false" class="space-y-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <label :for="`${idPrefix}-temperature`" class="block text-sm font-medium text-moon/90">{{
          t('aiUi.temperatureRequired')
        }}</label>
        <span class="text-sm font-medium text-accent-400 px-2 py-0.5 bg-accent-400/10 rounded">{{
          formData.temperature
        }}</span>
      </div>
      <Slider
        :id="`${idPrefix}-temperature`"
        v-model="formData.temperature"
        :min="0"
        :max="2"
        :step="0.1"
        class="w-full mt-2"
      />
      <small v-if="formErrors.temperature" class="p-error block mt-1">{{
        t(formErrors.temperature)
      }}</small>
    </div>

    <div v-if="managed" class="space-y-1">
      <strong>{{ t('aiUi.managedProvider') }}</strong>
      <p class="text-xs text-moon/70">{{ t('aiUi.managedNoKeyNeeded') }}</p>
    </div>
    <div v-else class="space-y-2">
      <label :for="`${idPrefix}-provider`" class="block text-sm font-medium text-moon/90">{{
        t('aiUi.provider')
      }}</label>
      <Select
        :id="`${idPrefix}-provider`"
        v-model="formData.provider"
        :options="providerOptions"
        optionLabel="label"
        optionValue="value"
        :placeholder="t('aiUi.providerPlaceholder')"
        class="w-full"
      />
    </div>

    <!-- API Key -->
    <div v-if="!managed" class="space-y-2">
      <label :for="`${idPrefix}-apiKey`" class="block text-sm font-medium text-moon/90"
        >API Key *</label
      >
      <InputText
        :id="`${idPrefix}-apiKey`"
        v-model="formData.apiKey"
        type="password"
        :placeholder="t('aiUi.apiKeyPlaceholder')"
        class="w-full"
        :class="{ 'p-invalid': formErrors.apiKey }"
      />
      <small v-if="formErrors.apiKey" class="p-error block mt-1">{{ t(formErrors.apiKey) }}</small>
    </div>

    <!-- 基础地址（Gemini 不需要；Anthropic 可选，留空用官方地址） -->
    <div v-if="!managed && formData.provider !== 'gemini'" class="space-y-2">
      <label :for="`${idPrefix}-baseUrl`" class="block text-sm font-medium text-moon/90">{{
        requiresBaseUrl(formData.provider) ? t('aiUi.baseUrlRequired') : t('aiUi.baseUrlOptional')
      }}</label>
      <InputText
        :id="`${idPrefix}-baseUrl`"
        v-model="formData.baseUrl"
        :placeholder="
          requiresBaseUrl(formData.provider)
            ? t('aiUi.baseUrlPlaceholder')
            : t('aiUi.anthropicBaseUrlPlaceholder')
        "
        class="w-full"
        :class="{ 'p-invalid': formErrors.baseUrl }"
      />
      <div v-if="formData.provider === 'openai'" class="flex flex-wrap items-center gap-1.5 pt-0.5">
        <span class="text-xs text-moon/60">{{ t('aiUi.quickFillUrl') }}</span>
        <button
          v-for="preset in OPENAI_BASE_URL_PRESETS"
          :key="preset.url"
          type="button"
          class="rounded-md border px-2 py-0.5 text-xs transition-colors"
          :class="
            isActivePreset(preset.url)
              ? 'border-accent-400/70 bg-accent-400/15 text-accent-300'
              : 'border-white/15 bg-white/5 text-moon/80 hover:border-white/30 hover:bg-white/10'
          "
          @click="applyBaseUrlPreset(preset.url)"
        >
          {{ preset.label }}
        </button>
      </div>
      <small v-if="formErrors.baseUrl" class="p-error block mt-1">{{
        t(formErrors.baseUrl)
      }}</small>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';

import { computed, inject } from 'vue';
import InputText from 'primevue/inputtext';
import Select from 'primevue/select';
import ToggleSwitch from 'primevue/toggleswitch';
import Slider from 'primevue/slider';
import type { AIProvider } from 'src/services/ai/types/ai-model';
import { requiresBaseUrl } from 'src/services/ai/types/ai-model';
import { isManagedAiBaseUrl } from 'src/services/ai/core/managed-ai';
import { AI_MODEL_FORM_KEY } from './ai-model-form-types';
const { t } = useI18n();

defineProps<{
  isBrowser: boolean;
}>();

// 通过 provide/inject 取得共享表单状态（避免 prop 突变告警）
const { formData, formErrors, idPrefix } = inject(AI_MODEL_FORM_KEY)!;
const managed = computed(() => isManagedAiBaseUrl(formData.value.baseUrl));

const OPENAI_BASE_URL_PRESETS: ReadonlyArray<{ label: string; url: string }> = [
  { label: 'OpenAI', url: 'https://api.openai.com/v1' },
  { label: 'OpenRouter', url: 'https://openrouter.ai/api/v1' },
  { label: 'DeepSeek', url: 'https://api.deepseek.com/v1' },
  { label: 'Moonshot', url: 'https://api.moonshot.ai/v1' },
  { label: 'Moonshot CN', url: 'https://api.moonshot.cn/v1' },
];

const normalizeUrl = (url?: string): string => (url ?? '').trim().replace(/\/+$/, '').toLowerCase();
const isActivePreset = (url: string): boolean =>
  normalizeUrl(formData.value.baseUrl) === normalizeUrl(url);
const applyBaseUrlPreset = (url: string): void => {
  formData.value.baseUrl = url;
  if (formErrors.value.baseUrl) {
    delete formErrors.value.baseUrl;
  }
};

// 提供商选项
const providerOptions = computed(() => [
  { label: t('aiUi.openaiCompatible'), value: 'openai' as AIProvider },
  { label: 'Gemini', value: 'gemini' as AIProvider },
  { label: 'Anthropic (Claude)', value: 'anthropic' as AIProvider },
]);
</script>
