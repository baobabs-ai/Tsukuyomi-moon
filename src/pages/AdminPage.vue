<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import ConfirmDialog from 'primevue/confirmdialog';
import Message from 'primevue/message';
import ProgressBar from 'primevue/progressbar';
import { useConfirm } from 'primevue/useconfirm';
import AdminEditUserDialog from 'src/components/admin/AdminEditUserDialog.vue';
import AdminMaintenanceSection from 'src/components/admin/AdminMaintenanceSection.vue';
import AdminUsersSection from 'src/components/admin/AdminUsersSection.vue';
import {
  AdminService,
  type AdminAuditLogRow,
  type AdminOverview,
  type AdminUserRow,
  type AdminUserSort,
} from 'src/services/admin-service';
import { useAuthStore } from 'src/stores/auth';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { formatFileSize } from 'src/utils/format';

const { t } = useI18n();
const router = useRouter();
const authStore = useAuthStore();
const toast = useToastWithHistory();
const confirm = useConfirm();

const loading = ref(false);
const errorMessage = ref('');
const overview = ref<AdminOverview | null>(null);
const users = ref<AdminUserRow[]>([]);
const totalUsers = ref(0);
const auditLogs = ref<AdminAuditLogRow[]>([]);

const searchQuery = ref('');
const sortBy = ref<AdminUserSort>('bytes');
const runningMaintenance = ref(false);
const editVisible = ref(false);
const editingUser = ref<AdminUserRow | null>(null);
const savingUser = ref(false);

const isAdmin = computed(() => authStore.user?.isAdmin === true);
const currentUserId = computed(() => authStore.user?.id ?? '');

const r2TotalUsed = computed(
  () => (overview.value?.totalCommittedBytes ?? 0) + (overview.value?.totalPendingBytes ?? 0),
);

const r2Percent = computed(() => {
  const cap = overview.value?.r2FreeTierBytes ?? 0;
  if (cap <= 0) return 0;
  return Math.min(100, Math.round((r2TotalUsed.value / cap) * 100));
});

const notifyError = (error: unknown) => {
  toast.add({
    severity: 'error',
    summary: error instanceof Error ? error.message : String(error),
    life: 4000,
  });
};

const loadUsers = async () => {
  const res = await AdminService.listUsers({
    q: searchQuery.value,
    sort: sortBy.value,
    limit: 50,
    offset: 0,
  });
  users.value = res.users;
  totalUsers.value = res.total;
};

const loadAll = async () => {
  if (!isAdmin.value) return;
  loading.value = true;
  errorMessage.value = '';
  try {
    const [ov, usersRes, logs] = await Promise.all([
      AdminService.getOverview(),
      AdminService.listUsers({ q: searchQuery.value, sort: sortBy.value, limit: 50, offset: 0 }),
      AdminService.getAuditLogs(50),
    ]);
    overview.value = ov;
    users.value = usersRes.users;
    totalUsers.value = usersRes.total;
    auditLogs.value = logs;
  } catch (error) {
    errorMessage.value = t('authUi.admin.loadError', {
      detail: error instanceof Error ? error.message : String(error),
    });
  } finally {
    loading.value = false;
  }
};

watch(
  () => [authStore.checked, isAdmin.value] as const,
  ([checked, allowed]) => {
    if (!checked) return;
    if (!allowed) {
      void router.replace('/');
      return;
    }
    void loadAll();
  },
  { immediate: true },
);

watch(sortBy, () => {
  if (isAdmin.value) void loadUsers();
});

onMounted(() => {
  if (authStore.checked && isAdmin.value) {
    void loadAll();
  }
});

const openEditDialog = (row: AdminUserRow) => {
  editingUser.value = row;
  editVisible.value = true;
};

const handleSaveUser = async (payload: {
  userId: string;
  plan: string;
  quotaBytes: number | null;
}) => {
  const targetEmail = editingUser.value?.email ?? payload.userId;
  savingUser.value = true;
  try {
    await AdminService.patchUser(payload.userId, {
      plan: payload.plan,
      quotaBytes: payload.quotaBytes,
    });
    editVisible.value = false;
    toast.add({
      severity: 'success',
      summary: t('authUi.admin.actionUpdated', { email: targetEmail }),
      life: 3000,
    });
    await loadAll();
  } catch (error) {
    notifyError(error);
  } finally {
    savingUser.value = false;
  }
};

const runConfirmedAction = async (work: () => Promise<void>, successMessage: string) => {
  try {
    await work();
    toast.add({ severity: 'success', summary: successMessage, life: 3500 });
    await loadAll();
  } catch (error) {
    notifyError(error);
  }
};

const confirmClearLibrary = (row: AdminUserRow) => {
  confirm.require({
    group: 'admin',
    header: t('authUi.admin.confirmClearHeader'),
    message: t('authUi.admin.confirmClearMessage', { email: row.email }),
    icon: 'pi pi-exclamation-triangle',
    rejectProps: { label: t('authUi.admin.cancel'), severity: 'secondary', outlined: true },
    acceptProps: { label: t('authUi.admin.clearLibrary'), severity: 'danger' },
    accept: () => {
      void runConfirmedAction(
        () => AdminService.clearUserLibrary(row.id),
        t('authUi.admin.actionCleared', { email: row.email }),
      );
    },
  });
};

const confirmToggleDisable = (row: AdminUserRow) => {
  const disabling = row.disabledAt === null;
  confirm.require({
    group: 'admin',
    header: t(
      disabling ? 'authUi.admin.confirmDisableHeader' : 'authUi.admin.confirmEnableHeader',
    ),
    message: t(
      disabling ? 'authUi.admin.confirmDisableMessage' : 'authUi.admin.confirmEnableMessage',
      { email: row.email },
    ),
    icon: 'pi pi-exclamation-triangle',
    rejectProps: { label: t('authUi.admin.cancel'), severity: 'secondary', outlined: true },
    acceptProps: {
      label: t(disabling ? 'authUi.admin.disableUser' : 'authUi.admin.enableUser'),
      severity: disabling ? 'danger' : 'primary',
    },
    accept: () => {
      void runConfirmedAction(
        () => AdminService.patchUser(row.id, { disabled: disabling }),
        t(disabling ? 'authUi.admin.actionDisabled' : 'authUi.admin.actionEnabled', {
          email: row.email,
        }),
      );
    },
  });
};

const handleRunMaintenance = async () => {
  runningMaintenance.value = true;
  try {
    const result = await AdminService.runMaintenance();
    toast.add({
      severity: 'success',
      summary: t('authUi.admin.runMaintenance'),
      detail: t('authUi.admin.maintenanceSuccess', {
        blobs: result.blobsDeleted,
        libraries: result.inactiveLibrariesPurged,
      }),
      life: 4500,
    });
    await loadAll();
  } catch (error) {
    notifyError(error);
  } finally {
    runningMaintenance.value = false;
  }
};
</script>

<template>
  <div v-if="isAdmin" class="max-w-6xl mx-auto px-4 sm:px-6 py-6 space-y-6">
    <header class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 class="text-xl font-semibold text-moon m-0 flex items-center gap-2">
          <i class="pi pi-shield text-tsukuyomi-400" aria-hidden="true" />
          <span>{{ t('authUi.admin.title') }}</span>
        </h1>
        <p class="text-sm text-moon/65 mt-1 mb-0">{{ t('authUi.admin.subtitle') }}</p>
      </div>
      <Button
        :label="t('authUi.admin.refresh')"
        icon="pi pi-refresh"
        size="small"
        outlined
        :loading="loading"
        @click="loadAll"
      />
    </header>

    <Message severity="info" :closable="false">
      {{ t('authUi.admin.privacyNote') }}
    </Message>

    <Message v-if="errorMessage" severity="error" :closable="false">
      {{ errorMessage }}
    </Message>

    <!-- KPI Cards -->
    <section v-if="overview" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      <div class="rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-1">
        <div class="text-xs text-moon/60">{{ t('authUi.admin.kpiTotalUsers') }}</div>
        <div class="text-2xl font-semibold text-moon tabular-nums">{{ overview.totalUsers }}</div>
        <div class="text-xs text-moon/55 tabular-nums">
          {{ t('authUi.admin.kpiGrowth', { d7: overview.newUsers7d, d30: overview.newUsers30d }) }}
        </div>
      </div>

      <div class="rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-1">
        <div class="text-xs text-moon/60">{{ t('authUi.admin.kpiActiveSessions') }}</div>
        <div class="text-2xl font-semibold text-moon tabular-nums">
          {{ overview.activeSessions }}
        </div>
        <div class="text-xs text-moon/55 tabular-nums">
          {{
            t('authUi.admin.kpiR2Cap', {
              used: formatFileSize(r2TotalUsed, 1),
              cap: formatFileSize(overview.r2FreeTierBytes, 0),
              users: overview.usersWithCloudData,
            })
          }}
        </div>
      </div>

      <div class="rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-2">
        <div class="text-xs text-moon/60">{{ t('authUi.admin.kpiR2Used') }}</div>
        <div class="text-2xl font-semibold text-moon tabular-nums">
          {{ formatFileSize(r2TotalUsed, 1) }}
        </div>
        <ProgressBar :value="r2Percent" :show-value="false" style="height: 6px" />
      </div>

      <div class="rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-1">
        <div class="text-xs text-moon/60">{{ t('authUi.admin.kpiPendingAndInactive') }}</div>
        <div class="text-2xl font-semibold text-moon tabular-nums">
          {{ overview.inactiveFreeLibrariesCount }}
        </div>
        <div class="text-xs text-moon/55 tabular-nums">
          {{
            t('authUi.admin.kpiInactiveFree', {
              pending: formatFileSize(overview.totalPendingBytes, 1),
              inactive: overview.inactiveFreeLibrariesCount,
            })
          }}
        </div>
      </div>
    </section>

    <AdminUsersSection
      v-model:search-query="searchQuery"
      v-model:sort-by="sortBy"
      :users="users"
      :total-users="totalUsers"
      :current-user-id="currentUserId"
      @search="loadUsers"
      @edit="openEditDialog"
      @clear-library="confirmClearLibrary"
      @toggle-disable="confirmToggleDisable"
    />

    <AdminMaintenanceSection
      :audit-logs="auditLogs"
      :running-maintenance="runningMaintenance"
      @run-maintenance="handleRunMaintenance"
    />

    <AdminEditUserDialog
      v-model:visible="editVisible"
      :user="editingUser"
      :saving="savingUser"
      @save="handleSaveUser"
    />

    <ConfirmDialog group="admin" />
  </div>
</template>
