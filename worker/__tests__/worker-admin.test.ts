// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleWorkerRequest } from '../index';
import { runScheduledMaintenance } from '../maintenance';
import { FREE_INACTIVITY_TTL_DAYS, FREE_INACTIVITY_TTL_MS, PLAN_QUOTA_BYTES } from '../sync';
import type { R2Bucket, WorkerEnv } from '../types';
import {
  apiRequest,
  createTestEnv,
  extractSessionCookie,
  SAMPLE_HASH_A,
  SAMPLE_HASH_B,
  SAMPLE_HASH_C,
} from './harness';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('Wave 1 Storage Quotas, Inactivity Expiry, and Owner Admin Portal', () => {
  let sqlite: DatabaseSync;
  let r2: R2Bucket & { store: Map<string, string> };
  let env: WorkerEnv;

  beforeEach(() => {
    ({ sqlite, r2, env } = createTestEnv());
    env.ADMIN_EMAILS = 'owner@saltedfishstories.com, co-owner@saltedfishstories.com';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sqlite.close();
  });

  async function registerUser(
    email: string,
    displayName?: string,
  ): Promise<{ cookie: string; userId: string }> {
    const res = await handleWorkerRequest(
      apiRequest('/api/auth/register', {
        method: 'POST',
        body: { email, password: 'StrongPassword123!', ...(displayName ? { displayName } : {}) },
      }),
      env,
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { user: { id: string } };
    return { cookie: extractSessionCookie(res), userId: body.user.id };
  }

  async function signInGoogleUser(
    email: string,
    sub: string,
    displayName?: string,
  ): Promise<{ cookie: string; userId: string }> {
    env.GOOGLE_CLIENT_ID = 'google-client-id';
    env.GOOGLE_CLIENT_SECRET = 'google-client-secret';
    const startRes = await handleWorkerRequest(apiRequest('/api/auth/google'), env);
    expect(startRes.status).toBe(302);
    const state = new URL(startRes.headers.get('location')!).searchParams.get('state')!;
    const binding = /sf_oauth_binding=([^;]+)/.exec(startRes.headers.get('set-cookie') ?? '')![1]!;

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'mock-access-token' }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sub,
            email,
            email_verified: true,
            ...(displayName ? { name: displayName } : {}),
          }),
          { status: 200 },
        ),
      );

    const cbRes = await handleWorkerRequest(
      apiRequest(`/api/auth/google/callback?code=auth-code&state=${encodeURIComponent(state)}`, {
        cookie: `sf_oauth_binding=${binding}`,
      }),
      env,
    );
    fetchSpy.mockRestore();
    expect(cbRes.status).toBe(302);
    const cookie = extractSessionCookie(cbRes);
    expect(cookie).toContain('sf_session=');
    const meRes = await handleWorkerRequest(apiRequest('/api/auth/me', { cookie }), env);
    const me = (await meRes.json()) as { user: { id: string } };
    return { cookie, userId: me.user.id };
  }

  function commit(cookie: string, body: Record<string, unknown>) {
    return handleWorkerRequest(
      apiRequest('/api/sync/commit', { method: 'PUT', cookie, body }),
      env,
    );
  }

  function manifestOf(entries: Record<string, string>) {
    return {
      schemaVersion: 5,
      entries: Object.fromEntries(
        Object.entries(entries).map(([k, hash]) => [
          k,
          { hash, lastEdited: '2026-04-01T00:00:00Z' },
        ]),
      ),
    };
  }

  describe('Storage tiers & over-quota shrink safety', () => {
    it('enforces 50 MiB free default, paid plan quotas, and per-user quota overrides', async () => {
      const { cookie, userId } = await registerUser('reader@example.com');

      const statusRes = await handleWorkerRequest(apiRequest('/api/sync/status', { cookie }), env);
      expect(statusRes.status).toBe(200);
      const status = (await statusRes.json()) as {
        quotaBytes: number;
        plan: string;
        inactivityExpiryDays: number | null;
        lastSyncedAt: number | null;
      };
      expect(status.plan).toBe('free');
      expect(status.quotaBytes).toBe(PLAN_QUOTA_BYTES.free);
      expect(status.inactivityExpiryDays).toBe(FREE_INACTIVITY_TTL_DAYS);
      expect(status.lastSyncedAt).toBeNull();

      // Upgrade to reader plan -> 250 MiB and no inactivity expiry
      sqlite.prepare("UPDATE users SET plan = 'reader' WHERE id = ?").run(userId);
      const readerStatus = (await (
        await handleWorkerRequest(apiRequest('/api/sync/status', { cookie }), env)
      ).json()) as { quotaBytes: number; plan: string; inactivityExpiryDays: number | null };
      expect(readerStatus.plan).toBe('reader');
      expect(readerStatus.quotaBytes).toBe(PLAN_QUOTA_BYTES.reader);
      expect(readerStatus.inactivityExpiryDays).toBeNull();

      // Upgrade to pro plan -> 1 GiB
      sqlite.prepare("UPDATE users SET plan = 'pro' WHERE id = ?").run(userId);
      const proStatus = (await (
        await handleWorkerRequest(apiRequest('/api/sync/status', { cookie }), env)
      ).json()) as { quotaBytes: number; plan: string };
      expect(proStatus.quotaBytes).toBe(PLAN_QUOTA_BYTES.pro);

      // Explicit per-user quota_bytes overrides plan default
      sqlite.prepare('UPDATE users SET quota_bytes = ? WHERE id = ?').run(123456, userId);
      const overrideStatus = (await (
        await handleWorkerRequest(apiRequest('/api/sync/status', { cookie }), env)
      ).json()) as { quotaBytes: number };
      expect(overrideStatus.quotaBytes).toBe(123456);
    });

    it('honors FREE_STORAGE_QUOTA_BYTES env override for free accounts', async () => {
      env.FREE_STORAGE_QUOTA_BYTES = String(25 * 1024 * 1024);
      const { cookie } = await registerUser('free-env@example.com');
      const status = (await (
        await handleWorkerRequest(apiRequest('/api/sync/status', { cookie }), env)
      ).json()) as { quotaBytes: number };
      expect(status.quotaBytes).toBe(25 * 1024 * 1024);
    });

    it('allows over-quota users to download, shrink their library, or delete it, while blocking growth', async () => {
      const { cookie, userId } = await registerUser('shrink@example.com');

      // Seed two entries while within quota (~2200+ bytes total)
      const largeNovel = JSON.stringify({ title: 'Large Novel', body: 'x'.repeat(2000) });
      const smallSettings = JSON.stringify({ theme: 'dark' });
      const firstCommit = await commit(cookie, {
        manifest: manifestOf({ 'novel:big': SAMPLE_HASH_A, settings: SAMPLE_HASH_B }),
        entries: { 'novel:big': largeNovel, settings: smallSettings },
      });
      expect(firstCommit.status).toBe(200);
      const firstEtag = ((await firstCommit.json()) as { etag: string }).etag;

      // Drop the user's quota below their current committed size (e.g. 500 bytes)
      sqlite.prepare('UPDATE users SET quota_bytes = 500 WHERE id = ?').run(userId);

      // 1) Downloading existing entries still works while over quota
      const readRes = await handleWorkerRequest(
        apiRequest('/api/sync/entries/settings', { cookie }),
        env,
      );
      expect(readRes.status).toBe(200);

      // 2) Trying to add another entry (growing while over quota) fails with 413
      const growRes = await commit(cookie, {
        expectedEtag: firstEtag,
        manifest: manifestOf({
          'novel:big': SAMPLE_HASH_A,
          settings: SAMPLE_HASH_B,
          'novel:extra': SAMPLE_HASH_C,
        }),
        entries: { 'novel:extra': JSON.stringify({ extra: 'z'.repeat(400) }) },
      });
      expect(growRes.status).toBe(413);

      // 3) Deleting the large novel (and updating settings inline) shrinks total bytes -> allowed!
      const shrinkRes = await commit(cookie, {
        expectedEtag: firstEtag,
        manifest: manifestOf({ settings: SAMPLE_HASH_C }),
        entries: { settings: JSON.stringify({ theme: 'light' }) },
      });
      expect(shrinkRes.status).toBe(200);
      const shrinkData = (await shrinkRes.json()) as { entryCount: number; totalBytes: number };
      expect(shrinkData.entryCount).toBe(1);
      expect(shrinkData.totalBytes).toBeLessThan(500);

      // 4) Full library delete also works even if quota is 0
      sqlite.prepare('UPDATE users SET quota_bytes = 0 WHERE id = ?').run(userId);
      const delRes = await handleWorkerRequest(
        apiRequest('/api/sync/library', { method: 'DELETE', cookie }),
        env,
      );
      expect(delRes.status).toBe(200);
    });
  });

  describe('90-day inactivity purge for free accounts', () => {
    it('purges 91-day-inactive free cloud libraries while keeping accounts and sparing active or paid users', async () => {
      const staleFree = await registerUser('stale-free@example.com');
      const activeFree = await registerUser('active-free@example.com');
      const stalePaid = await registerUser('stale-paid@example.com');

      for (const account of [staleFree, activeFree, stalePaid]) {
        const res = await commit(account.cookie, {
          manifest: manifestOf({ settings: SAMPLE_HASH_A }),
          entries: { settings: JSON.stringify({ user: account.userId }) },
        });
        expect(res.status).toBe(200);
      }

      const now = Date.now();
      const staleTs = now - FREE_INACTIVITY_TTL_MS - DAY_MS; // 91 days ago
      const olderTs = now - 120 * DAY_MS; // 120 days ago

      // Make staleFree inactive for 91 days (both sync and activity)
      sqlite
        .prepare('UPDATE users SET last_active_at = ? WHERE id = ?')
        .run(staleTs, staleFree.userId);
      sqlite
        .prepare('UPDATE sync_manifests SET last_synced_at = ? WHERE user_id = ?')
        .run(staleTs, staleFree.userId);

      // Make activeFree old sync, but recently active (must NOT be purged!)
      sqlite
        .prepare('UPDATE sync_manifests SET last_synced_at = ? WHERE user_id = ?')
        .run(staleTs, activeFree.userId);
      sqlite
        .prepare('UPDATE users SET last_active_at = ? WHERE id = ?')
        .run(now - 5 * DAY_MS, activeFree.userId);

      // Make stalePaid a paid reader inactive for 120 days (must NOT be purged!)
      sqlite
        .prepare("UPDATE users SET plan = 'reader', last_active_at = ? WHERE id = ?")
        .run(olderTs, stalePaid.userId);
      sqlite
        .prepare('UPDATE sync_manifests SET last_synced_at = ? WHERE user_id = ?')
        .run(olderTs, stalePaid.userId);

      const maintenance = await runScheduledMaintenance(env, now);
      expect(maintenance.inactiveLibrariesPurged).toBe(1);

      // Stale free user's cloud library is gone, but their user account still exists!
      const staleUserRow = sqlite
        .prepare('SELECT id FROM users WHERE id = ?')
        .get(staleFree.userId);
      expect(staleUserRow).toBeTruthy();
      const staleManifest = sqlite
        .prepare('SELECT user_id FROM sync_manifests WHERE user_id = ?')
        .get(staleFree.userId);
      expect(staleManifest).toBeUndefined();
      expect(
        [...r2.store.keys()].filter((k) => k.startsWith(`users/${staleFree.userId}/`)),
      ).toEqual([]);

      // Active free user and stale paid user still have their cloud libraries
      expect(
        sqlite
          .prepare('SELECT user_id FROM sync_manifests WHERE user_id = ?')
          .get(activeFree.userId),
      ).toBeTruthy();
      expect(
        sqlite
          .prepare('SELECT user_id FROM sync_manifests WHERE user_id = ?')
          .get(stalePaid.userId),
      ).toBeTruthy();
    });
  });

  describe('Owner Admin Portal API (/api/admin/*)', () => {
    it('blocks password pre-registration of ADMIN_EMAILS and requires verified identity or ADMIN_USER_IDS', async () => {
      // Unauthenticated -> 401
      const anonRes = await handleWorkerRequest(apiRequest('/api/admin/overview'), env);
      expect(anonRes.status).toBe(401);

      // Regular non-admin user -> 403 and isAdmin === false on /api/auth/me
      const regular = await registerUser('user@example.com');
      const meRegular = (await (
        await handleWorkerRequest(apiRequest('/api/auth/me', { cookie: regular.cookie }), env)
      ).json()) as { user: { isAdmin: boolean } };
      expect(meRegular.user.isAdmin).toBe(false);

      const forbiddenRes = await handleWorkerRequest(
        apiRequest('/api/admin/overview', { cookie: regular.cookie }),
        env,
      );
      expect(forbiddenRes.status).toBe(403);

      // Password registration for a reserved ADMIN_EMAILS address is rejected with 403 ADMIN_EMAIL_RESERVED
      const hijackAttempt = await handleWorkerRequest(
        apiRequest('/api/auth/register', {
          method: 'POST',
          body: { email: 'Owner@SaltedFishStories.com', password: 'StrongPassword123!' },
        }),
        env,
      );
      expect(hijackAttempt.status).toBe(403);
      expect(((await hijackAttempt.json()) as { code: string }).code).toBe('ADMIN_EMAIL_RESERVED');
      expect(
        sqlite
          .prepare('SELECT id FROM users WHERE email_normalized = ?')
          .get('owner@saltedfishstories.com'),
      ).toBeUndefined();

      // Even if an unverified password account already existed before ADMIN_EMAILS was configured,
      // it can NEVER receive isAdmin: true via ADMIN_EMAILS.
      const savedAdminEmails = env.ADMIN_EMAILS;
      delete env.ADMIN_EMAILS;
      const preSquatted = await registerUser('co-owner@saltedfishstories.com');
      if (savedAdminEmails !== undefined) env.ADMIN_EMAILS = savedAdminEmails;

      const meSquatted = (await (
        await handleWorkerRequest(apiRequest('/api/auth/me', { cookie: preSquatted.cookie }), env)
      ).json()) as { user: { isAdmin: boolean } };
      expect(meSquatted.user.isAdmin).toBe(false);

      const loginSquatted = await handleWorkerRequest(
        apiRequest('/api/auth/login', {
          method: 'POST',
          body: { email: 'co-owner@saltedfishstories.com', password: 'StrongPassword123!' },
        }),
        env,
      );
      expect(loginSquatted.status).toBe(200);
      expect(((await loginSquatted.json()) as { user: { isAdmin: boolean } }).user.isAdmin).toBe(
        false,
      );

      const squattedAdminReq = await handleWorkerRequest(
        apiRequest('/api/admin/overview', { cookie: preSquatted.cookie }),
        env,
      );
      expect(squattedAdminReq.status).toBe(403);

      // Verified Google OAuth account matching ADMIN_EMAILS receives isAdmin: true
      const owner = await signInGoogleUser('owner@saltedfishstories.com', 'google-owner-sub');
      const meAdmin = (await (
        await handleWorkerRequest(apiRequest('/api/auth/me', { cookie: owner.cookie }), env)
      ).json()) as { user: { isAdmin: boolean } };
      expect(meAdmin.user.isAdmin).toBe(true);

      // Admin user with ADMIN_EMAILS unset -> 403
      delete env.ADMIN_EMAILS;
      const unsetRes = await handleWorkerRequest(
        apiRequest('/api/admin/overview', { cookie: owner.cookie }),
        env,
      );
      expect(unsetRes.status).toBe(403);

      // ADMIN_USER_IDS explicitly grants admin access by immutable user ID even without ADMIN_EMAILS
      env.ADMIN_USER_IDS = `other-id, ${regular.userId}`;
      const meById = (await (
        await handleWorkerRequest(apiRequest('/api/auth/me', { cookie: regular.cookie }), env)
      ).json()) as { user: { isAdmin: boolean } };
      expect(meById.user.isAdmin).toBe(true);
      const overviewById = await handleWorkerRequest(
        apiRequest('/api/admin/overview', { cookie: regular.cookie }),
        env,
      );
      expect(overviewById.status).toBe(200);
      delete env.ADMIN_USER_IDS;
      if (savedAdminEmails !== undefined) env.ADMIN_EMAILS = savedAdminEmails;

      // Cross-origin POST/PATCH/DELETE rejected with 403 CSRF
      const csrfPost = await handleWorkerRequest(
        apiRequest('/api/admin/maintenance/run', {
          method: 'POST',
          cookie: owner.cookie,
          origin: 'https://evil.example',
        }),
        env,
      );
      expect(csrfPost.status).toBe(403);

      const csrfPatch = await handleWorkerRequest(
        apiRequest(`/api/admin/users/${regular.userId}`, {
          method: 'PATCH',
          cookie: owner.cookie,
          origin: 'https://evil.example',
          body: { plan: 'reader' },
        }),
        env,
      );
      expect(csrfPatch.status).toBe(403);

      const csrfDelete = await handleWorkerRequest(
        apiRequest(`/api/admin/users/${regular.userId}/library`, {
          method: 'DELETE',
          cookie: owner.cookie,
          origin: 'https://evil.example',
        }),
        env,
      );
      expect(csrfDelete.status).toBe(403);
    });

    it('exposes accurate privacy-preserving overview, user management, disablement, maintenance, and audit logs', async () => {
      const owner = await signInGoogleUser(
        'owner@saltedfishstories.com',
        'google-owner-sub-1',
        'Owner',
      );
      const alice = await registerUser('alice@example.com', 'Alice');
      const bob = await registerUser('bob@example.com', 'Bob');

      // Secret book content that must NEVER appear in any admin API response
      const secretTitle = 'TOP_SECRET_PRIVATE_NOVEL_TITLE_999';
      const commitRes = await commit(alice.cookie, {
        manifest: manifestOf({ 'novel:secret': SAMPLE_HASH_A }),
        entries: { 'novel:secret': JSON.stringify({ title: secretTitle }) },
      });
      expect(commitRes.status).toBe(200);
      const aliceCommitted = ((await commitRes.json()) as { totalBytes: number }).totalBytes;

      // Overview matches seeded accounts and bytes
      const overviewRes = await handleWorkerRequest(
        apiRequest('/api/admin/overview', { cookie: owner.cookie }),
        env,
      );
      expect(overviewRes.status).toBe(200);
      const overviewText = await overviewRes.text();
      expect(overviewText).not.toContain(secretTitle);
      const overview = JSON.parse(overviewText) as {
        totalUsers: number;
        newUsers7d: number;
        activeSessions: number;
        totalCommittedBytes: number;
        usersWithCloudData: number;
        r2FreeTierBytes: number;
      };
      expect(overview.totalUsers).toBe(3);
      expect(overview.newUsers7d).toBe(3);
      expect(overview.activeSessions).toBe(3);
      expect(overview.totalCommittedBytes).toBe(aliceCommitted);
      expect(overview.usersWithCloudData).toBe(1);
      expect(overview.r2FreeTierBytes).toBe(10 * 1024 * 1024 * 1024);

      // Users search & sort by bytes puts Alice first and leaks no private book titles
      const listRes = await handleWorkerRequest(
        apiRequest('/api/admin/users?sort=bytes', { cookie: owner.cookie }),
        env,
      );
      expect(listRes.status).toBe(200);
      const listText = await listRes.text();
      expect(listText).not.toContain(secretTitle);
      const listData = JSON.parse(listText) as {
        total: number;
        users: Array<{
          id: string;
          email: string;
          committedBytes: number;
          effectiveQuotaBytes: number;
        }>;
      };
      expect(listData.total).toBe(3);
      expect(listData.users[0]?.email).toBe('alice@example.com');
      expect(listData.users[0]?.committedBytes).toBe(aliceCommitted);

      const searchRes = await handleWorkerRequest(
        apiRequest('/api/admin/users?q=bob&sort=created', { cookie: owner.cookie }),
        env,
      );
      const searchData = (await searchRes.json()) as {
        total: number;
        users: Array<{ email: string }>;
      };
      expect(searchData.total).toBe(1);
      expect(searchData.users[0]?.email).toBe('bob@example.com');

      // Patch Alice's plan + quota override and verify it immediately takes effect on /api/sync/status
      const patchRes = await handleWorkerRequest(
        apiRequest(`/api/admin/users/${alice.userId}`, {
          method: 'PATCH',
          cookie: owner.cookie,
          body: { plan: 'reader', quotaBytes: 777777 },
        }),
        env,
      );
      expect(patchRes.status).toBe(200);

      const aliceStatus = (await (
        await handleWorkerRequest(apiRequest('/api/sync/status', { cookie: alice.cookie }), env)
      ).json()) as { plan: string; quotaBytes: number };
      expect(aliceStatus.plan).toBe('reader');
      expect(aliceStatus.quotaBytes).toBe(777777);

      // Validation errors and self-disable protection
      const selfDisable = await handleWorkerRequest(
        apiRequest(`/api/admin/users/${owner.userId}`, {
          method: 'PATCH',
          cookie: owner.cookie,
          body: { disabled: true },
        }),
        env,
      );
      expect(selfDisable.status).toBe(400);

      const invalidPlan = await handleWorkerRequest(
        apiRequest(`/api/admin/users/${bob.userId}`, {
          method: 'PATCH',
          cookie: owner.cookie,
          body: { plan: 'enterprise' },
        }),
        env,
      );
      expect(invalidPlan.status).toBe(400);

      // Disable Bob -> immediately invalidates Bob's session and blocks login with 403
      const disableBob = await handleWorkerRequest(
        apiRequest(`/api/admin/users/${bob.userId}`, {
          method: 'PATCH',
          cookie: owner.cookie,
          body: { disabled: true },
        }),
        env,
      );
      expect(disableBob.status).toBe(200);

      const bobMe = (await (
        await handleWorkerRequest(apiRequest('/api/auth/me', { cookie: bob.cookie }), env)
      ).json()) as { authenticated: boolean };
      expect(bobMe.authenticated).toBe(false);

      const bobLogin = await handleWorkerRequest(
        apiRequest('/api/auth/login', {
          method: 'POST',
          body: { email: 'bob@example.com', password: 'StrongPassword123!' },
        }),
        env,
      );
      expect(bobLogin.status).toBe(403);

      // Re-enable Bob -> login succeeds again
      const enableBob = await handleWorkerRequest(
        apiRequest(`/api/admin/users/${bob.userId}`, {
          method: 'PATCH',
          cookie: owner.cookie,
          body: { disabled: false },
        }),
        env,
      );
      expect(enableBob.status).toBe(200);
      const bobLoginAgain = await handleWorkerRequest(
        apiRequest('/api/auth/login', {
          method: 'POST',
          body: { email: 'bob@example.com', password: 'StrongPassword123!' },
        }),
        env,
      );
      expect(bobLoginAgain.status).toBe(200);

      // Clear Alice's cloud library via admin endpoint
      const clearAlice = await handleWorkerRequest(
        apiRequest(`/api/admin/users/${alice.userId}/library`, {
          method: 'DELETE',
          cookie: owner.cookie,
        }),
        env,
      );
      expect(clearAlice.status).toBe(200);
      expect([...r2.store.keys()].filter((k) => k.startsWith(`users/${alice.userId}/`))).toEqual(
        [],
      );

      // Run maintenance on demand
      const maintRes = await handleWorkerRequest(
        apiRequest('/api/admin/maintenance/run', { method: 'POST', cookie: owner.cookie }),
        env,
      );
      expect(maintRes.status).toBe(200);
      const maintBody = (await maintRes.json()) as {
        ok: boolean;
        blobsDeleted: number;
        inactiveLibrariesPurged: number;
      };
      expect(maintBody.ok).toBe(true);

      // Audit logs recorded all mutations
      const auditRes = await handleWorkerRequest(
        apiRequest('/api/admin/audit-logs?limit=20', { cookie: owner.cookie }),
        env,
      );
      expect(auditRes.status).toBe(200);
      const auditBody = (await auditRes.json()) as {
        logs: Array<{ action: string; adminEmail: string; targetUserId: string | null }>;
      };
      const actions = auditBody.logs.map((entry) => entry.action);
      expect(actions).toContain('update_user');
      expect(actions).toContain('clear_user_library');
      expect(actions).toContain('run_maintenance');
      expect(
        auditBody.logs.every((entry) => entry.adminEmail === 'owner@saltedfishstories.com'),
      ).toBe(true);
    });

    it('handles quota reset, synced sorting, invalid patch payloads, and 404 targets cleanly', async () => {
      const owner = await signInGoogleUser('owner@saltedfishstories.com', 'google-owner-sub-2');
      const bob = await registerUser('bob@example.com');

      const sortedBySynced = await handleWorkerRequest(
        apiRequest('/api/admin/users?sort=synced&limit=10&offset=0', { cookie: owner.cookie }),
        env,
      );
      expect(sortedBySynced.status).toBe(200);

      // Reset quotaBytes to null
      const resetQuota = await handleWorkerRequest(
        apiRequest(`/api/admin/users/${bob.userId}`, {
          method: 'PATCH',
          cookie: owner.cookie,
          body: { quotaBytes: null },
        }),
        env,
      );
      expect(resetQuota.status).toBe(200);

      // Validation edge cases
      for (const badBody of [{}, { quotaBytes: -5 }, { disabled: 'yes' }]) {
        const res = await handleWorkerRequest(
          apiRequest(`/api/admin/users/${bob.userId}`, {
            method: 'PATCH',
            cookie: owner.cookie,
            body: badBody,
          }),
          env,
        );
        expect(res.status).toBe(400);
      }

      // 404 on unknown user or unknown admin route
      const missingPatch = await handleWorkerRequest(
        apiRequest('/api/admin/users/nonexistent-id', {
          method: 'PATCH',
          cookie: owner.cookie,
          body: { plan: 'pro' },
        }),
        env,
      );
      expect(missingPatch.status).toBe(404);

      const missingDel = await handleWorkerRequest(
        apiRequest('/api/admin/users/nonexistent-id/library', {
          method: 'DELETE',
          cookie: owner.cookie,
        }),
        env,
      );
      expect(missingDel.status).toBe(404);

      const unknownRoute = await handleWorkerRequest(
        apiRequest('/api/admin/does-not-exist', { cookie: owner.cookie }),
        env,
      );
      expect(unknownRoute.status).toBe(404);
    });

    it('escapes SQL LIKE wildcards in user search and guards corrupted audit log JSON', async () => {
      const owner = await signInGoogleUser('owner@saltedfishstories.com', 'google-owner-sub-3');
      await registerUser('alice_1@example.com', 'Alice_One');
      await registerUser('alicex1@example.com', 'AliceXOne');
      await registerUser('bob%promo@example.com', 'Slash\\User');

      // `%` matches ONLY literal `%`, never acts as wildcard matching every user
      const pctRes = await handleWorkerRequest(
        apiRequest(`/api/admin/users?q=${encodeURIComponent('%')}`, { cookie: owner.cookie }),
        env,
      );
      expect(pctRes.status).toBe(200);
      const pctData = (await pctRes.json()) as { total: number; users: Array<{ email: string }> };
      expect(pctData.total).toBe(1);
      expect(pctData.users.map((u) => u.email)).toEqual(['bob%promo@example.com']);

      // `_` matches ONLY literal `_`, not any single character
      const underRes = await handleWorkerRequest(
        apiRequest(`/api/admin/users?q=${encodeURIComponent('alice_1')}`, { cookie: owner.cookie }),
        env,
      );
      const underData = (await underRes.json()) as {
        total: number;
        users: Array<{ email: string }>;
      };
      expect(underData.total).toBe(1);
      expect(underData.users.map((u) => u.email)).toEqual(['alice_1@example.com']);

      // `\` matches literal backslash in display name
      const slashRes = await handleWorkerRequest(
        apiRequest(`/api/admin/users?q=${encodeURIComponent('slash\\user')}`, {
          cookie: owner.cookie,
        }),
        env,
      );
      const slashData = (await slashRes.json()) as {
        total: number;
        users: Array<{ email: string }>;
      };
      expect(slashData.total).toBe(1);
      expect(slashData.users.map((u) => u.email)).toEqual(['bob%promo@example.com']);

      // Corrupted JSON in admin_audit_logs.details_json returns {} instead of crashing with 500
      sqlite
        .prepare(
          `INSERT INTO admin_audit_logs (id, admin_user_id, action, target_user_id, details_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('corrupt-log-1', owner.userId, 'update_user', null, '{corrupted-json', Date.now());

      const auditRes = await handleWorkerRequest(
        apiRequest('/api/admin/audit-logs?limit=10', { cookie: owner.cookie }),
        env,
      );
      expect(auditRes.status).toBe(200);
      const auditData = (await auditRes.json()) as {
        logs: Array<{ id: string; details: Record<string, unknown> }>;
      };
      const corruptEntry = auditData.logs.find((log) => log.id === 'corrupt-log-1');
      expect(corruptEntry).toBeDefined();
      expect(corruptEntry?.details).toEqual({});
    });

    it('reports trialClaimedAt and hasTopUp status for admin user plan badges', async () => {
      const owner = await signInGoogleUser('owner@saltedfishstories.com', 'google-owner-sub-4');
      const trialOnly = await registerUser('trial-only@example.com', 'Trial Only');
      const topupBuyer = await registerUser('topup-buyer@example.com', 'Topup Buyer');
      const refundedBuyer = await registerUser('refunded-buyer@example.com', 'Refunded Buyer');

      const now = Date.now();
      sqlite
        .prepare('UPDATE users SET trial_claimed_at = ? WHERE id = ?')
        .run(now - 5_000, trialOnly.userId);
      sqlite
        .prepare(
          `INSERT INTO payments (id, user_id, kind, amount_cents, amount_refunded_cents, credits_micro, status, created_at, updated_at)
           VALUES ('pay-topup-1', ?, 'topup', 500, 0, 3200000, 'paid', ?, ?)`,
        )
        .run(topupBuyer.userId, now, now);
      sqlite
        .prepare(
          `INSERT INTO payments (id, user_id, kind, amount_cents, amount_refunded_cents, credits_micro, status, created_at, updated_at)
           VALUES ('pay-topup-refunded', ?, 'topup', 500, 500, 3200000, 'refunded', ?, ?)`,
        )
        .run(refundedBuyer.userId, now, now);

      const res = await handleWorkerRequest(
        apiRequest('/api/admin/users?limit=20', { cookie: owner.cookie }),
        env,
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        users: Array<{ email: string; trialClaimedAt: number | null; hasTopUp: boolean }>;
      };
      const byEmail = new Map(data.users.map((u) => [u.email, u]));
      expect(byEmail.get('trial-only@example.com')?.trialClaimedAt).toBe(now - 5_000);
      expect(byEmail.get('trial-only@example.com')?.hasTopUp).toBe(false);
      expect(byEmail.get('topup-buyer@example.com')?.hasTopUp).toBe(true);
      expect(byEmail.get('refunded-buyer@example.com')?.hasTopUp).toBe(false);
    });
  });
});
