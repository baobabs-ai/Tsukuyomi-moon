<template>
  <div class="w-full max-w-6xl mx-auto px-6 py-6 space-y-6">
    <div class="flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 class="text-2xl font-semibold text-moon m-0">{{ t('authUi.admin.title') }}</h1>
        <p class="text-sm text-moon/70 mt-1 mb-0">{{ t('authUi.admin.subtitle') }}</p>
        <p class="text-xs text-moon/50 mt-1 mb-0">
          <i class="pi pi-shield mr-1" />
          {{ t('authUi.admin.privacyNote') }}
        </p>
      </div>
      <Button
        :label="t('authUi.admin.refresh')"
        icon="pi pi-refresh"
        size="small"
        outlined
        :loading="ctx.loading.value"
        @click="ctx.loadAll"
      />
    </div>

    <AdminDashboardBody />
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import { injectAdminPage } from 'src/composables/admin/useAdminPage';
import AdminDashboardBody from 'src/components/admin/AdminDashboardBody.vue';

const { t } = useI18n();
const ctx = injectAdminPage();
</script>
