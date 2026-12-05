<template>
  <section class="rounded-xl border border-white/10 bg-white/[0.03] p-4 sm:p-5 space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h2 class="text-base font-semibold text-moon m-0">
        {{ t('authUi.admin.usersTitle') }}
        <span class="text-xs font-normal text-moon/55 ml-1">({{ totalUsers }})</span>
      </h2>
      <div class="flex flex-wrap items-center gap-2">
        <InputText
          :model-value="searchQuery"
          :placeholder="t('authUi.admin.searchPlaceholder')"
          size="small"
          class="w-56"
          @update:model-value="(val) => emit('update:searchQuery', val ?? '')"
          @keyup.enter="emit('search')"
        />
        <Select
          :model-value="sortBy"
          :options="sortOptions"
          option-label="label"
          option-value="value"
          size="small"
          class="w-44"
          @update:model-value="(val) => emit('update:sortBy', val)"
        />
        <Button
          icon="pi pi-search"
          size="small"
          outlined
          :aria-label="t('authUi.admin.searchPlaceholder')"
          @click="emit('search')"
        />
      </div>
    </div>

    <div class="overflow-x-auto">
      <table class="w-full text-left border-collapse text-xs">
        <thead>
          <tr class="border-b border-white/10 text-moon/60">
            <th class="py-2 pr-3 font-medium">{{ t('authUi.admin.colUser') }}</th>
            <th class="py-2 px-3 font-medium">{{ t('authUi.admin.colPlan') }}</th>
            <th class="py-2 px-3 font-medium">{{ t('authUi.admin.colStorage') }}</th>
            <th class="py-2 px-3 font-medium">{{ t('authUi.admin.colLastSynced') }}</th>
            <th class="py-2 px-3 font-medium">{{ t('authUi.admin.colStatus') }}</th>
            <th class="py-2 pl-3 font-medium text-right">{{ t('authUi.admin.colActions') }}</th>
          </tr>
        </thead>
        <tbody v-if="users.length > 0">
          <tr
            v-for="row in users"
            :key="row.id"
            class="border-b border-white/[0.06] hover:bg-white/[0.02]"
          >
            <td class="py-2.5 pr-3">
              <div class="font-medium text-moon/95">{{ row.displayName }}</div>
              <div class="text-moon/55">{{ row.email }}</div>
            </td>
            <td class="py-2.5 px-3">
              <Tag :value="t(getPlanLabelKey(row.plan))" severity="secondary" />
            </td>
            <td class="py-2.5 px-3 min-w-[160px]">
              <div class="tabular-nums text-moon/85 mb-1">
                {{ formatFileSize(row.committedBytes, 1) }} /
                {{ formatFileSize(row.effectiveQuotaBytes, 0) }}
              </div>
              <ProgressBar :value="storagePercent(row)" :show-value="false" style="height: 4px" />
            </td>
            <td class="py-2.5 px-3 text-moon/70 tabular-nums whitespace-nowrap">
              {{ formatSynced(row.lastSyncedAt) }}
            </td>
            <td class="py-2.5 px-3">
              <Tag :value="statusLabel(row)" :severity="statusSeverity(row)" />
            </td>
            <td class="py-2.5 pl-3 text-right whitespace-nowrap">
              <div class="inline-flex items-center gap-1.5">
                <Button
                  :label="t('authUi.admin.editUser')"
                  size="small"
                  outlined
                  @click="emit('edit', row)"
                />
                <Button
                  :label="t('authUi.admin.clearLibrary')"
                  size="small"
                  severity="warn"
                  outlined
                  :disabled="hasNoCloudData(row)"
                  @click="emit('clearLibrary', row)"
                />
                <Button
                  :label="toggleLabel(row)"
                  size="small"
                  :severity="toggleSeverity(row)"
                  outlined
                  :disabled="isSelf(row)"
                  @click="emit('toggleDisable', row)"
                />
              </div>
            </td>
          </tr>
        </tbody>
        <tbody v-else>
          <tr>
            <td colspan="6" class="py-6 text-center text-moon/55">
              {{ t('authUi.admin.emptyUsers') }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div
      v-if="showPagination"
      class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/10 text-xs text-moon/65"
    >
      <span class="tabular-nums">
        {{ t('authUi.admin.pageRange', { start: pageStart, end: pageEnd, total: totalUsers }) }}
      </span>
      <div class="inline-flex items-center gap-2">
        <Button
          :label="t('authUi.admin.prevPage')"
          icon="pi pi-chevron-left"
          size="small"
          outlined
          :disabled="!hasPrev"
          @click="emit('prevPage')"
        />
        <Button
          :label="t('authUi.admin.nextPage')"
          icon="pi pi-chevron-right"
          icon-pos="right"
          size="small"
          outlined
          :disabled="!hasMore"
          @click="emit('nextPage')"
        />
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import InputText from 'primevue/inputtext';
import ProgressBar from 'primevue/progressbar';
import Select from 'primevue/select';
import Tag from 'primevue/tag';
import type { AdminUserRow, AdminUserSort } from 'src/services/admin-service';
import { formatFileSize } from 'src/utils/format';
import { getPlanLabelKey } from 'src/utils/plan-label';

const props = defineProps<{
  users: AdminUserRow[];
  totalUsers: number;
  offset: number;
  limit: number;
  hasPrev: boolean;
  hasMore: boolean;
  currentUserId: string;
  searchQuery: string;
  sortBy: AdminUserSort;
}>();

const emit = defineEmits<{
  'update:searchQuery': [value: string];
  'update:sortBy': [value: AdminUserSort];
  search: [];
  prevPage: [];
  nextPage: [];
  edit: [user: AdminUserRow];
  clearLibrary: [user: AdminUserRow];
  toggleDisable: [user: AdminUserRow];
}>();

const { t, locale } = useI18n();

const sortOptions = computed(() => [
  { label: t('authUi.admin.sortBytes'), value: 'bytes' as const },
  { label: t('authUi.admin.sortCreated'), value: 'created' as const },
  { label: t('authUi.admin.sortSynced'), value: 'synced' as const },
]);

const showPagination = computed(() => props.totalUsers > props.limit || props.offset > 0);
const pageStart = computed(() => (props.users.length === 0 ? 0 : props.offset + 1));
const pageEnd = computed(() => props.offset + props.users.length);

const formatSynced = (ts: number | null): string =>
  ts ? new Date(ts).toLocaleString(locale.value) : t('authUi.admin.neverSynced');

const storagePercent = (row: AdminUserRow): number => {
  if (row.effectiveQuotaBytes <= 0) return 100;
  return Math.min(100, Math.round((row.committedBytes / row.effectiveQuotaBytes) * 100));
};

const statusLabel = (row: AdminUserRow): string =>
  row.disabledAt === null ? t('authUi.admin.statusActive') : t('authUi.admin.statusDisabled');

const statusSeverity = (row: AdminUserRow): 'success' | 'danger' =>
  row.disabledAt === null ? 'success' : 'danger';

const toggleLabel = (row: AdminUserRow): string =>
  row.disabledAt === null ? t('authUi.admin.disableUser') : t('authUi.admin.enableUser');

const toggleSeverity = (row: AdminUserRow): 'danger' | 'secondary' =>
  row.disabledAt === null ? 'danger' : 'secondary';

const hasNoCloudData = (row: AdminUserRow): boolean =>
  row.committedBytes === 0 && row.pendingBytes === 0;

const isSelf = (row: AdminUserRow): boolean => row.id === props.currentUserId;
</script>
