// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleWorkerRequest } from '../index';
import { AUTH_RATE_WINDOW_MS } from '../auth';
import { runScheduledMaintenance } from '../maintenance';
import { PENDING_BLOB_TTL_MS } from '../sync';
import type { D1PreparedStatement, R2Bucket, WorkerEnv } from '../types';
import {
  apiRequest,
  createTestEnv,
  extractSessionCookie,
  SAMPLE_HASH_A,
  SAMPLE_HASH_B,
  SAMPLE_HASH_C,
} from './harness';

const SAMPLE_HASH_D = 'd'.repeat(64);

/**
 * Regression tests for the security / data-integrity audit findings on PR #1:
 * atomic commits, R2 quota reservation + abandoned-upload expiry, scraper same-origin
 * isolation, Google OAuth browser binding + no auto-linking, and maintenance.
 */
describe('Worker audit hardening', () => {
  let sqlite: DatabaseSync;
  let r2: R2Bucket & { store: Map<string, string> };
  let env: WorkerEnv;

  beforeEach(() => {
    ({ sqlite, r2, env } = createTestEnv());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sqlite.close();
  });

  async function register(email: string): Promise<string> {
    const res = await handleWorkerRequest(
      apiRequest('/api/auth/register', {
        method: 'POST',
        body: { email, password: 'StrongPassword123!' },
      }),
      env,
    );
    expect(res.status).toBe(201);
    return extractSessionCookie(res);
  }

  function commit(cookie: string, body: Record<string, unknown>) {
    return handleWorkerRequest(apiRequest('/api/sync/commit', { method: 'PUT', cookie, body }), env);
  }

  function stage(cookie: string, key: string, hash: string, rawBody: string) {
    return handleWorkerRequest(
      apiRequest(`/api/sync/entries/${encodeURIComponent(key)}?hash=${hash}`, {
        method: 'PUT',
        cookie,
        rawBody,
      }),
      env,
    );
  }

  async function readEntry(cookie: string, key: string): Promise<string> {
    const res = await handleWorkerRequest(
      apiRequest(`/api/sync/entries/${encodeURIComponent(key)}`, { cookie }),
      env,
    );
    return res.text();
  }

  async function readEtag(cookie: string): Promise<string> {
    const res = await handleWorkerRequest(apiRequest('/api/sync/manifest', { cookie }), env);
    return ((await res.json()) as { etag: string }).etag;
  }

  function manifestOf(entries: Record<string, string>) {
    return {
      schemaVersion: 6,
      entries: Object.fromEntries(
        Object.entries(entries).map(([key, hash]) => [
          key,
          { hash, lastEdited: '2026-12-02T00:00:00.000Z' },
        ]),
      ),
    };
  }

  function pendingRowCount(): number {
    return Number(
      (sqlite.prepare('SELECT COUNT(*) AS n FROM sync_pending_blobs').get() as { n: number }).n,
    );
  }

  describe('atomic commits', () => {
    it('rolls back the manifest together with entries when D1 fails mid-commit', async () => {
      const cookie = await register('atomic@example.com');
      const first = await commit(cookie, {
        manifest: manifestOf({ settings: SAMPLE_HASH_A }),
        entries: { settings: '{"theme":"old"}' },
        expectedEtag: '',
      });
      expect(first.status).toBe(200);
      const etagBefore = await readEtag(cookie);

      // Fail the 2nd statement of the commit batch (sync_entries upsert) after the manifest CAS.
      const realBatch = env.DB.batch.bind(env.DB);
      env.DB.batch = (statements: D1PreparedStatement[]) => {
        const failing = statements.map((stmt, index) =>
          index === 1
            ? { ...stmt, run: () => Promise.reject(new Error('D1_SIMULATED_FAILURE')) }
            : stmt,
        );
        return realBatch(failing);
      };

      const failed = await commit(cookie, {
        manifest: manifestOf({ settings: SAMPLE_HASH_B }),
        entries: { settings: '{"theme":"new"}' },
        expectedEtag: etagBefore,
      });
      expect(failed.status).toBe(500);
      expect(failed.headers.get('content-type')).toContain('application/json');
      env.DB.batch = realBatch;

      // Manifest version and entry content are both still the old, mutually consistent pair.
      expect(await readEtag(cookie)).toBe(etagBefore);
      expect(await readEntry(cookie, 'settings')).toBe('{"theme":"old"}');
      // The inline blob written for the failed commit was released, not orphaned in R2.
      expect([...r2.store.keys()].some((key) => key.endsWith(`${SAMPLE_HASH_B}.json`))).toBe(false);
      expect(pendingRowCount()).toBe(0);
    });

    it('returns 409 (not 500) when two devices race the very first commit', async () => {
      const cookie = await register('race@example.com');
      const realBatch = env.DB.batch.bind(env.DB);
      let injected = false;
      env.DB.batch = async (statements: D1PreparedStatement[]) => {
        if (!injected) {
          injected = true;
          // The other device's first commit lands between our precheck and our transaction.
          const otherDevice = await commit(cookie, {
            manifest: manifestOf({ settings: SAMPLE_HASH_C }),
            entries: { settings: '{"device":"other"}' },
            expectedEtag: '',
          });
          expect(otherDevice.status).toBe(200);
        }
        return realBatch(statements);
      };

      const mine = await commit(cookie, {
        manifest: manifestOf({ settings: SAMPLE_HASH_A }),
        entries: { settings: '{"device":"mine"}' },
        expectedEtag: '',
      });
      expect(mine.status).toBe(409);
      expect(await readEntry(cookie, 'settings')).toBe('{"device":"other"}');
      expect([...r2.store.keys()].some((key) => key.endsWith(`${SAMPLE_HASH_A}.json`))).toBe(false);
    });
  });

  describe('R2 quota reservation and abandoned uploads', () => {
    it('counts staged (uncommitted) uploads against the quota', async () => {
      const cookie = await register('quota@example.com');
      env.MAX_USER_STORAGE_BYTES = '150';

      expect((await stage(cookie, 'novel:a', SAMPLE_HASH_A, 'a'.repeat(100))).status).toBe(200);
      // Nothing is committed yet, but the staged 100 bytes already occupy R2.
      const second = await stage(cookie, 'novel:b', SAMPLE_HASH_B, 'b'.repeat(100));
      expect(second.status).toBe(413);
      expect(r2.store.size).toBe(1);

      const status = await handleWorkerRequest(apiRequest('/api/sync/status', { cookie }), env);
      expect(await status.json()).toMatchObject({ totalBytes: 0, pendingBytes: 100 });

      // Re-uploading the same content-addressed blob does not double count.
      expect((await stage(cookie, 'novel:a', SAMPLE_HASH_A, 'a'.repeat(100))).status).toBe(200);
    });

    it('expires abandoned staged blobs after the TTL and frees their reservation', async () => {
      const cookie = await register('ttl@example.com');
      env.MAX_USER_STORAGE_BYTES = '150';
      expect((await stage(cookie, 'novel:a', SAMPLE_HASH_A, 'a'.repeat(100))).status).toBe(200);

      const later = Date.now() + PENDING_BLOB_TTL_MS + 1000;
      vi.spyOn(Date, 'now').mockReturnValue(later);

      // The next upload sweeps the abandoned blob first, so it now fits.
      expect((await stage(cookie, 'novel:b', SAMPLE_HASH_B, 'b'.repeat(100))).status).toBe(200);
      expect([...r2.store.keys()].some((key) => key.endsWith(`${SAMPLE_HASH_A}.json`))).toBe(false);
      expect(r2.store.size).toBe(1);
    });

    it('refuses to commit a staged blob whose reservation already expired', async () => {
      const cookie = await register('expired-commit@example.com');
      expect((await stage(cookie, 'novel:a', SAMPLE_HASH_A, '{"a":1}')).status).toBe(200);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + PENDING_BLOB_TTL_MS + 1000);

      const res = await commit(cookie, {
        manifest: manifestOf({ 'novel:a': SAMPLE_HASH_A }),
        expectedEtag: '',
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('MISSING_ENTRY_BLOB');
    });

    it('scheduled maintenance deletes abandoned uploads of users who never return', async () => {
      const cookie = await register('gone@example.com');
      expect((await stage(cookie, 'novel:a', SAMPLE_HASH_A, '{"a":1}')).status).toBe(200);
      expect(r2.store.size).toBe(1);

      const result = await runScheduledMaintenance(env, Date.now() + PENDING_BLOB_TTL_MS + 1000);
      expect(result.blobsDeleted).toBe(1);
      expect(r2.store.size).toBe(0);
      expect(pendingRowCount()).toBe(0);
    });

    it('keeps committed blobs, retires superseded ones, and never sweeps a committed key', async () => {
      const cookie = await register('retire@example.com');
      expect((await stage(cookie, 'novel:a', SAMPLE_HASH_A, '{"v":1}')).status).toBe(200);
      const c1 = await commit(cookie, {
        manifest: manifestOf({ 'novel:a': SAMPLE_HASH_A }),
        expectedEtag: '',
      });
      expect(c1.status).toBe(200);
      expect(pendingRowCount()).toBe(0);

      const c2 = await commit(cookie, {
        manifest: manifestOf({ 'novel:a': SAMPLE_HASH_D }),
        entries: { 'novel:a': '{"v":2}' },
        expectedEtag: await readEtag(cookie),
      });
      expect(c2.status).toBe(200);
      expect([...r2.store.keys()]).toEqual([
        expect.stringContaining(`${SAMPLE_HASH_D}.json`) as unknown as string,
      ]);

      await runScheduledMaintenance(env, Date.now() + 10 * PENDING_BLOB_TTL_MS);
      expect(await readEntry(cookie, 'novel:a')).toBe('{"v":2}');
    });

    it('keeps superseded blobs tracked (and counted) when R2 deletion fails', async () => {
      const cookie = await register('r2down@example.com');
      await commit(cookie, {
        manifest: manifestOf({ 'novel:a': SAMPLE_HASH_A }),
        entries: { 'novel:a': '{"v":1}' },
        expectedEtag: '',
      });
      const realDelete = r2.delete.bind(r2);
      r2.delete = () => Promise.reject(new Error('R2 unavailable'));
      const res = await commit(cookie, {
        manifest: manifestOf({ 'novel:a': SAMPLE_HASH_B }),
        entries: { 'novel:a': '{"v":2}' },
        expectedEtag: await readEtag(cookie),
      });
      expect(res.status).toBe(200);
      expect(pendingRowCount()).toBe(1);

      r2.delete = realDelete;
      await runScheduledMaintenance(env);
      expect(pendingRowCount()).toBe(0);
      expect(r2.store.size).toBe(1);
    });

    it('delete-library removes every object and reservation', async () => {
      const cookie = await register('wipe@example.com');
      await commit(cookie, {
        manifest: manifestOf({ settings: SAMPLE_HASH_A }),
        entries: { settings: '{}' },
        expectedEtag: '',
      });
      await stage(cookie, 'novel:x', SAMPLE_HASH_B, '{"staged":true}');
      const res = await handleWorkerRequest(
        apiRequest('/api/sync/library', { method: 'DELETE', cookie }),
        env,
      );
      expect(res.status).toBe(200);
      expect(r2.store.size).toBe(0);
      expect(pendingRowCount()).toBe(0);
    });
  });

  describe('scraper proxy isolation', () => {
    const targets = [
      ['/api/kakuyomu/works/1', 'https://kakuyomu.jp/works/1'],
      ['/api/ncode/n1234ab/', 'https://ncode.syosetu.com/n1234ab/'],
      ['/api/novel18/n7686kd/1/', 'https://novel18.syosetu.com/n7686kd/1/'],
      ['/api/syosetu/novel/1/', 'https://syosetu.org/novel/1/'],
      ['/api/ixdzs8/read/45121/', 'https://ixdzs8.com/read/45121/'],
      ['/api/xs8/book/33358861104391807', 'https://www.xs8.cn/book/33358861104391807'],
    ] as const;

    it.each(targets)('wraps %s HTML in an inert JSON envelope', async (path, upstream) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('<html><script>steal(localStorage)</script>本文</html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      );
      const res = await handleWorkerRequest(apiRequest(path), env);
      expect(fetchSpy.mock.calls[0]![0]).toBe(upstream);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(res.headers.get('content-type')).not.toContain('html');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(res.headers.get('content-security-policy')).toContain('sandbox');
      expect(res.headers.get('content-disposition')).toContain('attachment');
      const body = (await res.json()) as { contents: string; url: string };
      expect(body.contents).toContain('本文');
      expect(body.url).toBe(upstream);
    });

    it('translates GET /api/ixdzs8/novel/clist?bid=<digits> into POST /novel/html and rejects invalid requests', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('<li><a href="/read/45121/p1.html">第一节</a></li>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      );

      const ok = await handleWorkerRequest(apiRequest('/api/ixdzs8/novel/clist?bid=45121'), env);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(fetchSpy.mock.calls[0]?.[0]).toBe('https://ixdzs8.com/novel/html');
      const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
      expect(init?.method).toBe('POST');
      expect(init?.body).toBe('bid=45121');
      const payload = (await ok.json()) as { contents: string; url: string };
      expect(payload.contents).toContain('/read/45121/p1.html');

      const badBid = await handleWorkerRequest(
        apiRequest('/api/ixdzs8/novel/clist?bid=45121;drop'),
        env,
      );
      expect(badBid.status).toBe(400);
      expect(((await badBid.json()) as { code: string }).code).toBe('INVALID_BOOK_ID');

      const badMethod = await handleWorkerRequest(
        apiRequest('/api/ixdzs8/novel/clist?bid=45121', { method: 'POST' }),
        env,
      );
      expect(badMethod.status).toBe(405);
    });

    it('sniffs <meta charset="gbk"> when upstream Content-Type omits charset', async () => {
      // "末世" in GBK is 0xC4 0xA9 0xCA 0xC0
      const prefix = new TextEncoder().encode('<html><head><meta charset="gbk"></head><body>');
      const gbkWord = new Uint8Array([0xc4, 0xa9, 0xca, 0xc0]);
      const suffix = new TextEncoder().encode('</body></html>');
      const bytes = new Uint8Array(prefix.length + gbkWord.length + suffix.length);
      bytes.set(prefix, 0);
      bytes.set(gbkWord, prefix.length);
      bytes.set(suffix, prefix.length + gbkWord.length);

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(bytes, { status: 200, headers: { 'content-type': 'text/html' } }),
      );

      const res = await handleWorkerRequest(apiRequest('/api/xs8/book/123'), env);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { contents: string };
      expect(body.contents).toContain('末世');
    });

    it('rejects oversized upstream pages and scheme-relative escapes', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('x', { status: 200, headers: { 'content-length': String(50 * 1024 * 1024) } }),
      );
      const big = await handleWorkerRequest(apiRequest('/api/ncode/n1/'), env);
      expect(big.status).toBe(502);
      expect(((await big.json()) as { code: string }).code).toBe('UPSTREAM_TOO_LARGE');

      const escape = await handleWorkerRequest(apiRequest('/api/kakuyomu//evil.example.com/x'), env);
      expect(escape.headers.get('content-type')).toContain('application/json');
      expect(escape.status).not.toBe(200);
    });
  });

  describe('Google OAuth hardening', () => {
    beforeEach(() => {
      env.GOOGLE_CLIENT_ID = 'google-client-id';
      env.GOOGLE_CLIENT_SECRET = 'google-client-secret';
    });

    async function startFlow(): Promise<{ state: string; binding: string }> {
      const res = await handleWorkerRequest(apiRequest('/api/auth/google'), env);
      const setCookie = res.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('Path=/api/auth/google');
      return {
        state: new URL(res.headers.get('location')!).searchParams.get('state')!,
        binding: /sf_oauth_binding=([^;]+)/.exec(setCookie)![1]!,
      };
    }

    function mockGoogle(email: string, sub = 'google-sub-1') {
      return vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 't' }), { status: 200 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ sub, email, email_verified: true }), { status: 200 }),
        );
    }

    function callback(state: string, cookie?: string) {
      return handleWorkerRequest(
        apiRequest(`/api/auth/google/callback?code=c&state=${encodeURIComponent(state)}`, {
          ...(cookie ? { cookie } : {}),
        }),
        env,
      );
    }

    it('rejects a callback that was not started in this browser (login CSRF)', async () => {
      const { state } = await startFlow();
      const fetchSpy = mockGoogle('victim@example.com');

      const noCookie = await callback(state);
      expect(noCookie.headers.get('location')).toContain('authError=oauth_expired');
      expect(extractSessionCookie(noCookie)).toBe('');

      const second = await startFlow();
      const wrongCookie = await callback(second.state, 'sf_oauth_binding=attacker-value');
      expect(wrongCookie.headers.get('location')).toContain('authError=oauth_expired');
      expect(extractSessionCookie(wrongCookie)).toBe('');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('never auto-links Google to an existing password account with the same email', async () => {
      await register('owner@example.com');
      const { state, binding } = await startFlow();
      mockGoogle('Owner@Example.com', 'attacker-google-sub');

      const res = await callback(state, `sf_oauth_binding=${binding}`);
      expect(res.headers.get('location')).toContain('authError=oauth_account_exists');
      expect(extractSessionCookie(res)).toBe('');
      const row = sqlite
        .prepare('SELECT google_sub FROM users WHERE email_normalized = ?')
        .get('owner@example.com') as { google_sub: string | null };
      expect(row.google_sub).toBeNull();
    });

    it('signs in returning Google users by subject and clears the binding cookie', async () => {
      const first = await startFlow();
      mockGoogle('new@example.com', 'sub-new');
      const created = await callback(first.state, `sf_oauth_binding=${first.binding}`);
      expect(extractSessionCookie(created)).toContain('sf_session=');
      expect(created.headers.get('set-cookie')).toContain('sf_oauth_binding=;');

      vi.restoreAllMocks();
      const again = await startFlow();
      mockGoogle('new@example.com', 'sub-new');
      const returning = await callback(again.state, `sf_oauth_binding=${again.binding}`);
      expect(extractSessionCookie(returning)).toContain('sf_session=');
      const users = sqlite.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number };
      expect(Number(users.n)).toBe(1);
    });
  });

  describe('auth & maintenance', () => {
    it('rejects over-long login passwords and duplicate concurrent registrations cleanly', async () => {
      await register('long@example.com');
      const res = await handleWorkerRequest(
        apiRequest('/api/auth/login', {
          method: 'POST',
          body: { email: 'long@example.com', password: 'x'.repeat(5000) },
        }),
        env,
      );
      expect(res.status).toBe(401);

      const [a, b] = await Promise.all([
        handleWorkerRequest(
          apiRequest('/api/auth/register', {
            method: 'POST',
            body: { email: 'dup@example.com', password: 'StrongPassword123!' },
          }),
          env,
        ),
        handleWorkerRequest(
          apiRequest('/api/auth/register', {
            method: 'POST',
            body: { email: 'dup@example.com', password: 'StrongPassword123!' },
          }),
          env,
        ),
      ]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
    });

    it('rate-limits a concurrent login burst exactly at the limit and resets after the window', async () => {
      const attempt = () =>
        handleWorkerRequest(
          apiRequest('/api/auth/login', {
            method: 'POST',
            headers: { 'cf-connecting-ip': '203.0.113.7' },
            body: { email: 'nobody@example.com', password: 'WrongPassword123!' },
          }),
          env,
        );
      const statuses = (await Promise.all(Array.from({ length: 25 }, attempt))).map(
        (res) => res.status,
      );
      expect(statuses.filter((status) => status === 429)).toHaveLength(10);
      expect(statuses.filter((status) => status === 401)).toHaveLength(15);

      sqlite.prepare('UPDATE auth_rate_limits SET window_start = window_start - ?').run(
        AUTH_RATE_WINDOW_MS,
      );
      expect((await attempt()).status).toBe(401);
    });

    it('purges expired sessions, OAuth states and stale rate-limit buckets', async () => {
      const cookie = await register('cleanup@example.com');
      await runScheduledMaintenance(env, Date.now() + 31 * 24 * 60 * 60 * 1000);
      const count = (table: string) =>
        Number((sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
      expect(count('sessions')).toBe(0);
      expect(count('auth_rate_limits')).toBe(0);
      const me = await handleWorkerRequest(apiRequest('/api/auth/me', { cookie }), env);
      expect(((await me.json()) as { authenticated: boolean }).authenticated).toBe(false);
    });

    it('turns unexpected API exceptions into JSON 500s', async () => {
      const cookie = await register('boom@example.com');
      r2.get = () => Promise.reject(new Error('boom'));
      await commit(cookie, {
        manifest: manifestOf({ settings: SAMPLE_HASH_A }),
        entries: { settings: '{}' },
        expectedEtag: '',
      });
      const res = await handleWorkerRequest(
        apiRequest('/api/sync/batch-get', { method: 'POST', cookie, body: { keys: ['settings'] } }),
        env,
      );
      expect(res.status).toBe(500);
      expect(((await res.json()) as { code: string }).code).toBe('INTERNAL_ERROR');
    });
  });
});
