// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleWorkerRequest } from '../index';
import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
  R2Bucket,
  R2ListResult,
  R2ObjectBody,
  R2ObjectHead,
  WorkerEnv,
} from '../types';

const MIGRATION_SQL = readFileSync(
  resolve(__dirname, '../../migrations/0001_initial.sql'),
  'utf8',
);

const ORIGIN = 'https://app.saltedfishstories.com';
const SAMPLE_HASH_A = 'a'.repeat(64);
const SAMPLE_HASH_B = 'b'.repeat(64);
const SAMPLE_HASH_C = 'c'.repeat(64);

function createSqliteD1(sqlite: DatabaseSync): D1Database {
  const makeStatement = (query: string, bound: unknown[] = []): D1PreparedStatement => ({
    bind(...values: unknown[]) {
      return makeStatement(query, values);
    },
    first<T = Record<string, unknown>>(columnName?: string): Promise<T | null> {
      const row = sqlite.prepare(query).get(...(bound as SQLInputValue[])) as
        | Record<string, unknown>
        | undefined;
      if (!row) return Promise.resolve(null);
      if (columnName) return Promise.resolve((row[columnName] as T) ?? null);
      return Promise.resolve({ ...row } as T);
    },
    all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const rows = sqlite.prepare(query).all(...(bound as SQLInputValue[])) as Record<
        string,
        unknown
      >[];
      return Promise.resolve({ results: rows.map((r) => ({ ...r }) as T), success: true });
    },
    run(): Promise<D1Result> {
      const info = sqlite.prepare(query).run(...(bound as SQLInputValue[]));
      return Promise.resolve({
        results: [],
        success: true,
        meta: { changes: Number(info.changes) },
      });
    },
  });

  return {
    prepare: (query: string) => makeStatement(query),
    async batch<T = Record<string, unknown>>(
      statements: D1PreparedStatement[],
    ): Promise<D1Result<T>[]> {
      const results: D1Result<T>[] = [];
      sqlite.exec('BEGIN');
      try {
        for (const stmt of statements) {
          results.push((await stmt.run()) as D1Result<T>);
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function createMemoryR2(): R2Bucket & { store: Map<string, string> } {
  const store = new Map<string, string>();
  const encoder = new TextEncoder();

  return {
    store,
    get(key: string): Promise<R2ObjectBody | null> {
      const value = store.get(key);
      if (value === undefined) return Promise.resolve(null);
      return Promise.resolve({
        key,
        size: encoder.encode(value).byteLength,
        text: () => Promise.resolve(value),
      });
    },
    head(key: string): Promise<R2ObjectHead | null> {
      const value = store.get(key);
      if (value === undefined) return Promise.resolve(null);
      return Promise.resolve({ key, size: encoder.encode(value).byteLength });
    },
    put(key: string, value: string | ArrayBuffer | ArrayBufferView): Promise<R2ObjectHead> {
      const text =
        typeof value === 'string'
          ? value
          : new TextDecoder().decode(
              value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer),
            );
      store.set(key, text);
      return Promise.resolve({ key, size: encoder.encode(text).byteLength });
    },
    delete(keys: string | string[]): Promise<void> {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) store.delete(k);
      return Promise.resolve();
    },
    list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<R2ListResult> {
      const prefix = options?.prefix ?? '';
      const limit = options?.limit ?? 1000;
      const matched = [...store.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const start = options?.cursor ? Number(options.cursor) : 0;
      const slice = matched.slice(start, start + limit);
      const next = start + slice.length;
      const truncated = next < matched.length;
      return Promise.resolve({
        objects: slice.map(([key, value]) => ({ key, size: encoder.encode(value).byteLength })),
        truncated,
        ...(truncated ? { cursor: String(next) } : {}),
      });
    },
  };
}

function extractSessionCookie(response: Response): string {
  const setCookie = response.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/sf_session=([^;]+)/);
  return match?.[1] ? `sf_session=${match[1]}` : '';
}

function apiRequest(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    rawBody?: string;
    cookie?: string;
    origin?: string | null;
    headers?: Record<string, string>;
  } = {},
): Request {
  const method = options.method ?? 'GET';
  const headers = new Headers(options.headers);
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.origin !== null && method !== 'GET') {
    headers.set('origin', options.origin ?? ORIGIN);
  }
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(options.body);
  }
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
}

describe('Cloudflare Worker Auth & Private Cloud Library Sync', () => {
  let sqlite: DatabaseSync;
  let r2: R2Bucket & { store: Map<string, string> };
  let env: WorkerEnv;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    sqlite.exec('PRAGMA foreign_keys = ON;');
    sqlite.exec(MIGRATION_SQL);
    r2 = createMemoryR2();
    env = {
      DB: createSqliteD1(sqlite),
      LIBRARY_BUCKET: r2,
      ASSETS: {
        fetch: () => Promise.resolve(new Response('<html>SPA</html>', { status: 200 })),
      },
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sqlite.close();
  });

  async function registerUser(email: string, password = 'StrongPassword123!', displayName?: string) {
    const res = await handleWorkerRequest(
      apiRequest('/api/auth/register', {
        method: 'POST',
        body: { email, password, ...(displayName ? { displayName } : {}) },
      }),
      env,
    );
    const json = (await res.json()) as {
      user?: { id: string; email: string; displayName: string; plan: string };
      code?: string;
    };
    return { res, json, cookie: extractSessionCookie(res) };
  }

  it('serves health check and falls back non-API requests to SPA assets', async () => {
    const health = await handleWorkerRequest(apiRequest('/api/health'), env);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: 'saltedfish-translator' });

    const spa = await handleWorkerRequest(apiRequest('/books/123'), env);
    expect(spa.status).toBe(200);
    expect(await spa.text()).toBe('<html>SPA</html>');

    const unknownApi = await handleWorkerRequest(apiRequest('/api/unknown'), env);
    expect(unknownApi.status).toBe(404);
  });

  it('registers, authenticates via HttpOnly cookie, logs out, and logs back in', async () => {
    const meAnon = await handleWorkerRequest(apiRequest('/api/auth/me'), env);
    expect(await meAnon.json()).toEqual({
      authenticated: false,
      user: null,
      providers: { google: false },
    });

    const { res, json, cookie } = await registerUser('Alice@Example.com', 'Password123!', 'Alice');
    expect(res.status).toBe(201);
    expect(cookie).toContain('sf_session=');
    expect(res.headers.get('set-cookie')).toContain('HttpOnly');
    expect(res.headers.get('set-cookie')).toContain('Secure');
    expect(res.headers.get('set-cookie')).toContain('SameSite=Lax');
    expect(json.user?.displayName).toBe('Alice');

    // Duplicate email (case-insensitive) is rejected with 409
    const dup = await registerUser('alice@example.com', 'AnotherPass123!');
    expect(dup.res.status).toBe(409);

    // Authenticated /me returns user
    const meAuthed = await handleWorkerRequest(apiRequest('/api/auth/me', { cookie }), env);
    const meBody = (await meAuthed.json()) as { authenticated: boolean; user: { id: string } };
    expect(meBody.authenticated).toBe(true);
    expect(meBody.user.id).toBe(json.user?.id);

    // Logout clears session in D1
    const logoutRes = await handleWorkerRequest(
      apiRequest('/api/auth/logout', { method: 'POST', cookie }),
      env,
    );
    expect(logoutRes.status).toBe(200);
    const meAfterLogout = await handleWorkerRequest(apiRequest('/api/auth/me', { cookie }), env);
    expect((await meAfterLogout.json()).authenticated).toBe(false);

    // Bad password fails with 401
    const badLogin = await handleWorkerRequest(
      apiRequest('/api/auth/login', {
        method: 'POST',
        body: { email: 'alice@example.com', password: 'WrongPassword!' },
      }),
      env,
    );
    expect(badLogin.status).toBe(401);

    // Correct password succeeds
    const goodLogin = await handleWorkerRequest(
      apiRequest('/api/auth/login', {
        method: 'POST',
        body: { email: 'ALICE@example.com', password: 'Password123!' },
      }),
      env,
    );
    expect(goodLogin.status).toBe(200);
    expect(extractSessionCookie(goodLogin)).toContain('sf_session=');
  });

  it('rejects weak passwords, invalid emails, cross-origin CSRF writes, and enforces rate limits', async () => {
    const badEmail = await registerUser('not-an-email', 'Password123!');
    expect(badEmail.res.status).toBe(400);

    const shortPwd = await registerUser('short@example.com', '1234567');
    expect(shortPwd.res.status).toBe(400);

    // Cross-origin POST is rejected with 403
    const csrfRes = await handleWorkerRequest(
      apiRequest('/api/auth/login', {
        method: 'POST',
        origin: 'https://evil.example.com',
        body: { email: 'a@b.com', password: 'Password123!' },
      }),
      env,
    );
    expect(csrfRes.status).toBe(403);

    // Rate limiting kicks in after 15 failed login attempts from the same IP
    for (let i = 0; i < 15; i++) {
      const attempt = await handleWorkerRequest(
        apiRequest('/api/auth/login', {
          method: 'POST',
          headers: { 'cf-connecting-ip': '203.0.113.7' },
          body: { email: `u${i}@example.com`, password: 'WrongPassword123!' },
        }),
        env,
      );
      expect(attempt.status).toBe(401);
    }
    const throttled = await handleWorkerRequest(
      apiRequest('/api/auth/login', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.7' },
        body: { email: 'u99@example.com', password: 'WrongPassword123!' },
      }),
      env,
    );
    expect(throttled.status).toBe(429);
  });

  it('supports optional Google OAuth PKCE flow when credentials are configured', async () => {
    env.GOOGLE_CLIENT_ID = 'google-client-id';
    env.GOOGLE_CLIENT_SECRET = 'google-client-secret';

    const startRes = await handleWorkerRequest(apiRequest('/api/auth/google'), env);
    expect(startRes.status).toBe(302);
    const location = new URL(startRes.headers.get('location')!);
    expect(location.hostname).toBe('accounts.google.com');
    const state = location.searchParams.get('state')!;
    expect(state.length).toBeGreaterThan(10);

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'mock-access-token' }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sub: 'google-sub-42',
            email: 'oauth@example.com',
            email_verified: true,
            name: 'OAuth Reader',
          }),
          { status: 200 },
        ),
      );

    const cbRes = await handleWorkerRequest(
      apiRequest(`/api/auth/google/callback?code=auth-code&state=${encodeURIComponent(state)}`),
      env,
    );
    expect(cbRes.status).toBe(302);
    const cookie = extractSessionCookie(cbRes);
    expect(cookie).toContain('sf_session=');

    const meRes = await handleWorkerRequest(apiRequest('/api/auth/me', { cookie }), env);
    const me = (await meRes.json()) as {
      authenticated: boolean;
      user: { email: string; displayName: string };
      providers: { google: boolean };
    };
    expect(me.authenticated).toBe(true);
    expect(me.user.email).toBe('oauth@example.com');
    expect(me.providers.google).toBe(true);
  });

  it('enforces auth, strict cross-user isolation, ETag 304, CAS 409 conflicts, staging, encryption, and deletion', async () => {
    // Unauthenticated sync request rejected with 401
    const unauth = await handleWorkerRequest(apiRequest('/api/sync/manifest'), env);
    expect(unauth.status).toBe(401);

    // Enable optional AES-256-GCM at-rest encryption
    env.SYNC_ENCRYPTION_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');

    const alice = await registerUser('alice@example.com');
    const bob = await registerUser('bob@example.com');

    // Fresh account returns exists: false
    const emptyManifestRes = await handleWorkerRequest(
      apiRequest('/api/sync/manifest', { cookie: alice.cookie }),
      env,
    );
    expect(emptyManifestRes.status).toBe(200);
    expect(await emptyManifestRes.json()).toEqual({
      exists: false,
      manifest: null,
      etag: '',
      updatedAt: '',
    });

    // Alice commits a novel + settings inline
    const manifestV1 = {
      schemaVersion: 6,
      entries: {
        settings: { hash: SAMPLE_HASH_A, lastEdited: '2026-12-02T00:00:00.000Z' },
        'novel:book-1': { hash: SAMPLE_HASH_B, lastEdited: '2026-12-02T00:00:00.000Z' },
      },
    };
    const commit1 = await handleWorkerRequest(
      apiRequest('/api/sync/commit', {
        method: 'PUT',
        cookie: alice.cookie,
        body: {
          manifest: manifestV1,
          entries: {
            settings: '{"uiLocale":"en-US"}',
            'novel:book-1': '{"id":"book-1","title":"Alice Secret Novel"}',
          },
          expectedEtag: '',
        },
      }),
      env,
    );
    expect(commit1.status).toBe(200);
    const commit1Json = (await commit1.json()) as { ok: boolean; etag: string; entryCount: number };
    expect(commit1Json.ok).toBe(true);
    expect(commit1Json.entryCount).toBe(2);

    // Verify blobs in R2 are encrypted at rest (plaintext never appears in raw R2 store)
    const rawR2Values = [...r2.store.values()];
    expect(rawR2Values.length).toBe(2);
    expect(rawR2Values.every((v) => v.startsWith('enc:v1:'))).toBe(true);
    expect(rawR2Values.some((v) => v.includes('Alice Secret Novel'))).toBe(false);

    // Conditional GET returns 304 when ETag matches
    const notMod = await handleWorkerRequest(
      apiRequest('/api/sync/manifest', {
        cookie: alice.cookie,
        headers: { 'if-none-match': commit1Json.etag },
      }),
      env,
    );
    expect(notMod.status).toBe(304);

    // Alice can read back decrypted entries via batch-get and single GET
    const batchRes = await handleWorkerRequest(
      apiRequest('/api/sync/batch-get', {
        method: 'POST',
        cookie: alice.cookie,
        body: { keys: ['settings', 'novel:book-1'] },
      }),
      env,
    );
    expect(batchRes.status).toBe(200);
    expect(await batchRes.json()).toEqual({
      entries: {
        settings: '{"uiLocale":"en-US"}',
        'novel:book-1': '{"id":"book-1","title":"Alice Secret Novel"}',
      },
    });

    const singleRes = await handleWorkerRequest(
      apiRequest(`/api/sync/entries/${encodeURIComponent('novel:book-1')}`, {
        cookie: alice.cookie,
      }),
      env,
    );
    expect(singleRes.status).toBe(200);
    expect(await singleRes.text()).toBe('{"id":"book-1","title":"Alice Secret Novel"}');

    // STRICT USER ISOLATION: Bob cannot see Alice's manifest, entries, or batch-get
    const bobManifest = await handleWorkerRequest(
      apiRequest('/api/sync/manifest', { cookie: bob.cookie }),
      env,
    );
    expect((await bobManifest.json()).exists).toBe(false);

    const bobSingle = await handleWorkerRequest(
      apiRequest(`/api/sync/entries/${encodeURIComponent('novel:book-1')}`, {
        cookie: bob.cookie,
      }),
      env,
    );
    expect(bobSingle.status).toBe(404);

    const bobBatch = await handleWorkerRequest(
      apiRequest('/api/sync/batch-get', {
        method: 'POST',
        cookie: bob.cookie,
        body: { keys: ['novel:book-1'] },
      }),
      env,
    );
    expect(await bobBatch.json()).toEqual({ entries: { 'novel:book-1': null } });

    // Path traversal / invalid entry key is rejected with 400
    const traversal = await handleWorkerRequest(
      apiRequest(`/api/sync/entries/${encodeURIComponent('../other-user/secret')}`, {
        cookie: bob.cookie,
      }),
      env,
    );
    expect(traversal.status).toBe(400);

    // Optimistic concurrency: stale ETag returns 409 Conflict
    const conflict = await handleWorkerRequest(
      apiRequest('/api/sync/commit', {
        method: 'PUT',
        cookie: alice.cookie,
        body: {
          manifest: manifestV1,
          entries: {},
          expectedEtag: '"stale-etag"',
        },
      }),
      env,
    );
    expect(conflict.status).toBe(409);

    // Staged PUT + commit updates book-1 and deletes old R2 blob
    const stageRes = await handleWorkerRequest(
      apiRequest(
        `/api/sync/entries/${encodeURIComponent('novel:book-1')}?hash=${SAMPLE_HASH_C}`,
        {
          method: 'PUT',
          cookie: alice.cookie,
          rawBody: '{"id":"book-1","title":"Alice Updated Novel"}',
        },
      ),
      env,
    );
    expect(stageRes.status).toBe(200);

    const commit2 = await handleWorkerRequest(
      apiRequest('/api/sync/commit', {
        method: 'PUT',
        cookie: alice.cookie,
        body: {
          manifest: {
            schemaVersion: 6,
            entries: {
              'novel:book-1': { hash: SAMPLE_HASH_C, lastEdited: '2026-12-02T01:00:00.000Z' },
            },
          },
          expectedEtag: commit1Json.etag,
        },
      }),
      env,
    );
    expect(commit2.status).toBe(200);
    // Obsolete settings + old book-1 R2 blobs were pruned
    expect(r2.store.size).toBe(1);

    // Status reflects current usage
    const statusRes = await handleWorkerRequest(
      apiRequest('/api/sync/status', { cookie: alice.cookie }),
      env,
    );
    const statusJson = (await statusRes.json()) as {
      hasData: boolean;
      entryCount: number;
      totalBytes: number;
    };
    expect(statusJson.hasData).toBe(true);
    expect(statusJson.entryCount).toBe(1);
    expect(statusJson.totalBytes).toBeGreaterThan(0);

    // Quota enforcement returns 413
    env.MAX_USER_STORAGE_BYTES = '20';
    const overQuota = await handleWorkerRequest(
      apiRequest(`/api/sync/entries/${encodeURIComponent('novel:big')}?hash=${SAMPLE_HASH_A}`, {
        method: 'PUT',
        cookie: alice.cookie,
        rawBody: 'x'.repeat(50),
      }),
      env,
    );
    expect(overQuota.status).toBe(413);

    // Delete cloud library removes all D1 + R2 data for Alice
    const delRes = await handleWorkerRequest(
      apiRequest('/api/sync/library', { method: 'DELETE', cookie: alice.cookie }),
      env,
    );
    expect(delRes.status).toBe(200);
    expect(r2.store.size).toBe(0);
    const afterDelete = await handleWorkerRequest(
      apiRequest('/api/sync/manifest', { cookie: alice.cookie }),
      env,
    );
    expect((await afterDelete.json()).exists).toBe(false);
  });

  it('proxies allowlisted Japanese novel sites without leaking user cookies and blocks unsafe redirects', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response('<html><body>Novel18 Chapter</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'upstream=1' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/steal' },
        }),
      );

    const novel18Res = await handleWorkerRequest(
      apiRequest('/api/novel18/n7686kd/1/?p=1', { cookie: 'sf_session=top-secret' }),
      env,
    );
    expect(novel18Res.status).toBe(200);
    expect(await novel18Res.text()).toContain('Novel18 Chapter');
    expect(novel18Res.headers.get('set-cookie')).toBeNull();

    const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
    expect(calledUrl).toBe('https://novel18.syosetu.com/n7686kd/1/?p=1');
    const calledHeaders = new Headers((calledInit as RequestInit).headers);
    expect(calledHeaders.get('cookie')).toBe('over18=yes');
    expect(calledHeaders.get('cookie')).not.toContain('top-secret');

    // Redirect to non-allowlisted domain is rejected with 502
    const badRedirect = await handleWorkerRequest(apiRequest('/api/kakuyomu/works/123'), env);
    expect(badRedirect.status).toBe(502);

    // Non-GET is rejected with 405
    const postBlocked = await handleWorkerRequest(
      apiRequest('/api/ncode/n1234ab/', { method: 'POST' }),
      env,
    );
    expect(postBlocked.status).toBe(405);
  });
});
