import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import './setup';
import { CloudSyncService } from 'src/services/cloud-sync-service';
import {
  AUTH_NOTICE_STORAGE_KEY,
  authRuntime,
  consumeAuthNotice,
  useAuthStore,
} from 'src/stores/auth';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useCoverHistoryStore } from 'src/stores/cover-history';
import { useSyncExecutor } from 'src/composables/useSyncExecutor';
import { SyncType, type SyncConfig } from 'src/models/sync';
import { MANIFEST_SCHEMA_VERSION, type GistManifest } from 'src/models/manifest';
import {
  createDefaultCloudSyncConfig,
  createDefaultGistSyncConfig,
} from 'src/services/sync-config-persistence';
import { GistSyncService } from 'src/services/gist-sync-service';
import { buildLocalManifest } from 'src/services/sync-manifest-builder';
import { compressSyncJson, parseStoredSyncJson } from 'src/services/sync-entry-codec';
import { canonicalStringify } from 'src/utils/canonical-json';
import { hashJson } from 'src/utils/content-hash';
import {
  MAX_CLOUD_INLINE_COVER_BYTES,
  restoreLocalModelCredentials,
  stripAIModelCredentials,
  stripAppSettingsCredentials,
  stripCloudCredentials,
} from 'src/utils/sync-strip';
import { getDB } from 'src/utils/indexed-db';
import type { AIModel } from 'src/services/ai/types/ai-model';
import type { Novel } from 'src/models/novel';

const MODEL_KEY = 'sk-SYNTHETIC-model-key-123';
const HEADER_SECRET = 'Bearer SYNTHETIC-header-secret';
const TAVILY_KEY = 'tvly-SYNTHETIC-456';
const FIRECRAWL_KEY = 'fc-SYNTHETIC-789';
const SECRETS = [MODEL_KEY, HEADER_SECRET, TAVILY_KEY, FIRECRAWL_KEY];

const alice = {
  id: 'user-alice',
  email: 'alice@example.com',
  displayName: 'Alice',
  plan: 'free',
  createdAt: 1700000000000,
};

function makeModel(overrides: Partial<AIModel> = {}): AIModel {
  return {
    id: 'model-1',
    name: 'My model',
    provider: 'openai',
    model: 'gpt-test',
    enabled: true,
    apiKey: MODEL_KEY,
    baseUrl: 'https://api.example.com/v1',
    customHeaders: { Authorization: HEADER_SECRET },
    temperature: 0.7,
    maxInputTokens: 10000,
    maxOutputTokens: 1000,
    limitsSource: 'manual',
    lastEdited: new Date(1_700_000_000_000),
    isDefault: {
      translation: { enabled: true, temperature: 0.7 },
      proofreading: { enabled: false, temperature: 0.7 },
      termsTranslation: { enabled: false, temperature: 0.7 },
      assistant: { enabled: false, temperature: 0.7 },
    },
    ...overrides,
  } as AIModel;
}

function makeNovel(id: string, title: string): Novel {
  return {
    id,
    title,
    targetLanguage: 'en-US',
    createdAt: new Date(1_700_000_000_000),
    lastEdited: new Date(1_700_000_000_000),
    volumes: [],
  };
}

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

/** Minimal in-memory stand-in for the Worker's /api/sync/* routes. */
function createFakeCloud() {
  const state = {
    manifest: null as GistManifest | null,
    etag: '',
    entries: new Map<string, string>(),
    requestBodies: [] as string[],
    commits: 0,
  };
  const handler = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    const body = typeof init?.body === 'string' ? init.body : '';
    if (body) state.requestBodies.push(body);
    const headers = new Headers(init?.headers);

    if (url.startsWith('/api/sync/manifest')) {
      if (state.etag && headers.get('If-None-Match') === state.etag) {
        return Promise.resolve(new Response(null, { status: 304, headers: { ETag: state.etag } }));
      }
      return Promise.resolve(
        state.manifest
          ? jsonRes({
              exists: true,
              manifest: state.manifest,
              etag: state.etag,
              updatedAt: state.manifest.updatedAt,
            })
          : jsonRes({ exists: false, manifest: null, etag: '', updatedAt: '' }),
      );
    }
    if (url.startsWith('/api/sync/batch-get')) {
      const { keys } = JSON.parse(body) as { keys: string[] };
      return Promise.resolve(
        jsonRes({
          entries: Object.fromEntries(keys.map((k) => [k, state.entries.get(k) ?? null])),
        }),
      );
    }
    if (url.startsWith('/api/sync/entries/')) {
      const key = decodeURIComponent(url.slice('/api/sync/entries/'.length).split('?')[0]!);
      state.entries.set(key, body);
      return Promise.resolve(jsonRes({ ok: true }));
    }
    if (url.startsWith('/api/sync/commit')) {
      const parsed = JSON.parse(body) as {
        manifest: GistManifest;
        entries?: Record<string, string>;
      };
      state.commits += 1;
      for (const [key, value] of Object.entries(parsed.entries ?? {}))
        state.entries.set(key, value);
      state.manifest = parsed.manifest;
      state.etag = `"etag-${state.commits}"`;
      return Promise.resolve(
        jsonRes({
          ok: true,
          etag: state.etag,
          updatedAt: parsed.manifest.updatedAt,
          totalBytes: 1,
          entryCount: Object.keys(parsed.manifest.entries).length,
        }),
      );
    }
    if (url.startsWith('/api/sync/status')) {
      return Promise.resolve(
        jsonRes({
          hasData: Boolean(state.manifest),
          entryCount: state.entries.size,
          totalBytes: 1,
          quotaBytes: 250 * 1024 * 1024,
          updatedAt: null,
          etag: state.etag,
        }),
      );
    }
    return Promise.resolve(new Response('Not Found', { status: 404 }));
  };
  return { state, handler };
}

async function decodedUploads(state: ReturnType<typeof createFakeCloud>['state']) {
  const decoded: string[] = [];
  for (const value of state.entries.values()) {
    decoded.push(canonicalStringify(await parseStoredSyncJson(value)));
  }
  return decoded;
}

async function seedCredentials() {
  const settingsStore = useSettingsStore();
  const aiModelsStore = useAIModelsStore();
  await settingsStore.loadSettings();
  await settingsStore.updateSettings({ tavilyApiKey: TAVILY_KEY });
  await settingsStore.setFirecrawlApiKey(FIRECRAWL_KEY);
  await aiModelsStore.addModel(makeModel());
  await settingsStore.updateCloudSync({
    enabled: true,
    syncParams: { userId: alice.id, email: alice.email },
  });
  return { settingsStore, aiModelsStore };
}

async function runSync() {
  const onError = vi.fn();
  const { executeSync } = useSyncExecutor();
  const result = await executeSync({
    messagePrefix: '',
    isManualRetrieval: false,
    onError,
    onSuccess: vi.fn(),
  });
  return { result, onError };
}

describe('Cloud Sync is bring-your-own-key', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('strip helpers remove model keys, custom headers and service keys', () => {
    const stripped = stripAIModelCredentials(makeModel());
    expect(stripped.apiKey).toBe('');
    expect(stripped.customHeaders).toBeUndefined();
    expect(stripped.baseUrl).toBe('https://api.example.com/v1');

    const settings = stripAppSettingsCredentials({
      tavilyApiKey: TAVILY_KEY,
      firecrawlApiKey: FIRECRAWL_KEY,
      apiKeysUpdatedAt: { tavilyApiKey: 1 },
      uiLocale: 'en-US',
    } as never) as Record<string, unknown>;
    expect(settings).toEqual({ uiLocale: 'en-US' });

    const restored = restoreLocalModelCredentials(
      [stripped, makeModel({ id: 'remote-only', apiKey: '', customHeaders: undefined })],
      [makeModel()],
    );
    expect(restored[0]?.apiKey).toBe(MODEL_KEY);
    expect(restored[0]?.customHeaders).toEqual({ Authorization: HEADER_SECRET });
    expect(restored[1]?.apiKey).toBe('');
  });

  it('never sends credentials in /api/sync/commit or staged entries, keeps them locally, and does not re-upload', async () => {
    const { settingsStore, aiModelsStore } = await seedCredentials();
    const cloud = createFakeCloud();
    vi.spyOn(globalThis, 'fetch').mockImplementation(cloud.handler);

    const first = await runSync();
    expect(first.onError).not.toHaveBeenCalled();
    expect(first.result.success).toBe(true);
    expect(cloud.state.commits).toBe(1);
    expect(cloud.state.manifest?.entries['ai-models']).toBeTruthy();

    const wire = cloud.state.requestBodies.join('\n');
    const stored = (await decodedUploads(cloud.state)).join('\n');
    for (const secret of SECRETS) {
      expect(wire).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
    // The model itself is synced, just without its credentials.
    expect(stored).toContain('My model');

    // Credentials stay on this device.
    expect(aiModelsStore.models[0]?.apiKey).toBe(MODEL_KEY);
    expect(aiModelsStore.models[0]?.customHeaders).toEqual({ Authorization: HEADER_SECRET });
    expect(settingsStore.settings.tavilyApiKey).toBe(TAVILY_KEY);
    expect(settingsStore.settings.firecrawlApiKey).toBe(FIRECRAWL_KEY);

    // A second sync with no edits must not upload again (no hash drift from stripped fields).
    const second = await runSync();
    expect(second.result.success).toBe(true);
    expect(cloud.state.commits).toBe(1);

    // Rotating a key bumps the model's lastEdited, so the model re-uploads — still keyless.
    await aiModelsStore.updateModel('model-1', { apiKey: 'sk-SYNTHETIC-rotated' });
    await runSync();
    const afterRotate = (await decodedUploads(cloud.state)).join('\n');
    expect(afterRotate).not.toContain('sk-SYNTHETIC-rotated');
  });

  it('restores this device’s keys onto credential-free models downloaded from the cloud', async () => {
    const remoteModels = [
      stripAIModelCredentials(makeModel({ name: 'Renamed on laptop' })),
      stripAIModelCredentials(makeModel({ id: 'model-2', name: 'Laptop-only model' })),
    ];
    const hash = await hashJson(remoteModels);
    const blob = await compressSyncJson(canonicalStringify(remoteModels));
    const manifest: GistManifest = {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      updatedAt: '2026-12-02T00:00:00.000Z',
      entries: { 'ai-models': { hash, lastEdited: '2026-12-02T00:00:00.000Z' } },
    };
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonRes({ exists: true, manifest, etag: '"e1"', updatedAt: manifest.updatedAt }),
      )
      .mockResolvedValueOnce(jsonRes({ entries: { 'ai-models': blob } }));

    const config: SyncConfig = {
      ...createDefaultCloudSyncConfig(),
      enabled: true,
      syncParams: { userId: alice.id, email: alice.email },
    };
    const result = await new CloudSyncService().downloadWithManifest(config, undefined, undefined, [
      makeModel(),
    ]);
    expect(result.skipped).toBe(false);
    if (result.skipped) return;
    const entry = result.changedEntries['ai-models'];
    expect(entry?.kind).toBe('ai-models');
    if (entry?.kind !== 'ai-models') return;
    expect(entry.value[0]?.name).toBe('Renamed on laptop');
    expect(entry.value[0]?.apiKey).toBe(MODEL_KEY);
    expect(entry.value[0]?.customHeaders).toEqual({ Authorization: HEADER_SECRET });
    expect(entry.value[1]?.apiKey).toBe('');
  });

  it('strips credentials even when a caller hands uploadIncremental an unstripped payload', async () => {
    const settingsStore = useSettingsStore();
    await settingsStore.loadSettings();
    const cloud = createFakeCloud();
    vi.spyOn(globalThis, 'fetch').mockImplementation(cloud.handler);
    const config: SyncConfig = {
      ...createDefaultCloudSyncConfig(),
      enabled: true,
      syncParams: { userId: alice.id, email: alice.email },
    };
    await new CloudSyncService().uploadIncremental(config, {
      appSettings: { ...settingsStore.settings, tavilyApiKey: TAVILY_KEY },
      aiModels: [makeModel()],
      coverHistory: [],
      novels: [],
      memoriesByBook: {},
    });
    const wire = cloud.state.requestBodies.join('\n');
    const stored = (await decodedUploads(cloud.state)).join('\n');
    for (const secret of [MODEL_KEY, HEADER_SECRET, TAVILY_KEY]) {
      expect(wire).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
  });
});

describe('Sign-out, saved Cloud Sync choice, delete-library and local wipe', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  async function signInAlice() {
    const authStore = useAuthStore();
    const settingsStore = useSettingsStore();
    await settingsStore.loadSettings();
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonRes({ user: alice, providers: { google: false } }))
      .mockResolvedValueOnce(jsonRes({ hasData: false, entryCount: 0, totalBytes: 0 }));
    expect((await authStore.login({ email: alice.email, password: 'Password123!' })).ok).toBe(true);
    vi.restoreAllMocks();
    return { authStore, settingsStore };
  }

  it('keeps the account signed in and all local data when the server logout fails (HTTP 503 / offline)', async () => {
    const { authStore } = await signInAlice();
    const booksStore = useBooksStore();
    await booksStore.addBook(makeNovel('book-1', 'Unsynced translation'));
    const reload = vi.spyOn(authRuntime, 'reload').mockImplementation(() => undefined);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('down', { status: 503 }));
    expect(await authStore.logout()).toEqual({ ok: false });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'));
    expect(await authStore.logout()).toEqual({ ok: false });

    expect(authStore.user?.id).toBe(alice.id);
    expect(booksStore.books).toHaveLength(1);
    expect((await (await getDB()).getAll('books')).length).toBe(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it('wipes every IndexedDB store and app storage key on confirmed sign-out, keeps the UI locale, and reloads with a notice', async () => {
    const { authStore, settingsStore } = await signInAlice();
    await settingsStore.setUiLocale('zh-TW');
    await useBooksStore().addBook(makeNovel('book-1', 'Private'));
    const db = await getDB();
    await db.put('thinking-processes', {
      id: 'tp-1',
      taskId: 'task',
      content: 'AI output for chapter 1',
    } as never);
    await db.put('toast-history', { id: 't-1', message: 'Translated chapter 1' } as never);
    localStorage.setItem('tsukuyomi-chat-sessions', '[{"title":"private chat"}]');
    localStorage.setItem('luna-legacy', 'x');
    localStorage.setItem('unrelated-site-key', 'keep');
    sessionStorage.setItem('tsukuyomi-agent-mcp-activities', '[]');
    const reload = vi.spyOn(authRuntime, 'reload').mockImplementation(() => undefined);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes({ ok: true }));
    expect(await authStore.logout()).toEqual({ ok: true });

    expect(authStore.user).toBeNull();
    for (const name of Array.from(db.objectStoreNames)) {
      if (name === 'settings') continue; // re-written with only the preserved locale
      expect(await db.count(name), name).toBe(0);
    }
    expect(localStorage.getItem('tsukuyomi-chat-sessions')).toBeNull();
    expect(localStorage.getItem('luna-legacy')).toBeNull();
    expect(localStorage.getItem('unrelated-site-key')).toBe('keep');
    expect(sessionStorage.getItem('tsukuyomi-agent-mcp-activities')).toBeNull();
    expect(settingsStore.settings.uiLocale).toBe('zh-TW');
    expect(settingsStore.activeSync.syncType).toBe(SyncType.Gist);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(AUTH_NOTICE_STORAGE_KEY)).toBe('signed-out');
    expect(consumeAuthNotice()).toBe('signed-out');
    expect(consumeAuthNotice()).toBeNull();
  });

  it('a page refresh keeps Cloud Sync off after the user disabled it; a transient outage does not flip it', async () => {
    const { authStore, settingsStore } = await signInAlice();
    expect(settingsStore.cloudSync.enabled).toBe(true);
    await settingsStore.setCloudSyncEnabled(false);

    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        jsonRes({ authenticated: true, user: alice, providers: { google: false }, hasData: false }),
      ),
    );
    expect((await authStore.initSession())?.id).toBe(alice.id);
    expect(settingsStore.cloudSync.enabled).toBe(false);
    vi.restoreAllMocks();

    await settingsStore.setCloudSyncEnabled(true);
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'));
    expect(await authStore.initSession()).toBeNull();
    expect(settingsStore.cloudSync.enabled).toBe(true);
  });

  it('deleting the cloud library turns Cloud Sync off so the next sync cannot repopulate it', async () => {
    const { authStore, settingsStore } = await signInAlice();
    await useBooksStore().addBook(makeNovel('book-1', 'Local book'));
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonRes({ ok: true }))
      .mockResolvedValueOnce(jsonRes({ hasData: false, entryCount: 0, totalBytes: 0 }));
    expect(await authStore.deleteCloudLibrary()).toBe(true);
    expect(settingsStore.cloudSync.enabled).toBe(false);
    expect(settingsStore.cloudSync.lastRemoteETag).toBe('');
    vi.restoreAllMocks();

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { result } = await runSync();
    expect(result.success).toBe(false);
    expect(
      fetchSpy.mock.calls.some(([input]) => requestUrl(input).startsWith('/api/sync/commit')),
    ).toBe(false);
  });

  it.each([false, true])(
    'switching accounts reloads with the appropriate notice (signup %s)',
    async (signup) => {
      const { authStore } = await signInAlice();
      await useBooksStore().addBook(makeNovel('book-1', 'Alice book'));
      const reload = vi.spyOn(authRuntime, 'reload').mockImplementation(() => undefined);
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        jsonRes({
          user: { ...alice, id: 'user-bob', email: 'bob@example.com' },
          providers: { google: false },
          ...(signup ? { trialGranted: false } : {}),
        }),
      );
      const res = await authStore[signup ? 'register' : 'login']({
        email: 'bob@example.com',
        password: 'Password123!',
      });
      expect(res).toEqual({ ok: true, reloading: true });
      expect(useBooksStore().books).toHaveLength(0);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(consumeAuthNotice()).toBe(signup ? 'account-switched-no-trial' : 'account-switched');
    },
  );

  it('strips oversized (>64 KiB) inline base64 covers from Cloud Sync payloads while keeping HTTPS and small thumbnails', () => {
    const hugeBase64 = `data:image/png;base64,${'A'.repeat(MAX_CLOUD_INLINE_COVER_BYTES + 128)}`;
    const smallBase64 = 'data:image/png;base64,iVBORw0KGgo=';
    const httpsCover = 'https://cdn.example.com/cover.jpg';

    const settingsStore = useSettingsStore();
    const stripped = stripCloudCredentials({
      appSettings: settingsStore.settings,
      aiModels: [makeModel()],
      novels: [
        { ...makeNovel('b-huge', 'Huge Cover'), cover: { url: hugeBase64 } },
        { ...makeNovel('b-small', 'Small Cover'), cover: { url: smallBase64 } },
        { ...makeNovel('b-https', 'HTTPS Cover'), cover: { url: httpsCover } },
      ],
      coverHistory: [
        { id: 'c-huge', url: hugeBase64, addedAt: new Date(1_700_000_000_000) },
        { id: 'c-small', url: smallBase64, addedAt: new Date(1_700_000_000_000) },
        { id: 'c-https', url: httpsCover, addedAt: new Date(1_700_000_000_000) },
      ],
    });

    expect(stripped.novels[0]?.cover).toBeUndefined();
    expect(stripped.novels[1]?.cover?.url).toBe(smallBase64);
    expect(stripped.novels[2]?.cover?.url).toBe(httpsCover);
    expect(stripped.coverHistory.map((item) => item.id)).toEqual(['c-small', 'c-https']);
  });

  it('round-trips Cloud Sync upload -> download hash verification cleanly when books and coverHistory contain >64 KiB inline base64 covers', async () => {
    const hugeBase64 = `data:image/png;base64,${'B'.repeat(MAX_CLOUD_INLINE_COVER_BYTES + 256)}`;
    const httpsCover = 'https://cdn.example.com/kept.jpg';
    const { settingsStore } = await seedCredentials();
    const booksStore = useBooksStore();
    const coverHistoryStore = useCoverHistoryStore();

    await booksStore.addBook({
      ...makeNovel('book-huge-cover', 'Huge Cover Novel'),
      cover: { url: hugeBase64 },
    });
    await coverHistoryStore.upsertCovers([
      { id: 'c-huge', url: hugeBase64, addedAt: new Date(1_700_000_000_000) },
      { id: 'c-https', url: httpsCover, addedAt: new Date(1_700_000_000_000) },
    ]);

    const cloud = createFakeCloud();
    vi.spyOn(globalThis, 'fetch').mockImplementation(cloud.handler);

    // 1. Upload via useSyncExecutor (which passes preparedManifest into CloudSyncService.uploadIncremental)
    const first = await runSync();
    expect(first.onError).not.toHaveBeenCalled();
    expect(first.result.success).toBe(true);
    expect(cloud.state.commits).toBe(1);

    // Uploaded blobs must NOT contain the >64 KiB inline cover
    const stored = (await decodedUploads(cloud.state)).join('\n');
    expect(stored).not.toContain(hugeBase64);
    expect(stored).toContain(httpsCover);

    // 2. Second device downloads from cloud — manifest hashes MUST match uploaded stripped blobs!
    const device2Config: SyncConfig = {
      ...createDefaultCloudSyncConfig(),
      enabled: true,
      syncParams: { userId: alice.id, email: alice.email },
    };
    const downloaded = await new CloudSyncService().downloadWithManifest(device2Config);
    expect(downloaded.skipped).toBe(false);
    if (downloaded.skipped) return;
    expect(downloaded.failedEntryKeys).toEqual([]);
    const novelEntry = downloaded.changedEntries['novel:book-huge-cover'];
    expect(novelEntry?.kind).toBe('novel');
    if (novelEntry?.kind === 'novel') {
      expect(novelEntry.value.cover).toBeUndefined();
    }
    const coverEntry = downloaded.changedEntries['cover-history'];
    expect(coverEntry?.kind).toBe('cover-history');
    if (coverEntry?.kind === 'cover-history') {
      expect(coverEntry.value.map((c) => c.id)).toEqual(['c-https']);
    }

    // 3. Device 1 keeps its local cover intact and does not re-upload on a second sync
    expect(booksStore.books[0]?.cover?.url).toBe(hugeBase64);
    expect(coverHistoryStore.covers.some((c) => c.id === 'c-huge')).toBe(true);
    expect(settingsStore.cloudSync.knownRemoteHashes?.['novel:book-huge-cover']).toBe(
      cloud.state.manifest?.entries['novel:book-huge-cover']?.hash,
    );

    const second = await runSync();
    expect(second.result.success).toBe(true);
    expect(cloud.state.commits).toBe(1);
  });

  it('recomputes matching manifest hashes in CloudSyncService.uploadIncremental even when caller passes an unstripped preparedManifest', async () => {
    const hugeBase64 = `data:image/png;base64,${'C'.repeat(MAX_CLOUD_INLINE_COVER_BYTES + 256)}`;
    const settingsStore = useSettingsStore();
    await settingsStore.loadSettings();
    const rawPayload = {
      appSettings: settingsStore.settings,
      aiModels: [makeModel()],
      coverHistory: [{ id: 'c-huge', url: hugeBase64, addedAt: new Date(1_700_000_000_000) }],
      novels: [{ ...makeNovel('book-unstripped', 'Unstripped'), cover: { url: hugeBase64 } }],
      memoriesByBook: {},
    };
    const unstrippedManifest = await buildLocalManifest(rawPayload);

    const cloud = createFakeCloud();
    vi.spyOn(globalThis, 'fetch').mockImplementation(cloud.handler);

    const config: SyncConfig = {
      ...createDefaultCloudSyncConfig(),
      enabled: true,
      syncParams: { userId: alice.id, email: alice.email },
    };
    const uploaded = await new CloudSyncService().uploadIncremental(config, rawPayload, undefined, {
      preparedManifest: unstrippedManifest,
    });
    expect(uploaded.success).toBe(true);

    const downloaded = await new CloudSyncService().downloadWithManifest({
      ...createDefaultCloudSyncConfig(),
      enabled: true,
      syncParams: { userId: alice.id, email: alice.email },
    });
    expect(downloaded.skipped).toBe(false);
    if (downloaded.skipped) return;
    expect(downloaded.failedEntryKeys).toEqual([]);
  });

  it('keeps Cloud Sync checkpoint, ETag, hashes, tombstones, and lastSyncTime intact when running a manual GitHub Gist sync', async () => {
    const settingsStore = useSettingsStore();
    await settingsStore.loadSettings();
    await settingsStore.updateCloudSync({
      enabled: true,
      syncParams: { userId: alice.id, email: alice.email },
      lastRemoteETag: '"cloud-etag-1"',
      lastSyncTime: 1_700_000_111_000,
      knownRemoteHashes: { settings: 'cloud-settings-hash' },
      knownRemoteEntries: { settings: { hash: 'cloud-settings-hash' } },
      knownRemoteTombstones: { 'novel:cloud-deleted': '2026-12-01T00:00:00.000Z' },
      knownRemoteSchemaVersion: MANIFEST_SCHEMA_VERSION,
      localSyncCheckpoint: {
        version: 1,
        fingerprint: 'cloud-fp',
        hashes: { settings: 'cloud-settings-hash' },
      },
    });
    await settingsStore.updateGistSync({
      enabled: true,
      syncParams: { gistId: 'gist-123', username: 'alice' },
      secret: 'ghp_test',
      lastRemoteETag: '"gist-etag-0"',
      lastSyncTime: 1_700_000_000_000,
      knownRemoteHashes: {},
    });

    const gistManifest: GistManifest = {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      updatedAt: '2026-12-02T00:00:00.000Z',
      entries: {
        settings: { hash: 'gist-settings-hash', lastEdited: '2026-12-02T00:00:00.000Z' },
      },
      tombstones: {
        'novel:gist-deleted': { deletedAt: '2026-12-02T00:00:00.000Z' },
      },
    };

    vi.spyOn(GistSyncService.prototype, 'downloadFromGistWithManifest').mockResolvedValue({
      success: true,
      skipped: false,
      remoteETag: '"gist-etag-1"',
      remoteUpdatedAt: '2026-12-02T00:00:00.000Z',
      manifest: gistManifest,
      changedEntries: {},
      failedEntryKeys: [],
      deletedEntries: [],
      remoteTombstones: { 'novel:gist-deleted': '2026-12-02T00:00:00.000Z' },
      remoteEntryKeys: ['settings'],
      remoteFilesSnapshot: {},
    });
    vi.spyOn(GistSyncService.prototype, 'verifyRemoteUnchanged').mockResolvedValue({
      status: 'unchanged',
      etag: '"gist-etag-1"',
    });
    vi.spyOn(GistSyncService.prototype, 'uploadToGistIncremental').mockResolvedValue({
      success: true,
      gistId: 'gist-123',
      remoteETag: '"gist-etag-2"',
      remoteUpdatedAt: '2026-12-02T01:00:00.000Z',
      manifest: {
        ...gistManifest,
        entries: {
          settings: { hash: 'gist-settings-hash-2', lastEdited: '2026-12-02T01:00:00.000Z' },
        },
      },
      uploadedEntries: ['settings'],
      deletedEntries: [],
    });

    const manualGistOverride: SyncConfig = {
      ...createDefaultGistSyncConfig(),
      enabled: true,
      syncType: SyncType.Gist,
      syncParams: { gistId: 'gist-123', username: 'alice' },
      secret: 'ghp_test',
    };

    const onError = vi.fn();
    const { executeSync } = useSyncExecutor();
    const res = await executeSync({
      messagePrefix: '',
      isManualRetrieval: true,
      onError,
      onSuccess: vi.fn(),
      configOverride: manualGistOverride,
    });

    expect(onError).not.toHaveBeenCalled();
    expect(res.success).toBe(true);

    // Gist state updated
    expect(settingsStore.gistSync.lastRemoteETag).toBe('"gist-etag-2"');
    expect(settingsStore.gistSync.knownRemoteHashes).toEqual({
      settings: 'gist-settings-hash-2',
    });
    expect(settingsStore.gistSync.knownRemoteTombstones).toEqual({
      'novel:gist-deleted': '2026-12-02T00:00:00.000Z',
    });
    expect(settingsStore.gistSync.lastSyncTime).toBeGreaterThan(1_700_000_000_000);

    // Cloud state MUST be completely untouched!
    expect(settingsStore.cloudSync.lastRemoteETag).toBe('"cloud-etag-1"');
    expect(settingsStore.cloudSync.lastSyncTime).toBe(1_700_000_111_000);
    expect(settingsStore.cloudSync.knownRemoteHashes).toEqual({
      settings: 'cloud-settings-hash',
    });
    expect(settingsStore.cloudSync.knownRemoteTombstones).toEqual({
      'novel:cloud-deleted': '2026-12-01T00:00:00.000Z',
    });
    expect(settingsStore.cloudSync.localSyncCheckpoint?.fingerprint).toBe('cloud-fp');
  });
});
