<template>
  <div class="w-full px-3 py-4 space-y-4">
    <header class="space-y-2">
      <div class="flex items-center justify-between gap-2">
        <h1 class="text-lg font-semibold text-moon m-0">{{ t('authUi.admin.title') }}</h1>
        <Button
          :label="t('authUi.admin.refresh')"
          icon="pi pi-refresh"
          size="small"
          outlined
          :loading="ctx.loading.value"
          @click="ctx.loadAll"
        />
      </div>
      <p class="text-xs text-moon/65 m-0">{{ t('authUi.admin.privacyNote') }}</p>
    </header>

    <AdminDashboardBody compact />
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
