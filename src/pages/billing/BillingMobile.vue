<template>
  <div class="w-full px-3 py-4 space-y-4">
    <header class="flex items-start justify-between gap-2">
      <div>
        <h1 class="text-xl font-semibold text-moon m-0">{{ t('authUi.billing.title') }}</h1>
        <p class="text-xs text-moon/65 mt-0.5 mb-0">{{ t('authUi.billing.subtitle') }}</p>
      </div>
      <Button
        v-if="ctx.isAuthenticated.value"
        icon="pi pi-refresh"
        size="small"
        outlined
        :loading="ctx.loading.value"
        :aria-label="t('authUi.billing.refresh')"
        @click="ctx.loadBillingData"
      />
    </header>

    <BillingDashboardBody compact />
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import { injectBillingPage } from 'src/composables/billing/useBillingPage';
import BillingDashboardBody from 'src/components/billing/BillingDashboardBody.vue';

const { t } = useI18n();
const ctx = injectBillingPage();
</script>
