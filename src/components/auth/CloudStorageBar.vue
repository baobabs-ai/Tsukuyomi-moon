<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import ProgressBar from 'primevue/progressbar';
import { useAuthStore } from 'src/stores/auth';

const { t } = useI18n();
const authStore = useAuthStore();

const storageLabel = computed(() =>
  authStore.storageUsageVars ? t('authUi.storageUsage', authStore.storageUsageVars) : '—',
);
</script>

<template>
  <div class="space-y-1.5">
    <div class="flex items-center justify-between text-xs text-moon/70">
      <span>{{ t('authUi.cloudStorage') }}</span>
      <span class="tabular-nums">{{ storageLabel }}</span>
    </div>
    <ProgressBar :value="authStore.storagePercent" :show-value="false" style="height: 6px" />
  </div>
</template>
