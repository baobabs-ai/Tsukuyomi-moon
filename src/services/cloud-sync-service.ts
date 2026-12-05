import type { AppLocale } from 'src/models/locale';
import type { Novel } from 'src/models/novel';
import type { SyncConfig } from 'src/models/sync';
import { MANIFEST_SCHEMA_VERSION, type GistManifest } from 'src/models/manifest';
import type { MessageKey } from 'src/i18n/types';
import { translateText } from 'src/i18n/translate';
import { LocalizedError } from 'src/utils/localized-error';
import { canonicalStringify } from 'src/utils/canonical-json';
import { hashJson } from 'src/utils/content-hash';
import { mapConcurrent } from 'src/utils/map-concurrent';
import {
  hasCloudStrippableContent,
  restoreLocalModelCredentials,
  stripCloudCredentials,
} from 'src/utils/sync-strip';
import type { AIModel } from 'src/services/ai/types/ai-model';
import {
  effectiveSchemaVersion,
  parseGistManifest,
  UnsupportedManifestVersionError,
} from 'src/utils/manifest-protocol';
import {
  buildLocalManifest,
  diffManifests,
  manifestMatchesKnownState,
} from 'src/services/sync-manifest-builder';
import {
  assembleChapterGroups,
  missingLocalChapterGroups,
  splitBookForSync,
} from 'src/services/sync-chapter-layout';
import type {
  EntryValue,
  IncrementalDownloadResult,
  IncrementalUploadResult,
  UploadPayload,
} from 'src/services/gist-sync-incremental';
import {
  buildDeletedEntries,
  buildKnownAsManifest,
  collectEntriesToRead,
  compressSyncJson,
  deserializeParsedEntry,
  extractRemoteTombstoneMap,
  getAggregateOrMemoryPayload,
  parseStoredSyncJson,
} from 'src/services/sync-entry-codec';

type SyncProgress = (progress: { current: number; total: number; message: string }) => void;

const BATCH_GET_SIZE = 40;
const INLINE_COMMIT_MAX_BYTES = 1_500_000;
const INLINE_COMMIT_MAX_ENTRIES = 25;
const STAGE_UPLOAD_CONCURRENCY = 4;

export interface CloudSyncStatus {
  hasData: boolean;
  entryCount: number;
  totalBytes: number;
  pendingBytes?: number;
  quotaBytes: number;
  plan?: string;
  inactivityExpiryDays?: number | null;
  lastSyncedAt?: number | null;
  updatedAt: string | null;
  etag: string;
}

interface ManifestApiResponse {
  exists: boolean;
  manifest: GistManifest | null;
  etag: string;
  updatedAt: string;
}

interface CommitApiResponse {
  ok: boolean;
  etag: string;
  updatedAt: string;
  totalBytes: number;
  entryCount: number;
}

function progressText(
  locale: AppLocale,
  key: string,
  values: Record<string, string | number> = {},
): string {
  return translateText(locale, `syncUi.incremental.${key}` as MessageKey, values);
}

function cloudError(code: string, key: MessageKey, values: Record<string, string | number> = {}) {
  return new LocalizedError(code, key, values);
}

async function assertCloudResponseOk(response: Response): Promise<void> {
  if (response.status === 401) {
    throw cloudError('CLOUD_AUTH_REQUIRED', 'authUi.errors.sessionExpired');
  }
  if (response.status === 409) {
    throw cloudError('CLOUD_SYNC_CONFLICT', 'syncUi.service.concurrentWrite');
  }
  if (response.status === 413) {
    throw cloudError('CLOUD_STORAGE_QUOTA', 'authUi.errors.quotaExceeded');
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 200);
    throw cloudError('CLOUD_SYNC_API_ERROR', 'authUi.errors.cloudApiError', {
      status: response.status,
      detail,
    });
  }
}

async function fetchCloudManifest(
  lastETag?: string,
): Promise<
  { notModified: true; etag: string } | { notModified: false; data: ManifestApiResponse }
> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (lastETag) headers['If-None-Match'] = lastETag;

  const response = await fetch('/api/sync/manifest', {
    method: 'GET',
    credentials: 'include',
    headers,
  });

  if (response.status === 304) {
    return { notModified: true, etag: response.headers.get('etag') ?? lastETag ?? '' };
  }
  await assertCloudResponseOk(response);

  const data = (await response.json()) as ManifestApiResponse;
  return { notModified: false, data };
}

async function batchFetchEntries(keys: string[]): Promise<Record<string, string | null>> {
  const result: Record<string, string | null> = {};
  for (let i = 0; i < keys.length; i += BATCH_GET_SIZE) {
    const chunk = keys.slice(i, i + BATCH_GET_SIZE);
    const response = await fetch('/api/sync/batch-get', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ keys: chunk }),
    });
    await assertCloudResponseOk(response);
    const data = (await response.json()) as { entries?: Record<string, string | null> };
    Object.assign(result, data.entries ?? {});
  }
  return result;
}

async function decodeCloudEntries(
  keys: string[],
  remoteManifest: GistManifest,
  onProgress: SyncProgress | undefined,
  locale: AppLocale,
  localModels: readonly AIModel[],
): Promise<{ changedEntries: Record<string, EntryValue>; failedEntryKeys: string[] }> {
  const changedEntries: Record<string, EntryValue> = {};
  const failedEntryKeys: string[] = [];
  if (keys.length === 0) return { changedEntries, failedEntryKeys };

  const rawByKey = await batchFetchEntries(keys);
  const schemaVersion = effectiveSchemaVersion(remoteManifest);
  const total = keys.length;

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const entry = remoteManifest.entries[key];
    if (!entry) continue;

    onProgress?.({
      current: i,
      total,
      message: progressText(locale, 'downloadingEntry', { key }),
    });

    const rawText = rawByKey[key];
    let decoded: EntryValue | null = null;
    if (typeof rawText === 'string') {
      try {
        const parsed = await parseStoredSyncJson(rawText);
        if (schemaVersion >= 5 && (await hashJson(parsed)) !== entry.hash) {
          console.error(`[CloudSyncService] Entry ${key} hash mismatch`);
        } else {
          decoded = deserializeParsedEntry(key, parsed, schemaVersion);
        }
      } catch (error) {
        if (
          error instanceof Error &&
          ['UNSUPPORTED_ENTITY_SYNC_VERSION', 'INVALID_LOCALE'].includes(error.message)
        ) {
          throw error;
        }
        console.error(`[CloudSyncService] Failed to deserialize ${key}:`, error);
      }
    }

    if (decoded) {
      // Cloud entries are credential-free; put this device's own keys back by model id.
      changedEntries[key] =
        decoded.kind === 'ai-models'
          ? { kind: 'ai-models', value: restoreLocalModelCredentials(decoded.value, localModels) }
          : decoded;
    } else {
      failedEntryKeys.push(key);
    }

    onProgress?.({
      current: i + 1,
      total,
      message: progressText(locale, 'downloadingEntry', { key }),
    });
  }

  return { changedEntries, failedEntryKeys };
}

async function serializeChangedEntries(
  toUpload: string[],
  payload: UploadPayload,
  onProgress: SyncProgress | undefined,
  locale: AppLocale,
): Promise<Record<string, string>> {
  const bookEntries = new Map(payload.novels.flatMap((book) => [...splitBookForSync(book)]));
  const encoded: Record<string, string> = {};

  for (let i = 0; i < toUpload.length; i++) {
    const key = toUpload[i]!;
    const rawValue = bookEntries.get(key) ?? getAggregateOrMemoryPayload(key, payload);
    if (rawValue === null) continue;

    const fraction = toUpload.length > 0 ? i / toUpload.length : 1;
    onProgress?.({
      current: Math.round(5 + 15 * fraction),
      total: 100,
      message: progressText(locale, 'preparingEntry', { key }),
    });

    encoded[key] = await compressSyncJson(canonicalStringify(rawValue));
  }
  return encoded;
}

async function stageEntriesIndividually(
  entries: Record<string, string>,
  manifest: GistManifest,
  onProgress: SyncProgress | undefined,
  locale: AppLocale,
): Promise<void> {
  const items = Object.entries(entries);
  let done = 0;

  await mapConcurrent(items, STAGE_UPLOAD_CONCURRENCY, async ([key, body]) => {
    const hash = manifest.entries[key]?.hash ?? '';
    const response = await fetch(
      `/api/sync/entries/${encodeURIComponent(key)}?hash=${encodeURIComponent(hash)}`,
      {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body,
      },
    );
    await assertCloudResponseOk(response);
    done += 1;
    onProgress?.({
      current: 20 + Math.round((done / items.length) * 70),
      total: 100,
      message: progressText(locale, 'uploadingBatch', {
        current: done,
        total: items.length,
        files: 1,
      }),
    });
  });
}

export class CloudSyncService {
  constructor(private readonly getLocale: () => AppLocale = () => 'en-US') {}

  async downloadWithManifest(
    config: SyncConfig,
    onProgress?: SyncProgress,
    localBooks?: readonly Novel[],
    localModels: readonly AIModel[] = [],
  ): Promise<IncrementalDownloadResult> {
    const locale = this.getLocale();
    onProgress?.({ current: 0, total: 1, message: progressText(locale, 'checkingRemote') });

    const condEtag =
      config.knownRemoteSchemaVersion === MANIFEST_SCHEMA_VERSION
        ? config.lastRemoteETag
        : undefined;
    const response = await fetchCloudManifest(condEtag);

    if (response.notModified) {
      return { success: true, skipped: true, remoteETag: response.etag };
    }

    const { exists, manifest: rawManifest, etag, updatedAt } = response.data;
    if (!exists || !rawManifest) {
      return {
        success: true,
        skipped: false,
        remoteETag: '',
        remoteUpdatedAt: '',
        manifest: null,
        isInitialRemote: true,
        changedEntries: {},
        deletedEntries: [],
        remoteTombstones: {},
        remoteEntryKeys: [],
      };
    }

    let remoteManifest: GistManifest;
    try {
      remoteManifest = parseGistManifest(JSON.stringify(rawManifest));
    } catch (error) {
      if (!(error instanceof UnsupportedManifestVersionError)) throw error;
      return {
        success: true,
        skipped: false,
        remoteETag: etag,
        remoteUpdatedAt: updatedAt,
        manifest: { schemaVersion: error.version, updatedAt, entries: {} },
        schemaVersionTooNew: true,
        changedEntries: {},
        deletedEntries: [],
        remoteTombstones: {},
        remoteEntryKeys: [],
      };
    }

    const schemaVersion = effectiveSchemaVersion(remoteManifest);
    const needsSchemaUpgrade = schemaVersion < MANIFEST_SCHEMA_VERSION;
    const diff = diffManifests(remoteManifest, buildKnownAsManifest(config.knownRemoteHashes));
    const toRead = collectEntriesToRead(remoteManifest, diff, schemaVersion, needsSchemaUpgrade);

    let { changedEntries, failedEntryKeys } = await decodeCloudEntries(
      toRead,
      remoteManifest,
      onProgress,
      locale,
      localModels,
    );

    if (schemaVersion >= 6 && failedEntryKeys.length === 0 && localBooks) {
      const missingGroups = missingLocalChapterGroups(changedEntries, localBooks);
      if (missingGroups.length > 0) {
        const supplement = await decodeCloudEntries(
          missingGroups,
          remoteManifest,
          onProgress,
          locale,
          localModels,
        );
        Object.assign(changedEntries, supplement.changedEntries);
        failedEntryKeys.push(...supplement.failedEntryKeys);
        toRead.push(...missingGroups);
      }
    }

    if (schemaVersion >= 6 && failedEntryKeys.length === 0) {
      try {
        changedEntries = assembleChapterGroups(
          changedEntries,
          remoteManifest,
          config.knownRemoteHashes,
        );
      } catch (error) {
        console.error('[CloudSyncService] Chapter group assembly failed:', error);
        failedEntryKeys = [...toRead];
        changedEntries = {};
      }
    }

    onProgress?.({
      current: toRead.length,
      total: toRead.length,
      message: progressText(locale, 'downloaded'),
    });

    const remoteTombstones = extractRemoteTombstoneMap(remoteManifest);
    const deletedEntries = buildDeletedEntries(diff, remoteTombstones);

    return {
      success: true,
      skipped: false,
      remoteETag: etag,
      remoteUpdatedAt: updatedAt,
      manifest: remoteManifest,
      needsSchemaUpgrade,
      changedEntries,
      failedEntryKeys,
      deletedEntries,
      remoteTombstones,
      remoteEntryKeys: Object.keys(remoteManifest.entries),
    };
  }

  async verifyRemoteUnchanged(
    config: SyncConfig,
  ): Promise<{ status: 'unchanged'; etag: string } | { status: 'changed'; etag: string }> {
    const res = await fetchCloudManifest(config.lastRemoteETag);
    if (res.notModified) {
      return { status: 'unchanged', etag: res.etag };
    }
    if (!res.data.exists || !res.data.manifest) {
      return config.lastRemoteETag
        ? { status: 'changed', etag: '' }
        : { status: 'unchanged', etag: '' };
    }
    if (manifestMatchesKnownState(res.data.manifest, config)) {
      return { status: 'unchanged', etag: res.data.etag };
    }
    return { status: 'changed', etag: res.data.etag };
  }

  async uploadIncremental(
    config: SyncConfig,
    rawPayload: UploadPayload,
    onProgress?: SyncProgress,
    options: { preparedManifest?: GistManifest; overwrite?: boolean } = {},
  ): Promise<IncrementalUploadResult> {
    const locale = this.getLocale();
    // Defence in depth: whatever the caller passes, credentials and >64 KiB inline base64 covers
    // never leave the device — and manifest hashes must ALWAYS be computed on the stripped payload.
    const needsRehash = hasCloudStrippableContent(rawPayload);
    const payload = stripCloudCredentials(rawPayload);
    onProgress?.({ current: 0, total: 100, message: progressText(locale, 'computingManifest') });

    const localManifest =
      options.preparedManifest && !needsRehash
        ? {
            ...options.preparedManifest,
            entries: Object.fromEntries(
              Object.entries(options.preparedManifest.entries).map(([k, v]) => [k, { ...v }]),
            ),
          }
        : await buildLocalManifest(payload);

    const diff = diffManifests(
      localManifest,
      options.overwrite ? buildKnownAsManifest({}) : buildKnownAsManifest(config.knownRemoteHashes),
    );
    const toUpload = options.overwrite
      ? Object.keys(localManifest.entries)
      : [...diff.changed, ...diff.added];

    const serialized = await serializeChangedEntries(toUpload, payload, onProgress, locale);
    // Guarantee every uploaded blob's hash matches its committed manifest entry even if a caller
    // passed a stale preparedManifest for an already-stripped payload.
    const bookEntries = new Map(payload.novels.flatMap((book) => [...splitBookForSync(book)]));
    for (const key of toUpload) {
      const rawValue = bookEntries.get(key) ?? getAggregateOrMemoryPayload(key, payload);
      if (rawValue === null || !localManifest.entries[key]) continue;
      localManifest.entries[key].hash = await hashJson(rawValue);
    }

    const encoder = new TextEncoder();
    const totalInlineBytes = Object.values(serialized).reduce(
      (sum, text) => sum + encoder.encode(text).byteLength,
      0,
    );
    const useInline =
      totalInlineBytes <= INLINE_COMMIT_MAX_BYTES &&
      Object.keys(serialized).length <= INLINE_COMMIT_MAX_ENTRIES;

    onProgress?.({ current: 20, total: 100, message: progressText(locale, 'uploading') });

    if (!useInline) {
      await stageEntriesIndividually(serialized, localManifest, onProgress, locale);
    }

    const commitRes = await fetch('/api/sync/commit', {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        manifest: localManifest,
        ...(useInline ? { entries: serialized } : {}),
        expectedEtag: config.lastRemoteETag ?? '',
        force: options.overwrite === true,
      }),
    });

    await assertCloudResponseOk(commitRes);

    const committed = (await commitRes.json()) as CommitApiResponse;
    onProgress?.({ current: 100, total: 100, message: progressText(locale, 'uploaded') });

    return {
      success: true,
      gistId: '',
      remoteETag: committed.etag,
      remoteUpdatedAt: committed.updatedAt,
      manifest: localManifest,
      uploadedEntries: toUpload,
      deletedEntries: diff.deleted,
    };
  }

  static async getStatus(): Promise<CloudSyncStatus | null> {
    try {
      const response = await fetch('/api/sync/status', {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) return null;
      return (await response.json()) as CloudSyncStatus;
    } catch {
      return null;
    }
  }

  static async deleteRemoteLibrary(): Promise<boolean> {
    try {
      const response = await fetch('/api/sync/library', {
        method: 'DELETE',
        credentials: 'include',
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}
