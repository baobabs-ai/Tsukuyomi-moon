import { acceptHMRUpdate, defineStore } from 'pinia';
import type { AppLocale } from 'src/models/locale';
import { AuthService, type AuthProviders, type AuthUser } from 'src/services/auth-service';
import { CloudSyncService, type CloudSyncStatus } from 'src/services/cloud-sync-service';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useBooksStore } from 'src/stores/books';
import { useCoverHistoryStore } from 'src/stores/cover-history';
import { useSettingsStore } from 'src/stores/settings';
import { getDB } from 'src/utils/indexed-db';
import { formatFileSize } from 'src/utils/format';
import { isElectron } from 'src/utils/platform';

const CLOUD_OWNER_STORAGE_KEY = 'saltedfish-cloud-owner';

const USER_WORKSPACE_STORES = [
  'books',
  'chapter-contents',
  'memories',
  'ai-models',
  'cover-history',
  'book-revisions',
  'sync-chapter-baselines',
  'full-text-indexes',
  'chapter-embeddings',
  'entity-operations',
  'sync-metadata',
  'import-tasks',
  'import-sources',
  'import-resources',
  'import-events',
  'import-operations',
  'task-queue',
  'book-details-ui',
] as const;

export type AuthDialogMode = 'login' | 'register' | 'account';

function readStoredOwner(): string {
  try {
    return typeof localStorage !== 'undefined'
      ? (localStorage.getItem(CLOUD_OWNER_STORAGE_KEY) ?? '')
      : '';
  } catch {
    return '';
  }
}

function writeStoredOwner(userId: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (userId) localStorage.setItem(CLOUD_OWNER_STORAGE_KEY, userId);
    else localStorage.removeItem(CLOUD_OWNER_STORAGE_KEY);
  } catch {
    // ignore storage errors in restricted environments
  }
}

async function clearUserWorkspaceStores(preserveLocale?: AppLocale): Promise<void> {
  const db = await getDB();
  for (const storeName of USER_WORKSPACE_STORES) {
    const tx = db.transaction(storeName, 'readwrite');
    await tx.objectStore(storeName).clear();
    await tx.done;
  }

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('tsukuyomi-book-details-ui');
    }
  } catch {
    // ignore
  }

  const booksStore = useBooksStore();
  const aiModelsStore = useAIModelsStore();
  const coverHistoryStore = useCoverHistoryStore();
  const settingsStore = useSettingsStore();

  booksStore.books = [];
  aiModelsStore.models = [];
  coverHistoryStore.covers = [];
  await settingsStore.resetLocalSettingsForSignOut(preserveLocale);
  writeStoredOwner(null);
}

export const useAuthStore = defineStore('auth', {
  state: () => ({
    user: null as AuthUser | null,
    checked: false,
    loading: false,
    backendAvailable: false,
    providers: { google: false } as AuthProviders,
    cloudStatus: null as CloudSyncStatus | null,
    dialogVisible: false,
    dialogMode: 'login' as AuthDialogMode,
  }),

  getters: {
    isAuthenticated: (state): boolean => state.user !== null,
    userInitial: (state): string => {
      const label = state.user?.displayName?.trim() || state.user?.email?.trim() || '?';
      return label.charAt(0).toUpperCase();
    },
    storagePercent: (state): number => {
      const status = state.cloudStatus;
      if (!status || status.quotaBytes <= 0) return 0;
      return Math.min(100, Math.round((status.totalBytes / status.quotaBytes) * 100));
    },
    storageUsageVars: (
      state,
    ): { used: string; quota: string; entries: number } | null => {
      const status = state.cloudStatus;
      if (!status) return null;
      return {
        used: formatFileSize(status.totalBytes, 1),
        quota: formatFileSize(status.quotaBytes, 0),
        entries: status.entryCount,
      };
    },
  },

  actions: {
    openDialog(mode?: AuthDialogMode): void {
      this.dialogMode = mode ?? (this.user ? 'account' : 'login');
      this.dialogVisible = true;
      if (this.user) {
        void this.refreshCloudStatus();
      }
    },

    closeDialog(): void {
      this.dialogVisible = false;
    },

    async activateCloudForUser(user: AuthUser): Promise<{ switchedAccount: boolean }> {
      const settingsStore = useSettingsStore();
      if (!settingsStore.isLoaded) await settingsStore.loadSettings();

      const previousOwner = readStoredOwner() || settingsStore.cloudSync.syncParams.userId || '';
      const switchedAccount = Boolean(previousOwner && previousOwner !== user.id);

      if (switchedAccount) {
        await clearUserWorkspaceStores(settingsStore.uiLocale);
      }

      const isSameOwner = previousOwner === user.id;
      await settingsStore.updateCloudSync({
        enabled: true,
        syncParams: {
          userId: user.id,
          email: user.email,
        },
        ...(!isSameOwner
          ? {
              lastSyncTime: 0,
              lastRemoteETag: '',
              knownRemoteHashes: {},
              knownRemoteEntries: {},
              knownRemoteTombstones: {},
              forceSyncMode: { active: false },
            }
          : {}),
      });
      writeStoredOwner(user.id);
      return { switchedAccount };
    },

    async initSession(): Promise<AuthUser | null> {
      if (isElectron()) {
        this.checked = true;
        this.backendAvailable = false;
        this.user = null;
        return null;
      }

      this.loading = true;
      try {
        const session = await AuthService.getSession();
        this.backendAvailable = session.available;
        this.providers = session.providers;
        this.user = session.user;
        this.checked = true;

        const settingsStore = useSettingsStore();
        if (!settingsStore.isLoaded) await settingsStore.loadSettings();

        if (session.authenticated && session.user) {
          await this.activateCloudForUser(session.user);
          void this.refreshCloudStatus();
          return session.user;
        }

        if (settingsStore.cloudSync.enabled) {
          await settingsStore.setCloudSyncEnabled(false);
        }
        return null;
      } finally {
        this.loading = false;
      }
    },

    async completeAuth(
      pending: Promise<{ ok: boolean; user?: AuthUser; providers?: AuthProviders; error?: string; code?: string }>,
    ): Promise<{ ok: boolean; error?: string; code?: string }> {
      this.loading = true;
      try {
        const res = await pending;
        if (!res.ok || !res.user) {
          return {
            ok: false,
            ...(res.error ? { error: res.error } : {}),
            ...(res.code ? { code: res.code } : {}),
          };
        }
        this.backendAvailable = true;
        if (res.providers) this.providers = res.providers;
        this.user = res.user;
        await this.activateCloudForUser(res.user);
        this.dialogMode = 'account';
        void this.refreshCloudStatus();
        return { ok: true };
      } finally {
        this.loading = false;
      }
    },

    register(input: {
      email: string;
      password: string;
      displayName?: string;
    }): Promise<{ ok: boolean; error?: string; code?: string }> {
      return this.completeAuth(AuthService.register(input));
    },

    login(input: {
      email: string;
      password: string;
    }): Promise<{ ok: boolean; error?: string; code?: string }> {
      return this.completeAuth(AuthService.login(input));
    },

    async logout(): Promise<void> {
      this.loading = true;
      try {
        const settingsStore = useSettingsStore();
        const currentLocale = settingsStore.uiLocale;
        await AuthService.logout();
        await clearUserWorkspaceStores(currentLocale);
        this.user = null;
        this.cloudStatus = null;
        this.dialogVisible = false;
      } finally {
        this.loading = false;
      }
    },

    async refreshCloudStatus(): Promise<CloudSyncStatus | null> {
      if (!this.user) {
        this.cloudStatus = null;
        return null;
      }
      const status = await CloudSyncService.getStatus();
      this.cloudStatus = status;
      return status;
    },

    async deleteCloudLibrary(): Promise<boolean> {
      if (!this.user) return false;
      const ok = await CloudSyncService.deleteRemoteLibrary();
      if (!ok) return false;

      const settingsStore = useSettingsStore();
      await settingsStore.updateCloudSync({
        lastSyncTime: 0,
        lastRemoteETag: '',
        knownRemoteHashes: {},
        knownRemoteEntries: {},
        knownRemoteTombstones: {},
        forceSyncMode: { active: false },
      });
      await this.refreshCloudStatus();
      return true;
    },
  },
});

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useAuthStore, import.meta.hot));
}
