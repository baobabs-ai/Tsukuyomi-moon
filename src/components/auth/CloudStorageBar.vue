<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import ProgressBar from 'primevue/progressbar';
import { useAuthStore } from 'src/stores/auth';
import { formatFileSize } from 'src/utils/format';

const props = withDefaults(
  defineProps<{
    showPolicyNotice?: boolean;
  }>(),
  { showPolicyNotice: false },
);

const { t } = useI18n();
const authStore = useAuthStore();

const storageLabel = computed(() =>
  authStore.storageUsageVars ? t('authUi.storageUsage', authStore.storageUsageVars) : '—',
);

const pendingLabel = computed(() => {
  const pending = authStore.cloudStatus?.pendingBytes ?? 0;
  return pending > 0 ? t('authUi.pendingBytesHint', { pending: formatFileSize(pending, 1) }) : '';
});

const severityClass = computed(() => {
  const pct = authStore.storagePercent;
  if (pct >= 95) return 'storage-bar--danger';
  if (pct >= 80) return 'storage-bar--warn';
  return '';
});

const inactivityDays = computed(() =>
  props.showPolicyNotice ? (authStore.cloudStatus?.inactivityExpiryDays ?? null) : null,
);
</script>

<template>
  <div class="space-y-1.5">
    <div class="flex flex-wrap items-center justify-between gap-1 text-xs text-moon/70">
      <span>{{ t('authUi.cloudStorage') }}</span>
      <span class="tabular-nums">
        {{ storageLabel }}
        <span v-if="pendingLabel" class="text-moon/50 ml-1">({{ pendingLabel }})</span>
      </span>
    </div>
    <ProgressBar
      :value="authStore.storagePercent"
      :show-value="false"
      :class="severityClass"
      style="height: 6px"
    />
    <p v-if="inactivityDays" class="text-xs text-moon/55 m-0 leading-relaxed">
      <i class="pi pi-clock mr-1" aria-hidden="true" />{{
        t('authUi.inactivityExpiryHint', { days: inactivityDays })
      }}
    </p>
  </div>
</template>

<style scoped>
.storage-bar--warn :deep(.p-progressbar-value) {
  background: #f59e0b;
}
.storage-bar--danger :deep(.p-progressbar-value) {
  background: #ef4444;
}
</style>
