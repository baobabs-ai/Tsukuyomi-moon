<template>
  <section
    class="managed-catalog rounded-xl border border-white/10 p-4"
    aria-labelledby="managed-catalog-title"
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 id="managed-catalog-title" class="m-0 text-base font-semibold">
        {{ t('aiUi.managedCatalog') }}
      </h2>
      <Button
        v-if="!auth.isAuthenticated"
        :label="t('authUi.billing.signInCta')"
        text
        size="small"
        @click="auth.openDialog('login')"
      />
    </div>
    <p v-if="loading" role="status" class="text-sm">{{ t('aiUi.loadingModels') }}</p>
    <div v-else-if="!catalog.length" class="flex items-center gap-2 text-sm" role="status">
      {{ t('aiUi.catalogUnavailable') }}
      <Button :label="t('aiUi.refreshList')" size="small" text @click="loadCatalog" />
    </div>
    <ul v-else class="m-0 mt-2 list-none p-0">
      <li
        v-for="model in catalog"
        :key="model.id"
        class="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 py-2"
      >
        <div>
          <strong class="text-sm">{{ model.name }}</strong>
          <div class="mt-1 flex flex-wrap items-center gap-2 text-xs text-moon/75">
            <span class="rounded bg-white/10 px-1.5">{{ t(tierLabels[model.tier]) }}</span>
            <span class="rounded bg-white/10 px-1.5">{{
              t(roleLabels[model.recommendedFor])
            }}</span>
            <span>{{ accessLabel(model) }}</span>
          </div>
        </div>
        <Button
          v-if="auth.isAuthenticated"
          :label="added.has(model.id) ? t('aiUi.added') : t('aiUi.addModel')"
          outlined
          size="small"
          :disabled="added.has(model.id) || !!adding || !models.isLoaded"
          :loading="adding === model.id"
          @click="add(model)"
        />
      </li>
    </ul>
    <p v-if="saveError" role="alert" class="text-sm">{{ t('aiUi.catalogSaveFailed') }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import { useAuthStore } from 'src/stores/auth';
import { useCreditsStore } from 'src/stores/credits';
import { useAIModelsStore } from 'src/stores/ai-models';
import { BillingService, type ManagedModelInfo } from 'src/services/billing-service';
import { isManagedAiBaseUrl } from 'src/services/ai/core/managed-ai';
import { addManagedPreset } from 'src/services/managed-ai-preset';
import { MIN_MANAGED_HOLD_MICRO } from '../../../shared/managed-models';
import { tierLabels, roleLabels } from './managed-model-labels';

const { t } = useI18n();
const auth = useAuthStore();
const credits = useCreditsStore();
const models = useAIModelsStore();
const catalog = ref<ManagedModelInfo[]>([]);
const loading = ref(true);
const adding = ref('');
const saveError = ref(false);
const added = computed(
  () => new Set(models.models.filter((m) => isManagedAiBaseUrl(m.baseUrl)).map((m) => m.model)),
);

function accessLabel(model: ManagedModelInfo) {
  if (!auth.isAuthenticated)
    return t(model.starterEligible ? 'aiUi.starterEligible' : 'aiUi.paidOnly');
  const wallet = credits.wallet;
  if (!wallet) return t('aiUi.unknownBalance');
  if (wallet.frozen) return t('authUi.credits.dialogFrozenTitle');
  const available = model.starterEligible
    ? wallet.availableForStarterModelsMicro
    : wallet.availableForStandardMicro;
  if (available >= MIN_MANAGED_HOLD_MICRO) return t('aiUi.unlocked');
  if (!model.starterEligible && wallet.subBalanceMicro + wallet.topupBalanceMicro === 0)
    return t('aiUi.paidOnly');
  return t('aiUi.noSpendableCredits');
}

async function loadCatalog() {
  loading.value = true;
  try {
    catalog.value = await BillingService.getManagedModels();
  } finally {
    loading.value = false;
  }
}

async function add(model: ManagedModelInfo) {
  if (adding.value || !auth.isAuthenticated) return;
  adding.value = model.id;
  saveError.value = false;
  try {
    await addManagedPreset(models, model);
  } catch {
    saveError.value = true;
  } finally {
    adding.value = '';
  }
}

onMounted(loadCatalog);
watch(
  () => auth.user?.id,
  (id) => {
    if (!id) return;
    if (!models.isLoaded) void models.loadModels();
    if (!credits.wallet && !credits.loading) void credits.refreshBalance();
  },
  { immediate: true },
);
</script>
