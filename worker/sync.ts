import { touchUserActivity } from './auth';
import { computeEtag, decodeBlobFromStorage, encodeBlobForStorage, randomToken } from './crypto';
import { errorResponse, jsonResponse, parseJsonBody, readRequestTextCapped } from './http';
import type { D1PreparedStatement, PublicUser, WorkerEnv } from './types';

export const PLAN_QUOTA_BYTES: Record<string, number> = {
  free: 50 * 1024 * 1024, // 50 MiB
  reader: 250 * 1024 * 1024, // 250 MiB
  pro: 1024 * 1024 * 1024, // 1 GiB
};
export const FREE_INACTIVITY_TTL_DAYS = 90;
export const FREE_INACTIVITY_TTL_MS = FREE_INACTIVITY_TTL_DAYS * 24 * 60 * 60 * 1000;

const MAX_SINGLE_ENTRY_BYTES = 8 * 1024 * 1024; // 8 MiB compressed blob per entry
const MAX_COMMIT_BODY_BYTES = 12 * 1024 * 1024; // 12 MiB inline commit request
const MAX_BATCH_GET_KEYS = 100;
const R2_DELETE_BATCH_SIZE = 500;
/** Staged uploads that are not committed within this window are deleted from R2. */
export const PENDING_BLOB_TTL_MS = 60 * 60 * 1000;

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CHAPTER_GROUP_PATTERN = /^[0-9a-f]$/;
const SAFE_HASH_PATTERN = /^[a-f0-9]{16,128}$/;
const SINGLETON_KEYS = new Set(['settings', 'ai-models', 'cover-history']);

/**
 * Bytes a user currently occupies in R2: committed entry blobs plus every pending
 * (staged, in-flight, or retired-but-not-yet-deleted) blob that is not itself committed.
 * ?1 = user id, ?2 = JSON array of r2 keys to exclude (the ones being (re)reserved).
 */
const USER_R2_USAGE_SQL = `(
  (SELECT COALESCE(SUM(size_bytes), 0) FROM sync_entries WHERE user_id = ?1)
  + (SELECT COALESCE(SUM(p.size_bytes), 0) FROM sync_pending_blobs p
     WHERE p.user_id = ?1
       AND p.r2_key NOT IN (SELECT value FROM json_each(?2))
       AND NOT EXISTS (SELECT 1 FROM sync_entries e WHERE e.user_id = p.user_id AND e.r2_key = p.r2_key))
)`;

/** Every commit side effect is conditional on the manifest now carrying this commit's ETag. */
const COMMIT_GUARD_SQL = 'EXISTS (SELECT 1 FROM sync_manifests WHERE user_id = ?1 AND etag = ?2)';

interface SyncManifestRow {
  schema_version: number;
  manifest_json: string;
  etag: string;
  updated_at: string;
  last_synced_at: number;
  total_bytes: number;
  entry_count: number;
}

interface SyncEntryRow {
  entry_key: string;
  content_hash: string;
  r2_key: string;
  size_bytes: number;
}

interface PendingBlobRow {
  r2_key: string;
  size_bytes: number;
  expires_at: number;
}

interface IncomingManifest {
  schemaVersion: number;
  updatedAt?: string;
  entries: Record<string, { hash: string; lastEdited: string; chunks?: number }>;
  tombstones?: Record<string, { deletedAt: string }>;
}

interface CommitBody {
  manifest?: unknown;
  entries?: unknown;
  expectedEtag?: unknown;
  force?: unknown;
}

interface BatchGetBody {
  keys?: unknown;
}

interface EntryMeta {
  r2Key: string;
  size: number;
}

interface BlobReservation {
  r2Key: string;
  entryKey: string;
  size: number;
}

interface EncodedInlineEntry extends BlobReservation {
  encoded: string;
}

const textEncoder = new TextEncoder();

function isValidSyncEntryKey(key: string): boolean {
  if (!key || key.length > 200) return false;
  if (SINGLETON_KEYS.has(key)) return true;

  if (key.startsWith('novel:')) {
    return SAFE_ID_PATTERN.test(key.slice('novel:'.length));
  }
  if (key.startsWith('memories:')) {
    return SAFE_ID_PATTERN.test(key.slice('memories:'.length));
  }
  if (key.startsWith('chapters:')) {
    const rest = key.slice('chapters:'.length);
    const sep = rest.lastIndexOf(':');
    if (sep <= 0) return false;
    return (
      SAFE_ID_PATTERN.test(rest.slice(0, sep)) && CHAPTER_GROUP_PATTERN.test(rest.slice(sep + 1))
    );
  }
  return false;
}

function isValidContentHash(hash: string): boolean {
  return SAFE_HASH_PATTERN.test(hash);
}

/**
 * Content-addressed, strictly user-scoped R2 object key so concurrent writes or staged
 * uploads never overwrite an already-committed version of an entry before D1 CAS succeeds.
 */
function userEntryR2Key(userId: string, entryKey: string, contentHash: string): string {
  return `users/${userId}/blobs/${encodeURIComponent(entryKey)}/${contentHash}.json`;
}

export function resolveUserQuotaBytes(
  env: WorkerEnv,
  plan: string,
  quotaOverride: number | null | undefined,
): number {
  if (typeof quotaOverride === 'number' && Number.isFinite(quotaOverride) && quotaOverride >= 0) {
    return quotaOverride;
  }
  const globalOverride = Number(env.MAX_USER_STORAGE_BYTES);
  if (Number.isFinite(globalOverride) && globalOverride > 0) return globalOverride;
  if (plan === 'free') {
    const freeOverride = Number(env.FREE_STORAGE_QUOTA_BYTES);
    if (Number.isFinite(freeOverride) && freeOverride > 0) return freeOverride;
    return PLAN_QUOTA_BYTES.free!;
  }
  return PLAN_QUOTA_BYTES[plan] ?? PLAN_QUOTA_BYTES.free!;
}

async function loadUserQuota(
  env: WorkerEnv,
  user: PublicUser,
): Promise<{ plan: string; quotaBytes: number }> {
  const row = await env.DB.prepare('SELECT plan, quota_bytes FROM users WHERE id = ?')
    .bind(user.id)
    .first<{ plan: string; quota_bytes: number | null }>();
  const plan = row?.plan ?? user.plan;
  return { plan, quotaBytes: resolveUserQuotaBytes(env, plan, row?.quota_bytes) };
}

function byteSize(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function quotaExceeded(): Response {
  return errorResponse(413, 'STORAGE_QUOTA_EXCEEDED', 'Cloud library storage quota exceeded.');
}

function syncConflict(currentEtag?: string): Response {
  return errorResponse(
    409,
    'SYNC_CONFLICT',
    'Remote library changed concurrently.',
    currentEtag === undefined ? undefined : { currentEtag },
  );
}

function parseEntryKeyParam(pathname: string): string | null {
  const prefix = '/api/sync/entries/';
  if (!pathname.startsWith(prefix)) return null;
  const raw = pathname.slice(prefix.length);
  if (!raw || raw.includes('/')) return null;
  try {
    const decoded = decodeURIComponent(raw);
    return isValidSyncEntryKey(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function validateManifest(raw: unknown): IncomingManifest | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.schemaVersion !== 'number' ||
    !Number.isInteger(candidate.schemaVersion) ||
    candidate.schemaVersion < 1
  ) {
    return null;
  }
  if (
    !candidate.entries ||
    typeof candidate.entries !== 'object' ||
    Array.isArray(candidate.entries)
  ) {
    return null;
  }
  for (const [key, entry] of Object.entries(candidate.entries as Record<string, unknown>)) {
    if (!isValidSyncEntryKey(key)) return null;
    if (!entry || typeof entry !== 'object') return null;
    const item = entry as Record<string, unknown>;
    if (typeof item.hash !== 'string' || !isValidContentHash(item.hash)) return null;
  }
  return candidate as unknown as IncomingManifest;
}

interface ClaimedPendingBlobRow {
  r2_key: string;
  user_id: string;
  entry_key: string;
  size_bytes: number;
}

/**
 * Atomically reserves R2 space for a set of blobs. The single INSERT … SELECT only writes
 * rows when committed + pending + requested bytes stay within `quotaLimit`, so concurrent
 * uploads can never jointly overshoot it. When `perKeyLimit` is provided (for over-quota
 * staged shrinks), it also atomically bounds pending bytes for that entry key to strictly
 * less than its currently committed size.
 */
async function reserveBlobs(
  env: WorkerEnv,
  userId: string,
  items: BlobReservation[],
  expiresAt: number,
  quotaLimit: number,
  perKeyLimit?: { entryKey: string; maxBytes: number },
): Promise<boolean> {
  if (items.length === 0) return true;
  const payload = JSON.stringify(items.map((i) => ({ r: i.r2Key, k: i.entryKey, s: i.size })));
  const requested = items.reduce((sum, item) => sum + item.size, 0);
  const result = await env.DB.prepare(
    `INSERT INTO sync_pending_blobs (r2_key, user_id, entry_key, size_bytes, expires_at)
     SELECT json_extract(j.value, '$.r'), ?1, json_extract(j.value, '$.k'), json_extract(j.value, '$.s'), ?4
     FROM json_each(?3) j
     WHERE ${USER_R2_USAGE_SQL} + ?5 <= ?6
       AND (?7 < 0 OR (
         SELECT COALESCE(SUM(p.size_bytes), 0)
         FROM sync_pending_blobs p
         WHERE p.user_id = ?1
           AND p.entry_key = ?8
           AND p.r2_key NOT IN (SELECT value FROM json_each(?2))
           AND NOT EXISTS (SELECT 1 FROM sync_entries e WHERE e.user_id = p.user_id AND e.r2_key = p.r2_key)
       ) + ?5 < ?7)
     ON CONFLICT(r2_key) DO UPDATE SET size_bytes = excluded.size_bytes, expires_at = excluded.expires_at`,
  )
    .bind(
      userId,
      JSON.stringify(items.map((i) => i.r2Key)),
      payload,
      expiresAt,
      requested,
      quotaLimit,
      perKeyLimit ? perKeyLimit.maxBytes : -1,
      perKeyLimit ? perKeyLimit.entryKey : '',
    )
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/** Marks pending blobs as immediately expired and sweeps them (used when an upload/commit fails). */
async function releaseBlobs(env: WorkerEnv, userId: string, r2Keys: string[]): Promise<void> {
  if (r2Keys.length === 0) return;
  await env.DB.prepare(
    'UPDATE sync_pending_blobs SET expires_at = 0 WHERE user_id = ?1 AND r2_key IN (SELECT value FROM json_each(?2))',
  )
    .bind(userId, JSON.stringify(r2Keys))
    .run();
  await sweepExpiredPendingBlobs(env, Date.now(), userId);
}

/**
 * Atomically claims and removes expired pending blob rows that are not referenced by
 * `sync_entries` BEFORE deleting them from R2, preventing TOCTOU deletion of concurrently
 * re-reserved or committed content-addressed blobs. If R2 deletion fails, claimed rows are
 * restored with `INSERT OR IGNORE` so quota stays accurate and a later sweep retries.
 */
export async function sweepExpiredPendingBlobs(
  env: WorkerEnv,
  now: number,
  userId?: string,
): Promise<number> {
  const scopeAliased = userId ? 'AND p.user_id = ?2' : '';
  const scopeDirect = userId ? 'AND user_id = ?2' : '';

  const claimStmt = env.DB.prepare(
    `DELETE FROM sync_pending_blobs
     WHERE r2_key IN (
       SELECT p.r2_key FROM sync_pending_blobs p
       WHERE p.expires_at <= ?1 ${scopeAliased}
         AND NOT EXISTS (SELECT 1 FROM sync_entries e WHERE e.r2_key = p.r2_key)
       LIMIT ${R2_DELETE_BATCH_SIZE}
     )
       AND expires_at <= ?1
       AND NOT EXISTS (SELECT 1 FROM sync_entries e WHERE e.r2_key = sync_pending_blobs.r2_key)
     RETURNING r2_key, user_id, entry_key, size_bytes`,
  );
  const claimedRes = await (userId ? claimStmt.bind(now, userId) : claimStmt.bind(now)).all<
    ClaimedPendingBlobRow
  >();

  // Clean up any stale pending rows whose blobs are already committed in sync_entries (no R2 delete).
  const cleanupCommittedStmt = env.DB.prepare(
    `DELETE FROM sync_pending_blobs
     WHERE expires_at <= ?1 ${scopeDirect}
       AND EXISTS (SELECT 1 FROM sync_entries e WHERE e.r2_key = sync_pending_blobs.r2_key)`,
  );
  await (userId ? cleanupCommittedStmt.bind(now, userId) : cleanupCommittedStmt.bind(now)).run();

  const claimed = claimedRes.results;
  if (claimed.length === 0) return 0;

  // Verify none of the claimed content-addressed keys were concurrently re-reserved or committed
  // after the DELETE returned and before we issue R2.delete().
  const claimedKeys = claimed.map((row) => row.r2_key);
  const safeRes = await env.DB.prepare(
    `SELECT j.value AS r2_key
     FROM json_each(?1) j
     WHERE NOT EXISTS (SELECT 1 FROM sync_entries e WHERE e.r2_key = j.value)
       AND NOT EXISTS (SELECT 1 FROM sync_pending_blobs p WHERE p.r2_key = j.value)`,
  )
    .bind(JSON.stringify(claimedKeys))
    .all<{ r2_key: string }>();

  const safeKeys = safeRes.results.map((row) => row.r2_key);
  if (safeKeys.length === 0) return 0;

  try {
    await env.LIBRARY_BUCKET.delete(safeKeys);
  } catch (error) {
    const safeKeySet = new Set(safeKeys);
    const toRestore = claimed
      .filter((row) => safeKeySet.has(row.r2_key))
      .map((row) => ({ r: row.r2_key, u: row.user_id, k: row.entry_key, s: row.size_bytes }));
    await env.DB.prepare(
      `INSERT OR IGNORE INTO sync_pending_blobs (r2_key, user_id, entry_key, size_bytes, expires_at)
       SELECT json_extract(j.value, '$.r'), json_extract(j.value, '$.u'),
              json_extract(j.value, '$.k'), json_extract(j.value, '$.s'), 0
       FROM json_each(?1) j
       WHERE NOT EXISTS (SELECT 1 FROM sync_entries e WHERE e.r2_key = json_extract(j.value, '$.r'))`,
    )
      .bind(JSON.stringify(toRestore))
      .run();
    throw error;
  }

  return safeKeys.length;
}

async function sweepQuietly(env: WorkerEnv, userId: string): Promise<void> {
  try {
    await sweepExpiredPendingBlobs(env, Date.now(), userId);
  } catch (error) {
    // Best-effort: reservations stay counted against quota and the cron sweep retries.
    console.warn('[sync] pending blob sweep failed', error);
  }
}

async function readUserUsage(
  env: WorkerEnv,
  userId: string,
): Promise<{ committed: number; total: number }> {
  const row = await env.DB.prepare(
    `SELECT (SELECT COALESCE(SUM(size_bytes), 0) FROM sync_entries WHERE user_id = ?1) AS committed,
            ${USER_R2_USAGE_SQL} AS total`,
  )
    .bind(userId, '[]')
    .first<{ committed: number; total: number }>();
  return { committed: Number(row?.committed ?? 0), total: Number(row?.total ?? 0) };
}

async function handleGetManifest(
  request: Request,
  env: WorkerEnv,
  user: PublicUser,
): Promise<Response> {
  const row = await env.DB.prepare(
    'SELECT schema_version, manifest_json, etag, updated_at, total_bytes, entry_count FROM sync_manifests WHERE user_id = ?',
  )
    .bind(user.id)
    .first<SyncManifestRow>();

  if (!row) {
    return jsonResponse({ exists: false, manifest: null, etag: '', updatedAt: '' });
  }

  const ifNoneMatch = request.headers.get('if-none-match')?.trim();
  if (ifNoneMatch && ifNoneMatch === row.etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: row.etag,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  return jsonResponse(
    {
      exists: true,
      manifest: JSON.parse(row.manifest_json) as unknown,
      etag: row.etag,
      updatedAt: row.updated_at,
    },
    200,
    { ETag: row.etag },
  );
}

async function handleGetStatus(env: WorkerEnv, user: PublicUser): Promise<Response> {
  const [row, usage, quotaInfo] = await Promise.all([
    env.DB.prepare(
      'SELECT etag, updated_at, last_synced_at, total_bytes, entry_count FROM sync_manifests WHERE user_id = ?',
    )
      .bind(user.id)
      .first<
        Pick<SyncManifestRow, 'etag' | 'updated_at' | 'last_synced_at' | 'total_bytes' | 'entry_count'>
      >(),
    readUserUsage(env, user.id),
    loadUserQuota(env, user),
  ]);

  return jsonResponse({
    hasData: row !== null,
    entryCount: row?.entry_count ?? 0,
    totalBytes: row?.total_bytes ?? 0,
    pendingBytes: Math.max(0, usage.total - usage.committed),
    quotaBytes: quotaInfo.quotaBytes,
    plan: quotaInfo.plan,
    inactivityExpiryDays: quotaInfo.plan === 'free' ? FREE_INACTIVITY_TTL_DAYS : null,
    lastSyncedAt: row?.last_synced_at ? Number(row.last_synced_at) : null,
    updatedAt: row?.updated_at ?? null,
    etag: row?.etag ?? '',
  });
}

async function readR2BlobText(
  env: WorkerEnv,
  userId: string,
  r2Key: string,
): Promise<string | null> {
  const obj = await env.LIBRARY_BUCKET.get(r2Key);
  if (!obj) return null;
  const raw = await obj.text();
  return decodeBlobFromStorage(raw, env.SYNC_ENCRYPTION_KEY, userId);
}

async function handleGetEntry(
  entryKey: string,
  env: WorkerEnv,
  user: PublicUser,
): Promise<Response> {
  const row = await env.DB.prepare(
    'SELECT r2_key FROM sync_entries WHERE user_id = ? AND entry_key = ?',
  )
    .bind(user.id, entryKey)
    .first<{ r2_key: string }>();

  if (!row) {
    return errorResponse(404, 'ENTRY_NOT_FOUND', 'Sync entry not found.');
  }

  try {
    const content = await readR2BlobText(env, user.id, row.r2_key);
    if (content === null) {
      return errorResponse(404, 'ENTRY_NOT_FOUND', 'Sync entry blob not found.');
    }
    return new Response(content, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    return errorResponse(500, 'ENTRY_DECODE_FAILED', 'Could not decode stored sync entry.');
  }
}

async function handleBatchGet(
  request: Request,
  env: WorkerEnv,
  user: PublicUser,
): Promise<Response> {
  const parsed = await parseJsonBody<BatchGetBody>(request, 64 * 1024);
  if (!parsed.ok) return parsed.response;

  const rawKeys = parsed.data.keys;
  if (!Array.isArray(rawKeys) || rawKeys.length > MAX_BATCH_GET_KEYS) {
    return errorResponse(
      400,
      'INVALID_KEYS',
      `keys must be an array of at most ${MAX_BATCH_GET_KEYS} entries.`,
    );
  }

  const keys: string[] = [];
  for (const item of rawKeys) {
    if (typeof item !== 'string' || !isValidSyncEntryKey(item)) {
      return errorResponse(400, 'INVALID_ENTRY_KEY', 'One or more sync entry keys are invalid.');
    }
    keys.push(item);
  }

  if (keys.length === 0) {
    return jsonResponse({ entries: {} });
  }

  const entryRows = await env.DB.prepare(
    'SELECT entry_key, content_hash, r2_key, size_bytes FROM sync_entries WHERE user_id = ?',
  )
    .bind(user.id)
    .all<SyncEntryRow>();
  const r2KeyByEntry = new Map(entryRows.results.map((r) => [r.entry_key, r.r2_key]));

  const pairs = await Promise.all(
    keys.map(async (key) => {
      const r2Key = r2KeyByEntry.get(key);
      const value = r2Key ? await readR2BlobText(env, user.id, r2Key) : null;
      return [key, value] as const;
    }),
  );
  return jsonResponse({ entries: Object.fromEntries(pairs) });
}

async function handlePutEntry(
  request: Request,
  url: URL,
  entryKey: string,
  env: WorkerEnv,
  user: PublicUser,
): Promise<Response> {
  const contentHash = url.searchParams.get('hash')?.trim() ?? '';
  if (!isValidContentHash(contentHash)) {
    return errorResponse(400, 'INVALID_HASH', 'A valid content hash query parameter is required.');
  }

  const raw = await readRequestTextCapped(request, MAX_SINGLE_ENTRY_BYTES);
  if (!raw.ok) {
    return raw.reason === 'too_large'
      ? errorResponse(413, 'ENTRY_TOO_LARGE', 'Sync entry exceeds maximum allowed size.')
      : errorResponse(400, 'INVALID_BODY', 'Could not read sync entry body.');
  }
  const rawBody = raw.text;

  const r2Key = userEntryR2Key(user.id, entryKey, contentHash);
  const alreadyCommitted = await env.DB.prepare(
    'SELECT size_bytes FROM sync_entries WHERE user_id = ? AND r2_key = ?',
  )
    .bind(user.id, r2Key)
    .first<{ size_bytes: number }>();
  if (alreadyCommitted) {
    // Content-addressed: the identical version is already stored; nothing new to bill.
    return jsonResponse({
      ok: true,
      key: entryKey,
      hash: contentHash,
      sizeBytes: alreadyCommitted.size_bytes,
    });
  }

  await sweepQuietly(env, user.id);

  const [{ quotaBytes }, existingEntry, usage] = await Promise.all([
    loadUserQuota(env, user),
    env.DB.prepare('SELECT size_bytes FROM sync_entries WHERE user_id = ? AND entry_key = ?')
      .bind(user.id, entryKey)
      .first<{ size_bytes: number }>(),
    readUserUsage(env, user.id),
  ]);
  const encoded = await encodeBlobForStorage(rawBody, env.SYNC_ENCRYPTION_KEY, user.id);
  const size = byteSize(encoded);
  const replacedBytes = Number(existingEntry?.size_bytes ?? 0);
  const isShrinkingEntryOverQuota =
    usage.committed > quotaBytes && existingEntry !== null && size < replacedBytes;
  const reserveLimit = isShrinkingEntryOverQuota
    ? Math.max(quotaBytes + replacedBytes, usage.committed * 2)
    : quotaBytes + replacedBytes;
  const reserved = await reserveBlobs(
    env,
    user.id,
    [{ r2Key, entryKey, size }],
    Date.now() + PENDING_BLOB_TTL_MS,
    reserveLimit,
    isShrinkingEntryOverQuota ? { entryKey, maxBytes: replacedBytes } : undefined,
  );
  if (!reserved) return quotaExceeded();

  try {
    await env.LIBRARY_BUCKET.put(r2Key, encoded, {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
    });
  } catch (error) {
    await releaseBlobs(env, user.id, [r2Key]);
    throw error;
  }

  return jsonResponse({ ok: true, key: entryKey, hash: contentHash, sizeBytes: size });
}

function validateInlineEntries(
  rawEntries: unknown,
): { ok: true; entries: Record<string, string> } | { ok: false; response: Response } {
  if (rawEntries === undefined) return { ok: true, entries: {} };
  if (!rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) {
    return {
      ok: false,
      response: errorResponse(400, 'INVALID_ENTRIES', 'entries must be an object'),
    };
  }
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawEntries as Record<string, unknown>)) {
    if (!isValidSyncEntryKey(key) || typeof value !== 'string') {
      return {
        ok: false,
        response: errorResponse(400, 'INVALID_ENTRY', 'Invalid entry key or content.'),
      };
    }
    if (byteSize(value) > MAX_SINGLE_ENTRY_BYTES) {
      return {
        ok: false,
        response: errorResponse(413, 'ENTRY_TOO_LARGE', `Entry ${key} exceeds size limit.`),
      };
    }
    entries[key] = value;
  }
  return { ok: true, entries };
}

/** Encodes inline entries that are not already committed under the same content-addressed key. */
async function encodeNewInlineEntries(
  env: WorkerEnv,
  userId: string,
  manifest: IncomingManifest,
  inlineEntries: Record<string, string>,
  committedR2Keys: Set<string>,
): Promise<EncodedInlineEntry[]> {
  const pending = Object.entries(inlineEntries).flatMap(([key, value]) => {
    const entry = manifest.entries[key];
    if (!entry) return [];
    const r2Key = userEntryR2Key(userId, key, entry.hash);
    return committedR2Keys.has(r2Key) ? [] : [{ key, value, r2Key }];
  });
  return Promise.all(
    pending.map(async ({ key, value, r2Key }) => {
      const encoded = await encodeBlobForStorage(value, env.SYNC_ENCRYPTION_KEY, userId);
      return { r2Key, entryKey: key, size: byteSize(encoded), encoded };
    }),
  );
}

async function resolveCommittedEntries(
  env: WorkerEnv,
  userId: string,
  manifest: IncomingManifest,
  inlineByR2Key: Map<string, EncodedInlineEntry>,
  existingByKey: Map<string, SyncEntryRow>,
): Promise<
  { ok: true; meta: Map<string, EntryMeta>; totalBytes: number } | { ok: false; response: Response }
> {
  const committedByR2Key = new Map([...existingByKey.values()].map((row) => [row.r2_key, row]));
  const pendingRows = await env.DB.prepare(
    'SELECT r2_key, size_bytes, expires_at FROM sync_pending_blobs WHERE user_id = ? AND expires_at > ?',
  )
    .bind(userId, Date.now())
    .all<PendingBlobRow>();
  const pendingByR2Key = new Map(pendingRows.results.map((row) => [row.r2_key, row]));

  const meta = new Map<string, EntryMeta>();
  let totalBytes = 0;

  for (const [key, entry] of Object.entries(manifest.entries)) {
    const r2Key = userEntryR2Key(userId, key, entry.hash);
    const size =
      inlineByR2Key.get(r2Key)?.size ??
      committedByR2Key.get(r2Key)?.size_bytes ??
      (pendingByR2Key.has(r2Key) && (await env.LIBRARY_BUCKET.head(r2Key))
        ? pendingByR2Key.get(r2Key)!.size_bytes
        : undefined);

    if (size === undefined) {
      return {
        ok: false,
        response: errorResponse(400, 'MISSING_ENTRY_BLOB', `Missing uploaded blob for ${key}.`),
      };
    }
    meta.set(key, { r2Key, size });
    totalBytes += size;
  }

  return { ok: true, meta, totalBytes };
}

function buildManifestStatement(
  env: WorkerEnv,
  userId: string,
  manifest: IncomingManifest,
  manifestJson: string,
  newEtag: string,
  nowIso: string,
  nowMs: number,
  totalBytes: number,
  mode: { force: boolean; hasExisting: boolean; expectedEtag: string },
): D1PreparedStatement {
  const entryCount = Object.keys(manifest.entries).length;
  const values = [userId, manifest.schemaVersion, manifestJson, newEtag, nowIso, nowMs, totalBytes];

  if (mode.force || !mode.hasExisting) {
    const verb = mode.force ? 'INSERT OR REPLACE' : 'INSERT OR IGNORE';
    return env.DB.prepare(
      `${verb} INTO sync_manifests (user_id, schema_version, manifest_json, etag, updated_at, last_synced_at, total_bytes, entry_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(...values, entryCount);
  }
  return env.DB.prepare(
    `UPDATE sync_manifests
     SET schema_version = ?2, manifest_json = ?3, etag = ?4, updated_at = ?5, last_synced_at = ?6, total_bytes = ?7, entry_count = ?8
     WHERE user_id = ?1 AND etag = ?9`,
  ).bind(...values, entryCount, mode.expectedEtag);
}

interface CommitEntryRow {
  k: string;
  h: string;
  r: string;
  s: number;
}

/**
 * Builds the single D1 batch (one implicit SQLite transaction) for a commit. The manifest CAS
 * runs first; every other statement is guarded by "manifest now has newEtag", so a lost CAS
 * changes nothing, and any statement failure rolls back the manifest together with entries.
 *
 * Retirement and deletion are derived directly from live `sync_entries` inside the transaction
 * (rather than a stale pre-transaction snapshot), so `force: true` commits racing with another
 * device can never leave orphaned `sync_entries` rows or leaked R2 blobs.
 */
function buildCommitBatch(
  env: WorkerEnv,
  userId: string,
  newEtag: string,
  nowIso: string,
  manifestStmt: D1PreparedStatement,
  entries: CommitEntryRow[],
): D1PreparedStatement[] {
  const activeEntryKeysJson = JSON.stringify(entries.map((entry) => entry.k));
  const activeR2KeysJson = JSON.stringify(entries.map((entry) => entry.r));
  const entriesJson = JSON.stringify(entries);

  return [
    manifestStmt,
    env.DB.prepare(
      `INSERT OR REPLACE INTO sync_pending_blobs (r2_key, user_id, entry_key, size_bytes, expires_at)
       SELECT e.r2_key, e.user_id, e.entry_key, e.size_bytes, 0
       FROM sync_entries e
       WHERE e.user_id = ?1
         AND e.r2_key NOT IN (SELECT value FROM json_each(?3))
         AND ${COMMIT_GUARD_SQL}`,
    ).bind(userId, newEtag, activeR2KeysJson),
    env.DB.prepare(
      `DELETE FROM sync_entries
       WHERE user_id = ?1
         AND entry_key NOT IN (SELECT value FROM json_each(?3))
         AND ${COMMIT_GUARD_SQL}`,
    ).bind(userId, newEtag, activeEntryKeysJson),
    env.DB.prepare(
      `INSERT INTO sync_entries (user_id, entry_key, content_hash, r2_key, size_bytes, updated_at)
       SELECT ?1, json_extract(j.value, '$.k'), json_extract(j.value, '$.h'),
              json_extract(j.value, '$.r'), json_extract(j.value, '$.s'), ?3
       FROM json_each(?4) j
       WHERE ${COMMIT_GUARD_SQL}
       ON CONFLICT(user_id, entry_key) DO UPDATE SET
         content_hash = excluded.content_hash,
         r2_key = excluded.r2_key,
         size_bytes = excluded.size_bytes,
         updated_at = excluded.updated_at
       WHERE sync_entries.content_hash != excluded.content_hash
          OR sync_entries.r2_key != excluded.r2_key
          OR sync_entries.size_bytes != excluded.size_bytes`,
    ).bind(userId, newEtag, nowIso, entriesJson),
    env.DB.prepare(
      `DELETE FROM sync_pending_blobs
       WHERE user_id = ?1 AND r2_key IN (SELECT r2_key FROM sync_entries WHERE user_id = ?1)
         AND ${COMMIT_GUARD_SQL}`,
    ).bind(userId, newEtag),
  ];
}

async function writeInlineBlobs(env: WorkerEnv, blobs: EncodedInlineEntry[]): Promise<void> {
  await Promise.all(
    blobs.map((blob) =>
      env.LIBRARY_BUCKET.put(blob.r2Key, blob.encoded, {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
      }),
    ),
  );
}

function checkCommitPrecondition(
  existingManifest: SyncManifestRow | null,
  expectedEtag: string,
  force: boolean,
): Response | null {
  if (force) return null;
  if (existingManifest && existingManifest.etag !== expectedEtag) {
    return syncConflict(existingManifest.etag);
  }
  if (!existingManifest && expectedEtag) {
    return syncConflict('');
  }
  return null;
}

async function checkAndReserveCommitQuota(
  env: WorkerEnv,
  user: PublicUser,
  existingCommittedBytes: number,
  retiredCommittedBytes: number,
  nextTotalBytes: number,
  inlineBlobs: EncodedInlineEntry[],
): Promise<boolean> {
  const { quotaBytes } = await loadUserQuota(env, user);
  const isShrinkingOverQuota =
    existingCommittedBytes > quotaBytes && nextTotalBytes < existingCommittedBytes;
  if (nextTotalBytes > quotaBytes && !isShrinkingOverQuota) {
    return false;
  }
  let reserveLimit = quotaBytes + retiredCommittedBytes;
  if (isShrinkingOverQuota && inlineBlobs.length > 0) {
    const usage = await readUserUsage(env, user.id);
    const inlineRequested = inlineBlobs.reduce((sum, blob) => sum + blob.size, 0);
    reserveLimit = Math.max(reserveLimit, usage.total + inlineRequested);
  }
  return reserveBlobs(env, user.id, inlineBlobs, Date.now() + PENDING_BLOB_TTL_MS, reserveLimit);
}

async function handleCommit(
  request: Request,
  env: WorkerEnv,
  user: PublicUser,
): Promise<Response> {
  const parsed = await parseJsonBody<CommitBody>(request, MAX_COMMIT_BODY_BYTES);
  if (!parsed.ok) return parsed.response;

  const manifest = validateManifest(parsed.data.manifest);
  if (!manifest) {
    return errorResponse(400, 'INVALID_MANIFEST', 'Sync manifest is invalid.');
  }

  const inlineResult = validateInlineEntries(parsed.data.entries);
  if (!inlineResult.ok) return inlineResult.response;

  const force = parsed.data.force === true;
  const expectedEtag =
    typeof parsed.data.expectedEtag === 'string' ? parsed.data.expectedEtag.trim() : '';

  const existingManifest = await env.DB.prepare(
    'SELECT schema_version, manifest_json, etag, updated_at, last_synced_at, total_bytes, entry_count FROM sync_manifests WHERE user_id = ?',
  )
    .bind(user.id)
    .first<SyncManifestRow>();

  const preconditionError = checkCommitPrecondition(existingManifest, expectedEtag, force);
  if (preconditionError) return preconditionError;

  await sweepQuietly(env, user.id);

  const existingEntriesResult = await env.DB.prepare(
    'SELECT entry_key, content_hash, r2_key, size_bytes FROM sync_entries WHERE user_id = ?',
  )
    .bind(user.id)
    .all<SyncEntryRow>();
  const existingByKey = new Map(existingEntriesResult.results.map((r) => [r.entry_key, r]));

  const inlineBlobs = await encodeNewInlineEntries(
    env,
    user.id,
    manifest,
    inlineResult.entries,
    new Set(existingEntriesResult.results.map((r) => r.r2_key)),
  );
  const inlineByR2Key = new Map(inlineBlobs.map((blob) => [blob.r2Key, blob]));

  const resolved = await resolveCommittedEntries(
    env,
    user.id,
    manifest,
    inlineByR2Key,
    existingByKey,
  );
  if (!resolved.ok) return resolved.response;

  const activeR2Keys = new Set([...resolved.meta.values()].map((item) => item.r2Key));
  const retiredCommittedBytes = existingEntriesResult.results
    .filter((row) => !activeR2Keys.has(row.r2_key))
    .reduce((sum, row) => sum + Number(row.size_bytes), 0);

  const existingCommittedBytes = existingManifest?.total_bytes ?? 0;
  const reserved = await checkAndReserveCommitQuota(
    env,
    user,
    existingCommittedBytes,
    retiredCommittedBytes,
    resolved.totalBytes,
    inlineBlobs,
  );
  if (!reserved) return quotaExceeded();

  const inlineR2Keys = inlineBlobs.map((blob) => blob.r2Key);

  let committed = false;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const normalizedManifest: IncomingManifest = { ...manifest, updatedAt: nowIso };
  const manifestJson = JSON.stringify(normalizedManifest);
  const newEtag = await computeEtag(`${user.id}:${nowIso}:${randomToken(8)}:${manifestJson}`);
  try {
    await writeInlineBlobs(env, inlineBlobs);
    const manifestEntries: CommitEntryRow[] = Object.entries(normalizedManifest.entries).map(
      ([key, entry]) => {
        const info = resolved.meta.get(key)!;
        return { k: key, h: entry.hash, r: info.r2Key, s: info.size };
      },
    );
    const manifestStmt = buildManifestStatement(
      env,
      user.id,
      normalizedManifest,
      manifestJson,
      newEtag,
      nowIso,
      nowMs,
      resolved.totalBytes,
      { force, hasExisting: existingManifest !== null, expectedEtag },
    );
    const results = await env.DB.batch(
      buildCommitBatch(env, user.id, newEtag, nowIso, manifestStmt, manifestEntries),
    );
    committed = (results[0]?.meta?.changes ?? 0) > 0;
  } finally {
    if (!committed) await releaseBlobs(env, user.id, inlineR2Keys);
  }

  if (!committed) return syncConflict();

  await touchUserActivity(env.DB, user.id, nowMs);

  // Superseded blobs were retired (expires_at = 0) inside the transaction; delete them now.
  // If R2 is unavailable they stay tracked (and counted) until the next sweep succeeds.
  await sweepQuietly(env, user.id);

  return jsonResponse(
    {
      ok: true,
      etag: newEtag,
      updatedAt: nowIso,
      totalBytes: resolved.totalBytes,
      entryCount: Object.keys(manifest.entries).length,
    },
    200,
    { ETag: newEtag },
  );
}

/**
 * Atomically detaches and deletes a user's cloud sync library from both D1 and R2.
 * Leaves the user account intact (used by user self-delete, inactivity purge, and admin clear).
 */
export async function deleteUserCloudLibrary(env: WorkerEnv, userId: string): Promise<void> {
  // 1) Atomically detach the library in D1 while keeping every blob tracked for deletion.
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR REPLACE INTO sync_pending_blobs (r2_key, user_id, entry_key, size_bytes, expires_at)
       SELECT r2_key, user_id, entry_key, size_bytes, 0 FROM sync_entries WHERE user_id = ?`,
    ).bind(userId),
    env.DB.prepare('UPDATE sync_pending_blobs SET expires_at = 0 WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM sync_entries WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM sync_manifests WHERE user_id = ?').bind(userId),
  ]);

  // 2) Remove every object under the user's prefix (including untracked legacy objects).
  const prefix = `users/${userId}/`;
  let cursor: string | undefined;
  do {
    const page = await env.LIBRARY_BUCKET.list({
      prefix,
      limit: R2_DELETE_BATCH_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    if (page.objects.length > 0) {
      await env.LIBRARY_BUCKET.delete(page.objects.map((obj) => obj.key));
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  // 3) Only forget the reservations once R2 deletion succeeded; otherwise the sweep retries.
  await env.DB.prepare('DELETE FROM sync_pending_blobs WHERE user_id = ?').bind(userId).run();
}

async function handleDeleteLibrary(env: WorkerEnv, user: PublicUser): Promise<Response> {
  await deleteUserCloudLibrary(env, user.id);
  return jsonResponse({ ok: true });
}

export async function handleSyncRoute(
  request: Request,
  url: URL,
  env: WorkerEnv,
  user: PublicUser,
): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === '/api/sync/manifest' && method === 'GET') {
    return handleGetManifest(request, env, user);
  }
  if (path === '/api/sync/status' && method === 'GET') {
    return handleGetStatus(env, user);
  }
  if (path === '/api/sync/batch-get' && method === 'POST') {
    return handleBatchGet(request, env, user);
  }
  if (path === '/api/sync/commit' && method === 'PUT') {
    return handleCommit(request, env, user);
  }
  if (path === '/api/sync/library' && method === 'DELETE') {
    return handleDeleteLibrary(env, user);
  }

  if (path.startsWith('/api/sync/entries/')) {
    const entryKey = parseEntryKeyParam(path);
    if (!entryKey) {
      return errorResponse(400, 'INVALID_ENTRY_KEY', 'Invalid sync entry key.');
    }
    if (method === 'GET') return handleGetEntry(entryKey, env, user);
    if (method === 'PUT') return handlePutEntry(request, url, entryKey, env, user);
  }

  return null;
}
