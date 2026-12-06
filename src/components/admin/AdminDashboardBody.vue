<template>
  <Message v-if="ctx.errorMessage.value" severity="error" :closable="false">
    {{ ctx.errorMessage.value }}
  </Message>

  <div
    v-if="ctx.loading.value && !ctx.overview.value"
    class="text-sm text-moon/70 py-12 text-center"
  >
    {{ t('authUi.admin.loading') }}
  </div>

  <template v-else-if="ctx.overview.value">
    <AdminKpiGrid
      :overview="ctx.overview.value"
      :r2-total-used="ctx.r2TotalUsed.value"
      :r2-percent="ctx.r2Percent.value"
      :compact="compact"
    />

    <AdminMoneySection />

    <AdminUsersSection
      v-model:search-query="ctx.searchQuery.value"
      v-model:sort-by="ctx.sortBy.value"
      :users="ctx.users.value"
      :total-users="ctx.totalUsers.value"
      :offset="ctx.offset.value"
      :limit="ctx.limit.value"
      :has-prev="ctx.hasPrev.value"
      :has-more="ctx.hasMore.value"
      :current-user-id="ctx.currentUserId.value"
      @search="ctx.searchUsers"
      @prev-page="ctx.prevPage"
      @next-page="ctx.nextPage"
      @edit="ctx.openEditDialog"
      @clear-library="ctx.confirmClearLibrary"
      @toggle-disable="ctx.confirmToggleDisable"
    />

    <AdminMaintenanceSection
      :audit-logs="ctx.auditLogs.value"
      :running-maintenance="ctx.runningMaintenance.value"
      @run-maintenance="ctx.handleRunMaintenance"
    />
  </template>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import Message from 'primevue/message';
import { injectAdminPage } from 'src/composables/admin/useAdminPage';
import AdminMoneySection from './AdminMoneySection.vue';
import AdminKpiGrid from './AdminKpiGrid.vue';
import AdminMaintenanceSection from './AdminMaintenanceSection.vue';
import AdminUsersSection from './AdminUsersSection.vue';

withDefaults(defineProps<{ compact?: boolean }>(), { compact: false });

const { t } = useI18n();
const ctx = injectAdminPage();
</script>