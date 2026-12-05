<template>
  <div :class="gridClass">
    <div class="rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-1">
      <div class="text-xs text-moon/60">{{ t('authUi.admin.kpiTotalUsers') }}</div>
      <div class="text-2xl font-semibold text-moon tabular-nums">{{ overview.totalUsers }}</div>
      <div class="text-xs text-moon/55">
        {{ t('authUi.admin.kpiGrowth', { d7: overview.newUsers7d, d30: overview.newUsers30d }) }}
      </div>
    </div>

    <div class="rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-1">
      <div class="text-xs text-moon/60">{{ t('authUi.admin.kpiActiveSessions') }}</div>
      <div class="text-2xl font-semibold text-moon tabular-nums">
        {{ overview.activeSessions }}
      </div>
    </div>

    <div class="rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-1.5">
      <div class="text-xs text-moon/60">{{ t('authUi.admin.kpiR2Used') }}</div>
      <div class="text-2xl font-semibold text-moon tabular-nums">
        {{ formatFileSize(r2TotalUsed, 1) }}
      </div>
      <ProgressBar :value="r2Percent" :show-value="false" style="height: 5px" />
      <div class="text-xs text-moon/55">
        {{
          t('authUi.admin.kpiR2Cap', {
            used: formatFileSize(r2TotalUsed, 1),
            cap: formatFileSize(overview.r2FreeTierBytes, 0),
            users: overview.usersWithCloudData,
          })
        }}
      </div>
    </div>

    <div class="rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-1">
      <div class="text-xs text-moon/60">{{ t('authUi.admin.kpiPendingAndInactive') }}</div>
      <div class="text-2xl font-semibold text-moon tabular-nums">
        {{ overview.inactiveFreeLibrariesCount }}
      </div>
      <div class="text-xs text-moon/55">
        {{
          t('authUi.admin.kpiInactiveFree', {
            pending: formatFileSize(overview.totalPendingBytes, 1),
            inactive: overview.inactiveFreeLibrariesCount,
          })
        }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import ProgressBar from 'primevue/progressbar';
import type { AdminOverview } from 'src/services/admin-service';
import { formatFileSize } from 'src/utils/format';

const props = withDefaults(
  defineProps<{
    overview: AdminOverview;
    r2TotalUsed: number;
    r2Percent: number;
    compact?: boolean;
  }>(),
  { compact: false },
);

const { t } = useI18n();
const gridClass = computed(() =>
  props.compact ? 'grid grid-cols-2 gap-3' : 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3',
);
</script>
