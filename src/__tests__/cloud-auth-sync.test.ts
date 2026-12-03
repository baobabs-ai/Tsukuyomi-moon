import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import './setup';
import { AuthService } from 'src/services/auth-service';
import { CloudSyncService } from 'src/services/cloud-sync-service';
import { authRuntime, useAuthStore } from 'src/stores/auth';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useCoverHistoryStore } from 'src/stores/cover-history';
import { useSyncExecutor } from 'src/composables/useSyncExecutor';
import { SyncType, type SyncConfig } from 'src/models/sync';
import { MANIFEST_SCHEMA_VERSION, type GistManifest } from 'src/models/manifest';
import { createDefaultCloudSyncConfig } from 'src/services/sync-config-persistence';
import { compressSyncJson } from 'src/services/sync-entry-codec';
import { canonicalStringify } from 'src/utils/canonical-json';
import { hashJson } from 'src/utils/content-hash';
import type { Novel } from 'src/models/novel';

function makeNovel(id: string, title: string, editedMs = 1_700_000_000_000): Novel {
  return {
    id,
    title,
    targetLanguage: 'en-US',
    createdAt: new Date(editedMs),
    lastEdited: new Date(editedMs),
    volumes: [],
  };
}

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('AuthService & useAuthStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('degrades cleanly when backend /api/auth/me is unavailable (404 or network error)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
    const session = await AuthService.getSession();
    expect(session).toEqual({
      available: false,
      authenticated: false,
      user: null,
      providers: { google: false },
    });

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'));
    const offline = await AuthService.getSession();
    expect(offline.available).toBe(false);
    expect(AuthService.getGoogleAuthUrl()).toBe('/api/auth/google');
  });

  it('hydrates session, enables Cloud Sync, isolates workspace on account switch, and wipes on logout', async () => {
    const reload = vi.spyOn(authRuntime, 'reload').mockImplementation(() => undefined);
    const authStore = useAuthStore();
    const settingsStore = useSettingsStore();
    const booksStore = useBooksStore();
    const aiModelsStore = useAIModelsStore();
    const coverHistoryStore = useCoverHistoryStore();

    await settingsStore.loadSettings();
    await booksStore.addBook(makeNovel('book-alice', 'Alice Novel'));

    const alice = {
      id: 'user-alice',
      email: 'alice@example.com',
      displayName: 'Alice',
      plan: 'free',
      createdAt: 1700000000000,
    };
    const bob = {
      id: 'user-bob',
      email: 'bob@example.com',
      displayName: 'Bob',
      plan: 'free',
      createdAt: 1700000001000,
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    // 1. Register Alice: preserves anonymous guest book so it can upload to Alice's new account
    fetchSpy
      .mockResolvedValueOnce(jsonRes({ user: alice, providers: { google: true } }, 201))
      .mockResolvedValueOnce(
        jsonRes({
          hasData: false,
          entryCount: 0,
          totalBytes: 0,
          quotaBytes: 250 * 1024 * 1024,
          updatedAt: null,
          etag: '',
        }),
      );

    const reg = await authStore.register({
      email: alice.email,
      password: 'Password123!',
      displayName: 'Alice',
    });
    expect(reg.ok).toBe(true);
    expect(authStore.isAuthenticated).toBe(true);
    expect(authStore.userInitial).toBe('A');
    expect(settingsStore.activeSync.syncType).toBe(SyncType.Cloud);
    expect(settingsStore.cloudSync.syncParams.userId).toBe(alice.id);
    expect(booksStore.books).toHaveLength(1);

    // 2. Switching to Bob clears Alice's local books before activating Bob's cloud sync
    fetchSpy
      .mockResolvedValueOnce(jsonRes({ user: bob, providers: { google: false } }, 200))
      .mockResolvedValueOnce(
        jsonRes({
          hasData: true,
          entryCount: 1,
          totalBytes: 128,
          quotaBytes: 250 * 1024 * 1024,
          updatedAt: '2026-12-02T00:00:00.000Z',
          etag: '"bob-1"',
        }),
      );

    const loginBob = await authStore.login({ email: bob.email, password: 'Password123!' });
    expect(loginBob.ok).toBe(true);
    expect(booksStore.books).toHaveLength(0);
    expect(settingsStore.cloudSync.syncParams.userId).toBe(bob.id);

    // 3. Delete cloud library resets sync cursor
    fetchSpy
      .mockResolvedValueOnce(jsonRes({ ok: true }))
      .mockResolvedValueOnce(
        jsonRes({
          hasData: false,
          entryCount: 0,
          totalBytes: 0,
          quotaBytes: 250 * 1024 * 1024,
          updatedAt: null,
          etag: '',
        }),
      );
    expect(await authStore.deleteCloudLibrary()).toBe(true);
    expect(settingsStore.cloudSync.lastRemoteETag).toBe('');

    // 4. Logout clears workspace stores while keeping uiLocale
    await settingsStore.setUiLocale('en-US');
    await booksStore.addBook(makeNovel('book-bob', 'Bob Novel'));
    fetchSpy.mockResolvedValueOnce(jsonRes({ ok: true }));
    await authStore.logout();

    expect(authStore.user).toBeNull();
    expect(booksStore.books).toHaveLength(0);
    expect(aiModelsStore.models).toHaveLength(0);
    expect(coverHistoryStore.covers).toHaveLength(0);
    expect(settingsStore.settings.uiLocale).toBe('en-US');
    expect(settingsStore.activeSync.syncType).toBe(SyncType.Gist);
    // Account switch + sign-out each hard-reload so no other store keeps the old account's data.
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('handles failed login/register responses and initSession cleanly', async () => {
    const authStore = useAuthStore();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    fetchSpy.mockResolvedValueOnce(
      jsonRes({ error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' }, 401),
    );
    const bad = await authStore.login({ email: 'x@example.com', password: 'wrong' });
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe('INVALID_CREDENTIALS');

    fetchSpy.mockResolvedValueOnce(
      jsonRes({ authenticated: false, user: null, providers: { google: false } }),
    );
    const sessionUser = await authStore.initSession();
    expect(sessionUser).toBeNull();
    expect(authStore.checked).toBe(true);
    expect(authStore.backendAvailable).toBe(true);
  });
});

describe('CloudSyncService & useSyncExecutor (SyncType.Cloud)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('handles empty initial remote, 304 skipped, download with batch-get, CAS verification, and inline upload', async () => {
    const service = new CloudSyncService(() => 'en-US');
    const config: SyncConfig = {
      ...createDefaultCloudSyncConfig(),
      enabled: true,
      syncParams: { userId: 'u-1', email: 'u@example.com' },
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Empty initial remote
    fetchSpy.mockResolvedValueOnce(
      jsonRes({ exists: false, manifest: null, etag: '', updatedAt: '' }),
    );
    const initial = await service.downloadWithManifest(config);
    expect(initial.skipped).toBe(false);
    if (!initial.skipped) {
      expect(initial.isInitialRemote).toBe(true);
      expect(initial.manifest).toBeNull();
    }

    // 304 Not Modified
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: '"e1"' } }));
    const notMod = await service.downloadWithManifest({
      ...config,
      lastRemoteETag: '"e1"',
      knownRemoteSchemaVersion: MANIFEST_SCHEMA_VERSION,
    });
    expect(notMod.skipped).toBe(true);

    // Download novel from remote manifest + batch-get
    const remoteBook = makeNovel('book-1', 'Cloud Book');
    const remoteHash = await hashJson(remoteBook);
    const remoteBlob = await compressSyncJson(canonicalStringify(remoteBook));
    const remoteManifest: GistManifest = {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      updatedAt: '2026-12-02T00:00:00.000Z',
      entries: {
        'novel:book-1': { hash: remoteHash, lastEdited: '2026-12-02T00:00:00.000Z' },
      },
    };

    fetchSpy
      .mockResolvedValueOnce(
        jsonRes({
          exists: true,
          manifest: remoteManifest,
          etag: '"e2"',
          updatedAt: remoteManifest.updatedAt,
        }),
      )
      .mockResolvedValueOnce(jsonRes({ entries: { 'novel:book-1': remoteBlob } }));

    const downloaded = await service.downloadWithManifest(config);
    expect(downloaded.skipped).toBe(false);
    if (!downloaded.skipped) {
      expect(downloaded.failedEntryKeys).toEqual([]);
      const entry = downloaded.changedEntries['novel:book-1'];
      expect(entry?.kind).toBe('novel');
      if (entry?.kind === 'novel') {
        expect(entry.value.title).toBe('Cloud Book');
      }
    }

    // Verify unchanged (304) and changed (200 with different manifest)
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: '"e2"' } }));
    expect(await service.verifyRemoteUnchanged({ ...config, lastRemoteETag: '"e2"' })).toEqual({
      status: 'unchanged',
      etag: '"e2"',
    });

    fetchSpy.mockResolvedValueOnce(
      jsonRes({ exists: true, manifest: remoteManifest, etag: '"e3"', updatedAt: 'now' }),
    );
    expect(
      await service.verifyRemoteUnchanged({
        ...config,
        lastRemoteETag: '"e2"',
        knownRemoteHashes: {},
      }),
    ).toEqual({ status: 'changed', etag: '"e3"' });

    // Upload incremental inline commit + 409 conflict error
    const settingsStore = useSettingsStore();
    await settingsStore.loadSettings();
    const payload = {
      appSettings: settingsStore.settings,
      aiModels: [],
      coverHistory: [],
      novels: [remoteBook],
      memoriesByBook: {},
    };

    fetchSpy.mockResolvedValueOnce(
      jsonRes({
        ok: true,
        etag: '"e4"',
        updatedAt: '2026-12-02T01:00:00.000Z',
        totalBytes: 512,
        entryCount: 4,
      }),
    );
    const uploaded = await service.uploadIncremental(config, payload);
    expect(uploaded.remoteETag).toBe('"e4"');
    expect(uploaded.uploadedEntries).toContain('novel:book-1');

    fetchSpy.mockResolvedValueOnce(jsonRes({ error: 'Conflict', code: 'SYNC_CONFLICT' }, 409));
    await expect(service.uploadIncremental(config, payload)).rejects.toThrow();
  });

  it('executes full end-to-end initial Cloud sync via useSyncExecutor', async () => {
    const settingsStore = useSettingsStore();
    const booksStore = useBooksStore();
    await settingsStore.loadSettings();
    await booksStore.addBook(makeNovel('local-1', 'Local English Novel'));

    await settingsStore.updateCloudSync({
      enabled: true,
      syncParams: { userId: 'u-exec', email: 'exec@example.com' },
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    // 1. GET /api/sync/manifest -> empty initial remote
    // 2. PUT /api/sync/commit -> commits local library
    fetchSpy
      .mockResolvedValueOnce(
        jsonRes({ exists: false, manifest: null, etag: '', updatedAt: '' }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          ok: true,
          etag: '"etag-initial"',
          updatedAt: '2026-12-02T02:00:00.000Z',
          totalBytes: 1024,
          entryCount: 4,
        }),
      );

    const onError = vi.fn();
    const onSuccess = vi.fn();
    const { executeSync } = useSyncExecutor();
    const result = await executeSync({
      messagePrefix: '',
      isManualRetrieval: true,
      onError,
      onSuccess,
    });

    expect(result.success).toBe(true);
    expect(onError).not.toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(settingsStore.cloudSync.lastRemoteETag).toBe('"etag-initial"');
    expect(settingsStore.cloudSync.knownRemoteHashes?.['novel:local-1']).toBeTruthy();
  });
});
