import { computed, inject, provide, ref, watch, type InjectionKey } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { useConfirm } from 'primevue/useconfirm';
import { useAuthStore } from 'src/stores/auth';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import {
  AdminService,
  type AdminAuditLogRow,
  type AdminOverview,
  type AdminUserRow,
  type AdminUserSort,
} from 'src/services/admin-service';

const ADMIN_USERS_PAGE_SIZE = 50;

function createAdminPageState() {
  const { t } = useI18n();
  const router = useRouter();
  const authStore = useAuthStore();
  const confirm = useConfirm();
  const toast = useToastWithHistory();

  const loading = ref(true);
  const errorMessage = ref('');
  const overview = ref<AdminOverview | null>(null);
  const users = ref<AdminUserRow[]>([]);
  const totalUsers = ref(0);
  const auditLogs = ref<AdminAuditLogRow[]>([]);

  const searchQuery = ref('');
  const sortBy = ref<AdminUserSort>('bytes');
  const limit = ref(ADMIN_USERS_PAGE_SIZE);
  const offset = ref(0);
  const runningMaintenance = ref(false);

  const editVisible = ref(false);
  const editingUser = ref<AdminUserRow | null>(null);
  const savingUser = ref(false);

  const isAdmin = computed(() => authStore.user?.isAdmin === true);
  const currentUserId = computed(() => authStore.user?.id ?? '');
  const hasPrev = computed(() => offset.value > 0);
  const hasMore = computed(() => offset.value + users.value.length < totalUsers.value);

  const r2TotalUsed = computed(() =>
    overview.value ? overview.value.totalCommittedBytes + overview.value.totalPendingBytes : 0,
  );
  const r2Percent = computed(() => {
    if (!overview.value || overview.value.r2FreeTierBytes <= 0) return 0;
    return Math.min(100, Math.round((r2TotalUsed.value / overview.value.r2FreeTierBytes) * 100));
  });

  const notifyError = (error: unknown) => {
    toast.add({
      severity: 'error',
      summary: error instanceof Error ? error.message : String(error),
      life: 4000,
    });
  };

  const loadAll = async (): Promise<void> => {
    if (!isAdmin.value) return;
    loading.value = true;
    errorMessage.value = '';
    try {
      const [ov, list, logs] = await Promise.all([
        AdminService.getOverview(),
        AdminService.listUsers({
          q: searchQuery.value,
          sort: sortBy.value,
          limit: limit.value,
          offset: offset.value,
        }),
        AdminService.getAuditLogs(50),
      ]);
      overview.value = ov;
      users.value = list.users;
      totalUsers.value = list.total;
      auditLogs.value = logs;
    } catch (error) {
      errorMessage.value = t('authUi.admin.loadError', {
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      loading.value = false;
    }
  };

  const loadUsers = async (): Promise<void> => {
    if (!isAdmin.value) return;
    try {
      const list = await AdminService.listUsers({
        q: searchQuery.value,
        sort: sortBy.value,
        limit: limit.value,
        offset: offset.value,
      });
      users.value = list.users;
      totalUsers.value = list.total;
    } catch (error) {
      notifyError(error);
    }
  };

  const searchUsers = async (): Promise<void> => {
    offset.value = 0;
    await loadUsers();
  };

  const nextPage = async (): Promise<void> => {
    if (!hasMore.value) return;
    offset.value += limit.value;
    await loadUsers();
  };

  const prevPage = async (): Promise<void> => {
    if (!hasPrev.value) return;
    offset.value = Math.max(0, offset.value - limit.value);
    await loadUsers();
  };

  const openEditDialog = (user: AdminUserRow): void => {
    editingUser.value = user;
    editVisible.value = true;
  };

  const handleSaveUser = async (payload: {
    userId: string;
    plan: string;
    quotaBytes: number | null;
  }): Promise<void> => {
    savingUser.value = true;
    try {
      await AdminService.patchUser(payload.userId, {
        plan: payload.plan,
        quotaBytes: payload.quotaBytes,
      });
      editVisible.value = false;
      toast.add({
        severity: 'success',
        summary: t('authUi.admin.actionUpdated', { email: editingUser.value?.email ?? '' }),
        life: 3000,
      });
      await loadAll();
    } catch (error) {
      notifyError(error);
    } finally {
      savingUser.value = false;
    }
  };

  const confirmClearLibrary = (user: AdminUserRow): void => {
    confirm.require({
      group: 'admin',
      header: t('authUi.admin.confirmClearHeader'),
      message: t('authUi.admin.confirmClearMessage', { email: user.email }),
      icon: 'pi pi-exclamation-triangle',
      acceptProps: { label: t('authUi.admin.clearLibrary'), severity: 'danger' },
      rejectProps: { label: t('authUi.admin.cancel'), severity: 'secondary', outlined: true },
      accept: () => {
        void (async () => {
          try {
            await AdminService.clearUserLibrary(user.id);
            toast.add({
              severity: 'success',
              summary: t('authUi.admin.actionCleared', { email: user.email }),
              life: 3000,
            });
            await loadAll();
          } catch (error) {
            notifyError(error);
          }
        })();
      },
    });
  };

  const confirmToggleDisable = (user: AdminUserRow): void => {
    const disabling = user.disabledAt === null;
    confirm.require({
      group: 'admin',
      header: disabling
        ? t('authUi.admin.confirmDisableHeader')
        : t('authUi.admin.confirmEnableHeader'),
      message: disabling
        ? t('authUi.admin.confirmDisableMessage', { email: user.email })
        : t('authUi.admin.confirmEnableMessage', { email: user.email }),
      icon: 'pi pi-exclamation-triangle',
      acceptProps: {
        label: disabling ? t('authUi.admin.disableUser') : t('authUi.admin.enableUser'),
        severity: disabling ? 'danger' : 'primary',
      },
      rejectProps: { label: t('authUi.admin.cancel'), severity: 'secondary', outlined: true },
      accept: () => {
        void (async () => {
          try {
            await AdminService.patchUser(user.id, { disabled: disabling });
            toast.add({
              severity: 'success',
              summary: disabling
                ? t('authUi.admin.actionDisabled', { email: user.email })
                : t('authUi.admin.actionEnabled', { email: user.email }),
              life: 3000,
            });
            await loadAll();
          } catch (error) {
            notifyError(error);
          }
        })();
      },
    });
  };

  const handleRunMaintenance = async (): Promise<void> => {
    runningMaintenance.value = true;
    try {
      const res = await AdminService.runMaintenance();
      toast.add({
        severity: 'success',
        summary: t('authUi.admin.maintenanceSuccess', {
          blobs: res.blobsDeleted,
          libraries: res.inactiveLibrariesPurged,
        }),
        life: 4000,
      });
      await loadAll();
    } catch (error) {
      notifyError(error);
    } finally {
      runningMaintenance.value = false;
    }
  };

  // Single reactive entry point: redirects non-admins and triggers loadAll() exactly once.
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
    if (!isAdmin.value) return;
    offset.value = 0;
    void loadUsers();
  });

  return {
    loading,
    errorMessage,
    overview,
    users,
    totalUsers,
    auditLogs,
    searchQuery,
    sortBy,
    limit,
    offset,
    hasPrev,
    hasMore,
    runningMaintenance,
    editVisible,
    editingUser,
    savingUser,
    isAdmin,
    currentUserId,
    r2TotalUsed,
    r2Percent,
    loadAll,
    loadUsers,
    searchUsers,
    nextPage,
    prevPage,
    openEditDialog,
    handleSaveUser,
    confirmClearLibrary,
    confirmToggleDisable,
    handleRunMaintenance,
  };
}

type AdminPageContext = ReturnType<typeof createAdminPageState>;
const ADMIN_PAGE_KEY: InjectionKey<AdminPageContext> = Symbol('admin-page');

export function provideAdminPage(): AdminPageContext {
  const ctx = createAdminPageState();
  provide(ADMIN_PAGE_KEY, ctx);
  return ctx;
}

export function injectAdminPage(): AdminPageContext {
  const ctx = inject(ADMIN_PAGE_KEY);
  if (!ctx) {
    throw new Error('injectAdminPage() must be called inside AdminPage');
  }
  return ctx;
}
