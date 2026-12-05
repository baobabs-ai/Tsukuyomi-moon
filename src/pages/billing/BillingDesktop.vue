<template>
  <div class="w-full max-w-6xl mx-auto px-6 py-6 space-y-6">
    <header class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 class="text-2xl font-semibold text-moon m-0">{{ t('authUi.billing.title') }}</h1>
        <p class="text-xs text-moon/65 mt-1 mb-0">{{ t('authUi.billing.subtitle') }}</p>
      </div>
      <div v-if="ctx.isAuthenticated.value" class="flex items-center gap-2">
        <Button
          v-if="showManageBilling"
          :label="t('authUi.billing.manageBilling')"
          icon="pi pi-external-link"
          size="small"
          outlined
          :loading="ctx.busyAction.value === 'portal'"
          @click="ctx.openPortal"
        />
        <Button
          :label="t('authUi.billing.refresh')"
          icon="pi pi-refresh"
          size="small"
          outlined
          :loading="ctx.loading.value"
          @click="ctx.loadBillingData"
        />
      </div>
    </header>

    <BillingDashboardBody />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import { injectBillingPage } from 'src/composables/billing/useBillingPage';
import BillingDashboardBody from 'src/components/billing/BillingDashboardBody.vue';

const { t } = useI18n();
const ctx = injectBillingPage();
const showManageBilling = computed(() =>
  Boolean(ctx.summary.value?.stripeConfigured && ctx.summary.value?.hasCustomer),
);
</script>
