import { acceptHMRUpdate, defineStore } from 'pinia';
import type { AppLocale } from 'src/models/locale';
import { AuthService, type AuthProviders, type AuthUser } from 'src/services/auth-service';
import { CloudSyncService, type CloudSyncStatus } from 'src/services/cloud-sync-service';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useBooksStore } from 'src/stores/books';
import { useCoverHistoryStore } from 'src/stores/cover-history';
import { useCreditsStore } from 'src/stores/credits';
import { useSettingsStore } from 'src/stores/settings';
import { getDB } from 'src/utils/indexed-db';
import { formatFileSize } from 'src/utils/format';
import { isElectron } from 'src/utils/platform';

const CLOUD_OWNER_STORAGE_KEY = 'saltedfish-cloud-owner';
/** sessionStorage key read after a hard reload to show the right toast (set after the wipe). */
export const AUTH_NOTICE_STORAGE_KEY = 'saltedfish-auth-notice';
/**
 * Every app-owned localStorage / sessionStorage key uses one of these prefixes (current
 * `tsukuyomi-*`, legacy `luna-*`, and Salted Fish `saltedfish-*`). The UI locale survives a
 * sign-out because it is re-written into settings by `resetLocalSettingsForSignOut`.
 */
const APP_STORAGE_PREFIXES = ['tsukuyomi-', 'luna-', 'saltedfish-'] as const;

export type AuthDialogMode = 'login' | 'register' | 'account';
export type AuthNotice = 'signed-out' | 'account-switched' | 'account-switched-no-trial';

/** Indirection so tests can observe the hard reload instead of navigating jsdom. */
export const authRuntime = {
  reload(): void {
    window.location.reload();
  },
};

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

function removeAppStorageKeys(storage: Storage | undefined): void {
  if (!storage) return;
  try {
    for (let index = storage.length - 1; index >= 0; index--) {
      const key = storage.key(index);
      if (key && APP_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        storage.removeItem(key);
      }
    }
  } catch {
    // ignore storage errors in restricted environments
  }
}

/** Reads (and consumes) the one-shot notice written before the last hard reload. */
export function consumeAuthNotice(): AuthNotice | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const notice = sessionStorage.getItem(AUTH_NOTICE_STORAGE_KEY);
    sessionStorage.removeItem(AUTH_NOTICE_STORAGE_KEY);
    return notice === 'signed-out' ||
      notice === 'account-switched' ||
      notice === 'account-switched-no-trial'
      ? notice
      : null;
  } catch {
    return null;
  }
}

function reloadWithNotice(notice: AuthNotice): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(AUTH_NOTICE_STORAGE_KEY, notice);
    }
  } catch {
    // ignore storage errors in restricted environments
  }
  authRuntime.reload();
}

/**
 * Removes everything the previous account left on this device: **every** IndexedDB object
 * store (books, chapters, AI thinking/processing history, toast history, chat-adjacent UI
 * state, import drafts, Gist sync tokens, …), every app-prefixed local/session storage key,
 * and the in-memory copies of the largest stores. Callers follow up with a hard reload so no
 * other Pinia store can keep the previous user's data in memory.
 */
async function clearUserWorkspaceStores(preserveLocale?: AppLocale): Promise<void> {
  const db = await getDB();
  const storeNames = Array.from(db.objectStoreNames);
  const tx = db.transaction(storeNames, 'readwrite');
  await Promise.all([...storeNames.map((name) => tx.objectStore(name).clear()), tx.done]);

  removeAppStorageKeys(typeof localStorage !== 'undefined' ? localStorage : undefined);
  removeAppStorageKeys(typeof sessionStorage !== 'undefined' ? sessionStorage : undefined);

  const booksStore = useBooksStore();
  const aiModelsStore = useAIModelsStore();
  const coverHistoryStore = useCoverHistoryStore();
  const creditsStore = useCreditsStore();
  const settingsStore = useSettingsStore();

  booksStore.books = [];
  aiModelsStore.models = [];
  coverHistoryStore.covers = [];
  creditsStore.reset();
  await settingsStore.resetLocalSettingsForSignOut(preserveLocale);
  writeStoredOwner(null);
}

export const useAuthStore = defineStore('auth', {
  state: () => ({
    user: null as AuthUser | null,
    checked: false,
    loading: false,
    backendAvailable: false,
    providers: { google: false, turnstileSiteKey: null } as AuthProviders,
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
    storageUsageVars: (state): { used: string; quota: string; entries: number } | null => {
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

    /**
     * Points cloud sync at the signed-in account.
     * - Account switch: wipes the previous user's workspace, then hard-reloads.
     * - Explicit sign-in (or first session on this device): enables cloud sync.
     * - Page reload for the same owner: keeps the user's saved on/off choice.
     */
    async activateCloudForUser(
      user: AuthUser,
      options: { explicitSignIn: boolean; trialDenied?: boolean },
    ): Promise<{ switchedAccount: boolean }> {
      const settingsStore = useSettingsStore();
      if (!settingsStore.isLoaded) await settingsStore.loadSettings();

      const previousOwner = readStoredOwner() || settingsStore.cloudSync.syncParams.userId || '';
      const switchedAccount = Boolean(previousOwner && previousOwner !== user.id);

      if (switchedAccount) {
        await clearUserWorkspaceStores(settingsStore.uiLocale);
      }

      const isSameOwner = previousOwner === user.id;
      const keepSavedChoice = isSameOwner && !options.explicitSignIn;
      await settingsStore.updateCloudSync({
        enabled: keepSavedChoice ? settingsStore.cloudSync.enabled : true,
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
      if (switchedAccount) reloadWithNotice(options.trialDenied ? 'account-switched-no-trial' : 'account-switched');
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
          const { switchedAccount } = await this.activateCloudForUser(session.user, {
            explicitSignIn: false,
          });
          if (!switchedAccount) {
            void this.refreshCloudStatus();
            void useCreditsStore().refreshBalance();
          }
          return session.user;
        }

        useCreditsStore().reset();
        // Only a confirmed signed-out answer disables Cloud Sync. A transient outage (backend
        // unreachable) must not overwrite the user's saved choice, because a later refresh for the
        // same owner deliberately keeps whatever `enabled` value is stored.
        if (session.available && settingsStore.cloudSync.enabled) {
          await settingsStore.setCloudSyncEnabled(false);
        }
        return null;
      } finally {
        this.loading = false;
      }
    },

    async completeAuth(
      pending: Promise<{
        ok: boolean;
        user?: AuthUser;
        providers?: AuthProviders;
        trialGranted?: boolean;
        error?: string;
        code?: string;
      }>,
    ): Promise<{
      ok: boolean;
      error?: string;
      code?: string;
      reloading?: boolean;
      trialGranted?: boolean;
    }> {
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
        const { switchedAccount } = await this.activateCloudForUser(res.user, {
          explicitSignIn: true,
          trialDenied: res.trialGranted === false,
        });
        if (switchedAccount) return { ok: true, reloading: true };
        this.dialogMode = 'account';
        void this.refreshCloudStatus();
        void useCreditsStore().refreshBalance();
        return {
          ok: true,
          ...(typeof res.trialGranted === 'boolean' ? { trialGranted: res.trialGranted } : {}),
        };
      } finally {
        this.loading = false;
      }
    },

    register(input: {
      email: string;
      password: string;
      displayName?: string;
      turnstileToken?: string;
      referralCode?: string;
    }): Promise<{
      ok: boolean;
      error?: string;
      code?: string;
      reloading?: boolean;
      trialGranted?: boolean;
    }> {
      return this.completeAuth(AuthService.register(input));
    },

    login(input: {
      email: string;
      password: string;
    }): Promise<{ ok: boolean; error?: string; code?: string; reloading?: boolean }> {
      return this.completeAuth(AuthService.login(input));
    },

    /**
     * Signs out on the server first. Only when the server confirms the session is gone is
     * local data wiped and the app reloaded; on failure (HTTP 5xx, offline) nothing is
     * removed and the user stays signed in so they can retry — otherwise a still-valid
     * session cookie on a shared computer could silently reopen the account.
     */
    async logout(): Promise<{ ok: boolean }> {
      this.loading = true;
      try {
        const settingsStore = useSettingsStore();
        const currentLocale = settingsStore.uiLocale;
        const serverSignedOut = await AuthService.logout();
        if (!serverSignedOut) return { ok: false };

        await clearUserWorkspaceStores(currentLocale);
        this.user = null;
        this.cloudStatus = null;
        this.dialogVisible = false;
        reloadWithNotice('signed-out');
        return { ok: true };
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

    /**
     * Deletes the private cloud library and turns cloud sync **off**, so the next automatic
     * or manual sync cannot silently re-upload the local books into the cloud. Re-enabling
     * cloud sync is an explicit user action.
     */
    async deleteCloudLibrary(): Promise<boolean> {
      if (!this.user) return false;
      const ok = await CloudSyncService.deleteRemoteLibrary();
      if (!ok) return false;

      const settingsStore = useSettingsStore();
      await settingsStore.updateCloudSync({
        enabled: false,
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
