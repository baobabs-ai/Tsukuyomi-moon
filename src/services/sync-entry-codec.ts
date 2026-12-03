import type { AIModel } from 'src/services/ai/types/ai-model';
import type { CoverHistoryItem, Novel } from 'src/models/novel';
import type { AppSettings } from 'src/models/settings';
import type { Memory } from 'src/models/memory';
import {
  ENTRY_KEYS,
  MANIFEST_SCHEMA_VERSION,
  novelEntryKey,
  parseChapterGroupEntryKey,
  parseMemoriesEntryKey,
  parseNovelEntryKey,
  type ChapterGroupPayload,
  type GistManifest,
  type ManifestDiff,
  type ManifestEntry,
  type MemoriesPayload,
  type MemoryTombstone,
} from 'src/models/manifest';
import { buildMemoriesPayload } from 'src/services/sync-manifest-builder';
import { compressString, decompressString } from 'src/utils/compression';
import { deserializeDates } from 'src/utils/serialize-dates';
import { normalizeBookLanguages } from './localization/normalize';
import { validateChapterGroup } from './sync-chapter-layout';

interface CompressedWrapper {
  format: 'gzip';
  data: string;
}

export type SyncEntryValue =
  | { kind: 'settings'; value: AppSettings }
  | { kind: 'ai-models'; value: AIModel[] }
  | { kind: 'cover-history'; value: CoverHistoryItem[] }
  | { kind: 'novel'; bookId: string; value: Novel; unchangedChapterIds?: string[] }
  | { kind: 'chapters'; bookId: string; value: ChapterGroupPayload }
  | { kind: 'memories'; bookId: string; value: MemoriesPayload };

export interface SyncUploadPayload {
  appSettings: AppSettings;
  aiModels: AIModel[];
  coverHistory: CoverHistoryItem[];
  novels: Novel[];
  memoriesByBook: Record<string, Memory[]>;
  memoryTombstonesByBook?: Record<string, MemoryTombstone[]>;
  tombstones?: Record<string, string>;
}

/**
 * 将 JSON 字符串压缩并封装为 { format: 'gzip', data } 载荷（压缩失败时回退原 JSON）
 */
export async function compressSyncJson(json: string): Promise<string> {
  try {
    const compressed = await compressString(json);
    const wrapper: CompressedWrapper = { format: 'gzip', data: compressed };
    return JSON.stringify(wrapper);
  } catch (e) {
    console.warn('[sync-entry-codec] 压缩失败，使用未压缩格式', e);
    return json;
  }
}

/**
 * 解析已存储的条目内容，自动处理 gzip 解压。
 */
export async function parseStoredSyncJson(content: string): Promise<unknown> {
  const parsed = JSON.parse(content);
  if (
    parsed &&
    typeof parsed === 'object' &&
    (parsed as CompressedWrapper).format === 'gzip' &&
    (parsed as CompressedWrapper).data
  ) {
    const decompressed = await decompressString((parsed as CompressedWrapper).data);
    return JSON.parse(decompressed);
  }
  return parsed;
}

/**
 * 解析 memories 条目的 raw payload（兼容 v3+ envelope 与 v2 扁平数组）。
 */
export function parseMemoriesEnvelope(raw: unknown): MemoriesPayload | null {
  if (Array.isArray(raw)) {
    return { memories: deserializeDates(raw) as Memory[] };
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as { memories?: unknown; tombstones?: unknown };
    if (Array.isArray(obj.memories)) {
      const memories = deserializeDates(obj.memories) as Memory[];
      const tombstones = Array.isArray(obj.tombstones)
        ? (obj.tombstones as MemoryTombstone[]).filter(
            (t) =>
              t &&
              typeof t.id === 'string' &&
              t.id.length > 0 &&
              typeof t.deletedAt === 'number' &&
              Number.isFinite(t.deletedAt),
          )
        : undefined;
      return tombstones && tombstones.length > 0 ? { memories, tombstones } : { memories };
    }
  }
  return null;
}

/**
 * 将已解析的 JSON 值反序列化为带类型的 SyncEntryValue（供 Gist 与 Cloud 共用）
 */
export function deserializeParsedEntry(
  entryKey: string,
  raw: unknown,
  schemaVersion = MANIFEST_SCHEMA_VERSION,
): SyncEntryValue | null {
  if (raw === null || raw === undefined) return null;

  if (entryKey === ENTRY_KEYS.SETTINGS) {
    return { kind: 'settings', value: deserializeDates(raw) as AppSettings };
  }
  if (entryKey === ENTRY_KEYS.AI_MODELS) {
    return { kind: 'ai-models', value: deserializeDates(raw) as AIModel[] };
  }
  if (entryKey === ENTRY_KEYS.COVER_HISTORY) {
    return { kind: 'cover-history', value: deserializeDates(raw) as CoverHistoryItem[] };
  }

  const novelBookId = parseNovelEntryKey(entryKey);
  if (novelBookId) {
    const book = normalizeBookLanguages(deserializeDates(raw) as Novel);
    if (book.id !== novelBookId) throw new Error('NOVEL_ID_MISMATCH');
    return { kind: 'novel', bookId: novelBookId, value: book };
  }

  const group = parseChapterGroupEntryKey(entryKey);
  if (group && schemaVersion >= 6) {
    const value = deserializeDates(raw) as ChapterGroupPayload;
    validateChapterGroup(value, group.bookId, group.groupId);
    return { kind: 'chapters', bookId: group.bookId, value };
  }

  const memoryBookId = parseMemoriesEntryKey(entryKey);
  if (memoryBookId) {
    const envelope = parseMemoriesEnvelope(raw);
    return envelope ? { kind: 'memories', bookId: memoryBookId, value: envelope } : null;
  }

  return null;
}

/**
 * 把 `knownRemoteHashes` 包装成一个只有 hash 的伪 manifest，用于 `diffManifests` 对照。
 */
export function buildKnownAsManifest(knownHashes: Record<string, string> | undefined): {
  schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  updatedAt: string;
  entries: Record<string, ManifestEntry>;
} {
  const hashes = knownHashes ?? {};
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    updatedAt: '',
    entries: Object.fromEntries(
      Object.entries(hashes).map(([k, h]) => [k, { hash: h, lastEdited: '' } as ManifestEntry]),
    ),
  };
}

/** 把远端 manifest 的 tombstones（{ deletedAt }）压扁为 entryKey -> deletedAt 映射 */
export function extractRemoteTombstoneMap(remoteManifest: GistManifest): Record<string, string> {
  return Object.fromEntries(
    Object.entries(remoteManifest.tombstones ?? {}).map(([k, v]) => [k, v.deletedAt]),
  );
}

/** 合并两种删除来源（隐式 diff.deleted + 显式 tombstones），返回带 deletedAt 的条目列表 */
export function buildDeletedEntries(
  diff: ManifestDiff,
  remoteTombstoneMap: Record<string, string>,
): Array<{ key: string; deletedAt?: string }> {
  const deletionKeys = new Set<string>(diff.deleted);
  for (const tk of Object.keys(remoteTombstoneMap)) deletionKeys.add(tk);

  const deletedEntries: Array<{ key: string; deletedAt?: string }> = [];
  for (const key of deletionKeys) {
    const ds = remoteTombstoneMap[key];
    deletedEntries.push(ds !== undefined ? { key, deletedAt: ds } : { key });
  }
  return deletedEntries;
}

/** 从 UploadPayload 中取出非书籍分片类 entry 对应的原始数据 */
export function getAggregateOrMemoryPayload(
  entryKey: string,
  payload: SyncUploadPayload,
): unknown {
  if (entryKey === ENTRY_KEYS.SETTINGS) return payload.appSettings;
  if (entryKey === ENTRY_KEYS.AI_MODELS) return payload.aiModels;
  if (entryKey === ENTRY_KEYS.COVER_HISTORY) return payload.coverHistory;

  const memBookId = parseMemoriesEntryKey(entryKey);
  if (memBookId) {
    return buildMemoriesPayload(
      payload.memoriesByBook[memBookId] ?? [],
      payload.memoryTombstonesByBook?.[memBookId],
    );
  }

  return null;
}

/** 计算本轮需要从远端读取的 entry key 列表（含受章节小组变更影响的父书籍元数据） */
export function collectEntriesToRead(
  remoteManifest: GistManifest,
  diff: ManifestDiff,
  schemaVersion: number,
  needsSchemaUpgrade: boolean,
): string[] {
  const toRead = needsSchemaUpgrade
    ? Object.keys(remoteManifest.entries)
    : [...diff.changed, ...diff.added];
  if (schemaVersion >= 6) {
    for (const key of [...toRead, ...diff.deleted]) {
      const group = parseChapterGroupEntryKey(key);
      if (group) {
        const bookKey = novelEntryKey(group.bookId);
        if (remoteManifest.entries[bookKey] && !toRead.includes(bookKey)) toRead.push(bookKey);
      }
    }
  }
  return toRead;
}
