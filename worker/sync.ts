import { computeEtag, decodeBlobFromStorage, encodeBlobForStorage } from './crypto';
import { errorResponse, jsonResponse, parseJsonBody } from './http';
import type { D1PreparedStatement, PublicUser, WorkerEnv } from './types';

const DEFAULT_MAX_USER_STORAGE_BYTES = 250 * 1024 * 1024; // 250 MiB per account
const MAX_SINGLE_ENTRY_BYTES = 8 * 1024 * 1024; // 8 MiB compressed blob per entry
const MAX_COMMIT_BODY_BYTES = 12 * 1024 * 1024; // 12 MiB inline commit request
const MAX_BATCH_GET_KEYS = 100;
const R2_DELETE_BATCH_SIZE = 500;

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CHAPTER_GROUP_PATTERN = /^[0-9a-f]$/;
const SAFE_HASH_PATTERN = /^[a-f0-9]{16,128}$/;
const SINGLETON_KEYS = new Set(['settings', 'ai-models', 'cover-history']);

interface SyncManifestRow {
  schema_version: number;
  manifest_json: string;
  etag: string;
  updated_at: string;
  total_bytes: number;
  entry_count: number;
}

interface SyncEntryRow {
  entry_key: string;
  content_hash: string;
  r2_key: string;
  size_bytes: number;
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

function getQuotaBytes(env: WorkerEnv): number {
  const parsed = Number(env.MAX_USER_STORAGE_BYTES);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_USER_STORAGE_BYTES;
}

function byteSize(text: string): number {
  return textEncoder.encode(text).byteLength;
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
  const row = await env.DB.prepare(
    'SELECT etag, updated_at, total_bytes, entry_count FROM sync_manifests WHERE user_id = ?',
  )
    .bind(user.id)
    .first<Pick<SyncManifestRow, 'etag' | 'updated_at' | 'total_bytes' | 'entry_count'>>();

  return jsonResponse({
    hasData: row !== null,
    entryCount: row?.entry_count ?? 0,
    totalBytes: row?.total_bytes ?? 0,
    quotaBytes: getQuotaBytes(env),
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

  const rawBody = await request.text();
  const size = byteSize(rawBody);
  if (size > MAX_SINGLE_ENTRY_BYTES) {
    return errorResponse(413, 'ENTRY_TOO_LARGE', 'Sync entry exceeds maximum allowed size.');
  }

  const quotaBytes = getQuotaBytes(env);
  const existingRow = await env.DB.prepare(
    'SELECT total_bytes FROM sync_manifests WHERE user_id = ?',
  )
    .bind(user.id)
    .first<{ total_bytes: number }>();
  const prevEntry = await env.DB.prepare(
    'SELECT size_bytes FROM sync_entries WHERE user_id = ? AND entry_key = ?',
  )
    .bind(user.id, entryKey)
    .first<{ size_bytes: number }>();

  const projected = (existingRow?.total_bytes ?? 0) - (prevEntry?.size_bytes ?? 0) + size;
  if (projected > quotaBytes) {
    return errorResponse(413, 'STORAGE_QUOTA_EXCEEDED', 'Cloud library storage quota exceeded.');
  }

  const encoded = await encodeBlobForStorage(rawBody, env.SYNC_ENCRYPTION_KEY, user.id);
  const r2Key = userEntryR2Key(user.id, entryKey, contentHash);
  await env.LIBRARY_BUCKET.put(r2Key, encoded, {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });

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

async function resolveCommittedEntries(
  env: WorkerEnv,
  userId: string,
  manifest: IncomingManifest,
  inlineEntries: Record<string, string>,
  existingByKey: Map<string, SyncEntryRow>,
): Promise<
  | { ok: true; meta: Map<string, { r2Key: string; size: number }>; totalBytes: number }
  | { ok: false; response: Response }
> {
  const meta = new Map<string, { r2Key: string; size: number }>();
  let totalBytes = 0;

  for (const [key, entry] of Object.entries(manifest.entries)) {
    const r2Key = userEntryR2Key(userId, key, entry.hash);

    if (key in inlineEntries) {
      const size = byteSize(inlineEntries[key]!);
      meta.set(key, { r2Key, size });
      totalBytes += size;
      continue;
    }

    const existing = existingByKey.get(key);
    if (existing && existing.content_hash === entry.hash && existing.r2_key === r2Key) {
      meta.set(key, { r2Key, size: existing.size_bytes });
      totalBytes += existing.size_bytes;
      continue;
    }

    const staged = await env.LIBRARY_BUCKET.head(r2Key);
    if (!staged) {
      return {
        ok: false,
        response: errorResponse(400, 'MISSING_ENTRY_BLOB', `Missing uploaded blob for ${key}.`),
      };
    }
    meta.set(key, { r2Key, size: staged.size });
    totalBytes += staged.size;
  }

  return { ok: true, meta, totalBytes };
}

async function persistCommitToD1(
  env: WorkerEnv,
  userId: string,
  manifest: IncomingManifest,
  manifestJson: string,
  newEtag: string,
  nowIso: string,
  entryMeta: Map<string, { r2Key: string; size: number }>,
  totalBytes: number,
  existingManifest: SyncManifestRow | null,
  expectedEtag: string,
  force: boolean,
  obsoleteKeys: string[],
): Promise<boolean> {
  const entryCount = Object.keys(manifest.entries).length;
  let manifestStmt: D1PreparedStatement;

  if (force) {
    manifestStmt = env.DB.prepare(
      `INSERT OR REPLACE INTO sync_manifests (user_id, schema_version, manifest_json, etag, updated_at, total_bytes, entry_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(userId, manifest.schemaVersion, manifestJson, newEtag, nowIso, totalBytes, entryCount);
  } else if (existingManifest) {
    manifestStmt = env.DB.prepare(
      `UPDATE sync_manifests
       SET schema_version = ?, manifest_json = ?, etag = ?, updated_at = ?, total_bytes = ?, entry_count = ?
       WHERE user_id = ? AND etag = ?`,
    ).bind(
      manifest.schemaVersion,
      manifestJson,
      newEtag,
      nowIso,
      totalBytes,
      entryCount,
      userId,
      expectedEtag,
    );
  } else {
    manifestStmt = env.DB.prepare(
      `INSERT OR IGNORE INTO sync_manifests (user_id, schema_version, manifest_json, etag, updated_at, total_bytes, entry_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(userId, manifest.schemaVersion, manifestJson, newEtag, nowIso, totalBytes, entryCount);
  }

  const manifestResult = await manifestStmt.run();
  if (!force && (manifestResult.meta?.changes ?? 1) === 0) {
    return false;
  }

  const entryStatements: D1PreparedStatement[] = [];
  for (const [key, entry] of Object.entries(manifest.entries)) {
    const info = entryMeta.get(key)!;
    entryStatements.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO sync_entries (user_id, entry_key, content_hash, r2_key, size_bytes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(userId, key, entry.hash, info.r2Key, info.size, nowIso),
    );
  }
  for (const removedKey of obsoleteKeys) {
    entryStatements.push(
      env.DB.prepare('DELETE FROM sync_entries WHERE user_id = ? AND entry_key = ?').bind(
        userId,
        removedKey,
      ),
    );
  }

  if (entryStatements.length > 0) {
    await env.DB.batch(entryStatements);
  }
  return true;
}

function collectObsoleteR2Keys(
  existingByKey: Map<string, SyncEntryRow>,
  entryMeta: Map<string, { r2Key: string; size: number }>,
): string[] {
  const activeR2Keys = new Set([...entryMeta.values()].map((item) => item.r2Key));
  const stale: string[] = [];
  for (const row of existingByKey.values()) {
    if (!activeR2Keys.has(row.r2_key)) {
      stale.push(row.r2_key);
    }
  }
  return stale;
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
    'SELECT schema_version, manifest_json, etag, updated_at, total_bytes, entry_count FROM sync_manifests WHERE user_id = ?',
  )
    .bind(user.id)
    .first<SyncManifestRow>();

  if (!force) {
    if (existingManifest && existingManifest.etag !== expectedEtag) {
      return errorResponse(409, 'SYNC_CONFLICT', 'Remote library changed concurrently.', {
        currentEtag: existingManifest.etag,
      });
    }
    if (!existingManifest && expectedEtag) {
      return errorResponse(409, 'SYNC_CONFLICT', 'Remote library state changed concurrently.', {
        currentEtag: '',
      });
    }
  }

  const existingEntriesResult = await env.DB.prepare(
    'SELECT entry_key, content_hash, r2_key, size_bytes FROM sync_entries WHERE user_id = ?',
  )
    .bind(user.id)
    .all<SyncEntryRow>();
  const existingByKey = new Map(existingEntriesResult.results.map((r) => [r.entry_key, r]));

  const resolved = await resolveCommittedEntries(
    env,
    user.id,
    manifest,
    inlineResult.entries,
    existingByKey,
  );
  if (!resolved.ok) return resolved.response;

  const quotaBytes = getQuotaBytes(env);
  if (resolved.totalBytes > quotaBytes) {
    return errorResponse(413, 'STORAGE_QUOTA_EXCEEDED', 'Cloud library storage quota exceeded.');
  }

  await Promise.all(
    Object.entries(inlineResult.entries).map(async ([key, value]) => {
      const info = resolved.meta.get(key);
      if (!info) return;
      const encoded = await encodeBlobForStorage(value, env.SYNC_ENCRYPTION_KEY, user.id);
      await env.LIBRARY_BUCKET.put(info.r2Key, encoded, {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
      });
    }),
  );

  const nowIso = new Date().toISOString();
  const normalizedManifest: IncomingManifest = { ...manifest, updatedAt: nowIso };
  const manifestJson = JSON.stringify(normalizedManifest);
  const newEtag = await computeEtag(`${user.id}:${nowIso}:${manifestJson}`);

  const obsoleteEntryKeys = [...existingByKey.keys()].filter((key) => !(key in manifest.entries));
  const committed = await persistCommitToD1(
    env,
    user.id,
    normalizedManifest,
    manifestJson,
    newEtag,
    nowIso,
    resolved.meta,
    resolved.totalBytes,
    existingManifest,
    expectedEtag,
    force,
    obsoleteEntryKeys,
  );

  if (!committed) {
    return errorResponse(409, 'SYNC_CONFLICT', 'Remote library changed concurrently.');
  }

  const staleR2Keys = collectObsoleteR2Keys(existingByKey, resolved.meta);
  if (staleR2Keys.length > 0) {
    await env.LIBRARY_BUCKET.delete(staleR2Keys);
  }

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

async function handleDeleteLibrary(env: WorkerEnv, user: PublicUser): Promise<Response> {
  const prefix = `users/${user.id}/`;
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

  await env.DB.batch([
    env.DB.prepare('DELETE FROM sync_entries WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM sync_manifests WHERE user_id = ?').bind(user.id),
  ]);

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
