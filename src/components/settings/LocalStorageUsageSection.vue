<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import ProgressBar from 'primevue/progressbar';
import SettingsSection from 'src/components/settings/form/SettingsSection.vue';
import {
  clearAIHistory,
  clearToastHistory,
  getLocalStorageUsage,
  type LocalStorageUsageReport,
} from 'src/services/local-storage-usage';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { formatFileSize } from 'src/utils/format';

const { t } = useI18n();
const toast = useToastWithHistory();

const loading = ref(false);
const clearing = ref(false);
const report = ref<LocalStorageUsageReport | null>(null);

const refreshUsage = async () => {
  loading.value = true;
  try {
    report.value = await getLocalStorageUsage();
  } finally {
    loading.value = false;
  }
};

onMounted(() => {
  void refreshUsage();
});

const browserQuotaPercent = computed(() => {
  const usage = report.value?.browserUsageBytes;
  const quota = report.value?.browserQuotaBytes;
  if (usage === null || usage === undefined || !quota || quota <= 0) return 0;
  return Math.min(100, Math.round((usage / quota) * 100));
});

const browserQuotaLabel = computed(() => {
  const usage = report.value?.browserUsageBytes;
  const quota = report.value?.browserQuotaBytes;
  if (usage === null || usage === undefined || !quota || quota <= 0) return '';
  return t('authUi.storage.browserQuota', {
    used: formatFileSize(usage, 1),
    quota: formatFileSize(quota, 0),
  });
});

const buckets = computed(() => {
  const r = report.value;
  if (!r) return [];
  return [
    {
      key: 'books',
      icon: 'pi pi-book',
      label: t('authUi.storage.booksAndChapters'),
      bytes: r.booksAndChapters.bytes,
      count: r.booksAndChapters.count,
    },
    {
      key: 'memories',
      icon: 'pi pi-sitemap',
      label: t('authUi.storage.memoriesAndIndexes'),
      bytes: r.memoriesAndIndexes.bytes,
      count: r.memoriesAndIndexes.count,
    },
    {
      key: 'logs',
      icon: 'pi pi-history',
      label: t('authUi.storage.aiHistoryAndLogs'),
      bytes: r.aiHistoryAndLogs.bytes,
      count: r.aiHistoryAndLogs.count,
    },
    {
      key: 'models',
      icon: 'pi pi-microchip-ai',
      label: t('authUi.storage.cachedModels'),
      bytes: r.cachedModels.bytes,
      count: r.cachedModels.count,
    },
  ];
});

const canClearLogs = computed(() => (report.value?.aiHistoryAndLogs.count ?? 0) > 0);

const handleClearLogs = async () => {
  if (!canClearLogs.value) {
    toast.add({
      severity: 'info',
      summary: t('authUi.storage.clearLogsEmpty'),
      life: 2500,
    });
    return;
  }

  clearing.value = true;
  const freedBytes = report.value?.aiHistoryAndLogs.bytes ?? 0;
  try {
    const [aiCleared, toastCleared] = await Promise.all([clearAIHistory(), clearToastHistory()]);
    const totalCleared = aiCleared + toastCleared;
    await refreshUsage();
    toast.add({
      severity: 'success',
      summary: t('authUi.storage.clearLogsButton'),
      detail: t('authUi.storage.clearLogsSuccess', {
        count: totalCleared,
        size: formatFileSize(freedBytes, 1),
      }),
      life: 3500,
    });
  } finally {
    clearing.value = false;
  }
};
</script>

<template>
  <SettingsSection
    :title="t('authUi.storage.sectionTitle')"
    :description="t('authUi.storage.sectionDescription')"
  >
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-moon/70">
        <span class="tabular-nums">
          {{
            browserQuotaLabel ||
            t('authUi.storage.measuredTotal', {
              used: formatFileSize(report?.measuredTotalBytes ?? 0, 1),
            })
          }}
        </span>
        <Button
          :label="t('authUi.storage.refresh')"
          icon="pi pi-refresh"
          size="small"
          text
          :loading="loading"
          @click="refreshUsage"
        />
      </div>

      <ProgressBar
        v-if="browserQuotaLabel"
        :value="browserQuotaPercent"
        :show-value="false"
        style="height: 6px"
      />

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div
          v-for="bucket in buckets"
          :key="bucket.key"
          class="flex items-center justify-between gap-3 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2.5"
        >
          <div class="flex items-center gap-2.5 min-w-0">
            <i :class="[bucket.icon, 'text-moon/60 text-sm shrink-0']" aria-hidden="true" />
            <div class="min-w-0">
              <div class="text-xs font-medium text-moon/90 truncate">{{ bucket.label }}</div>
              <div class="text-[11px] text-moon/50 tabular-nums">
                {{ t('authUi.storage.itemsCount', { count: bucket.count }) }}
              </div>
            </div>
          </div>
          <span class="text-xs font-medium text-moon/85 tabular-nums shrink-0">
            {{ formatFileSize(bucket.bytes, 1) }}
          </span>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-3 pt-1">
        <p class="text-xs text-moon/60 m-0">
          {{
            t('authUi.storage.clearLogsHint', {
              size: formatFileSize(report?.aiHistoryAndLogs.bytes ?? 0, 1),
            })
          }}
        </p>
        <Button
          :label="t('authUi.storage.clearLogsButton')"
          icon="pi pi-eraser"
          size="small"
          outlined
          :disabled="!canClearLogs || clearing"
          :loading="clearing"
          @click="handleClearLogs"
        />
      </div>
    </div>
  </SettingsSection>
</template>
