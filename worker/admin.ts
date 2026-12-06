import { handleAdminMoney } from './admin-money';
import { errorResponse, jsonResponse, parseJsonBody, parseJsonObject } from './http';
import { runScheduledMaintenance } from './maintenance';
import { handleAdminPublishRoute } from './publish';
import { deleteUserCloudLibrary, FREE_INACTIVITY_TTL_MS, resolveUserQuotaBytes } from './sync';
import type { D1Database, PublicUser, WorkerEnv } from './types';

const R2_FREE_TIER_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB
const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_PLANS = new Set(['free', 'reader', 'pro']);
const MAX_PATCH_BODY_BYTES = 8 * 1024;
const MAX_QUOTA_OVERRIDE_BYTES = 100 * 1024 * 1024 * 1024; // 100 GiB safety ceiling

interface AdminUserQueryRow {
  id: string;
  email: string;
  display_name: string;
  plan: string;
  created_at: number;
  last_active_at: number;
  disabled_at: number | null;
  quota_bytes: number | null;
  trial_claimed_at: number | null;
  has_topup: number | null;
  last_synced_at: number | null;
  entry_count: number | null;
  committed_bytes: number | null;
  pending_bytes: number | null;
}

interface PatchUserBody {
  plan?: unknown;
  quotaBytes?: unknown;
  disabled?: unknown;
}

interface AuditLogRow {
  id: string;
  admin_user_id: string;
  admin_email: string | null;
  action: string;
  target_user_id: string | null;
  details_json: string | null;
  created_at: number;
}

async function writeAuditLog(
  db: D1Database,
  adminUserId: string,
  action: string,
  targetUserId: string | null,
  details: Record<string, unknown>,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO admin_audit_logs (id, admin_user_id, action, target_user_id, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      adminUserId,
      action,
      targetUserId,
      JSON.stringify(details),
      Date.now(),
    )
    .run();
}

async function handleOverview(env: WorkerEnv): Promise<Response> {
  const now = Date.now();
  const inactiveCutoff = now - FREE_INACTIVITY_TTL_MS;
  const row = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM users) AS total_users,
       (SELECT COUNT(*) FROM users WHERE created_at >= ?1) AS new_users_7d,
       (SELECT COUNT(*) FROM users WHERE created_at >= ?2) AS new_users_30d,
       (SELECT COUNT(*) FROM sessions WHERE expires_at > ?3) AS active_sessions,
       (SELECT COALESCE(SUM(size_bytes), 0) FROM sync_entries) AS total_committed_bytes,
       (SELECT COALESCE(SUM(p.size_bytes), 0) FROM sync_pending_blobs p
        WHERE NOT EXISTS (SELECT 1 FROM sync_entries e WHERE e.user_id = p.user_id AND e.r2_key = p.r2_key)) AS total_pending_bytes,
       (SELECT COUNT(*) FROM sync_manifests) AS users_with_cloud_data,
       (SELECT COUNT(*) FROM users u INNER JOIN sync_manifests m ON m.user_id = u.id
        WHERE u.plan = 'free' AND m.last_synced_at > 0 AND m.last_synced_at <= ?4 AND u.last_active_at <= ?4) AS inactive_free_libraries`,
  )
    .bind(now - 7 * DAY_MS, now - 30 * DAY_MS, now, inactiveCutoff)
    .first<{
      total_users: number;
      new_users_7d: number;
      new_users_30d: number;
      active_sessions: number;
      total_committed_bytes: number;
      total_pending_bytes: number;
      users_with_cloud_data: number;
      inactive_free_libraries: number;
    }>();

  return jsonResponse({
    totalUsers: Number(row?.total_users ?? 0),
    newUsers7d: Number(row?.new_users_7d ?? 0),
    newUsers30d: Number(row?.new_users_30d ?? 0),
    activeSessions: Number(row?.active_sessions ?? 0),
    totalCommittedBytes: Number(row?.total_committed_bytes ?? 0),
    totalPendingBytes: Number(row?.total_pending_bytes ?? 0),
    r2FreeTierBytes: R2_FREE_TIER_BYTES,
    usersWithCloudData: Number(row?.users_with_cloud_data ?? 0),
    inactiveFreeLibrariesCount: Number(row?.inactive_free_libraries ?? 0),
  });
}

function resolveUsersOrderClause(sort: string | null): string {
  if (sort === 'created') return 'u.created_at DESC';
  if (sort === 'synced') return 'COALESCE(m.last_synced_at, 0) DESC, u.created_at DESC';
  return '(COALESCE(m.total_bytes, 0) + COALESCE(pb.pending_bytes, 0)) DESC, u.created_at DESC';
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

async function handleListUsers(url: URL, env: WorkerEnv): Promise<Response> {
  const rawQuery = (url.searchParams.get('q') ?? '').trim().toLowerCase();
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50));
  const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
  const orderBy = resolveUsersOrderClause(url.searchParams.get('sort'));
  const like = `%${escapeLikePattern(rawQuery)}%`;
  const whereClause = rawQuery
    ? "WHERE u.email_normalized LIKE ?1 ESCAPE '\\' OR LOWER(u.display_name) LIKE ?1 ESCAPE '\\'"
    : '';

  const countStmt = env.DB.prepare(`SELECT COUNT(*) AS total FROM users u ${whereClause}`);
  const countRow = await (rawQuery ? countStmt.bind(like) : countStmt).first<{ total: number }>();

  const listQuery = `
    SELECT u.id, u.email, u.display_name, u.plan, u.created_at, u.last_active_at, u.disabled_at,
           u.quota_bytes, u.trial_claimed_at,
           EXISTS (
             SELECT 1 FROM payments p
             WHERE p.user_id = u.id AND p.kind = 'topup' AND p.status IN ('paid', 'partially_refunded')
           ) AS has_topup,
           m.last_synced_at, m.entry_count, m.total_bytes AS committed_bytes,
           pb.pending_bytes
    FROM users u
    LEFT JOIN sync_manifests m ON m.user_id = u.id
    LEFT JOIN (
      SELECT p.user_id, SUM(p.size_bytes) AS pending_bytes
      FROM sync_pending_blobs p
      WHERE NOT EXISTS (SELECT 1 FROM sync_entries e WHERE e.user_id = p.user_id AND e.r2_key = p.r2_key)
      GROUP BY p.user_id
    ) pb ON pb.user_id = u.id
    ${whereClause}
    ORDER BY ${orderBy}
    LIMIT ${rawQuery ? '?2' : '?1'} OFFSET ${rawQuery ? '?3' : '?2'}
  `;
  const listStmt = env.DB.prepare(listQuery);
  const listRes = await (
    rawQuery ? listStmt.bind(like, limit, offset) : listStmt.bind(limit, offset)
  ).all<AdminUserQueryRow>();

  const users = listRes.results.map((row) => ({
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    plan: row.plan,
    createdAt: Number(row.created_at),
    lastActiveAt: Number(row.last_active_at ?? 0),
    lastSyncedAt: row.last_synced_at ? Number(row.last_synced_at) : null,
    entryCount: Number(row.entry_count ?? 0),
    committedBytes: Number(row.committed_bytes ?? 0),
    pendingBytes: Number(row.pending_bytes ?? 0),
    quotaBytes: row.quota_bytes === null ? null : Number(row.quota_bytes),
    effectiveQuotaBytes: resolveUserQuotaBytes(env, row.plan, row.quota_bytes),
    disabledAt: row.disabled_at === null ? null : Number(row.disabled_at),
    trialClaimedAt: row.trial_claimed_at === null ? null : Number(row.trial_claimed_at),
    hasTopUp: Number(row.has_topup ?? 0) === 1,
  }));

  return jsonResponse({ users, total: Number(countRow?.total ?? 0), limit, offset });
}

function parseUserPatch(
  body: PatchUserBody,
):
  | { ok: true; plan?: string; quotaBytes?: number | null; disabled?: boolean }
  | { ok: false; response: Response } {
  const out: { plan?: string; quotaBytes?: number | null; disabled?: boolean } = {};
  if (body.plan !== undefined) {
    if (typeof body.plan !== 'string' || !VALID_PLANS.has(body.plan)) {
      return { ok: false, response: errorResponse(400, 'INVALID_PLAN', 'Invalid plan tier.') };
    }
    out.plan = body.plan;
  }
  if (body.quotaBytes !== undefined) {
    if (body.quotaBytes === null) {
      out.quotaBytes = null;
    } else if (
      typeof body.quotaBytes === 'number' &&
      Number.isInteger(body.quotaBytes) &&
      body.quotaBytes >= 0 &&
      body.quotaBytes <= MAX_QUOTA_OVERRIDE_BYTES
    ) {
      out.quotaBytes = body.quotaBytes;
    } else {
      return {
        ok: false,
        response: errorResponse(
          400,
          'INVALID_QUOTA',
          'quotaBytes must be a non-negative integer or null.',
        ),
      };
    }
  }
  if (body.disabled !== undefined) {
    if (typeof body.disabled !== 'boolean') {
      return {
        ok: false,
        response: errorResponse(400, 'INVALID_DISABLED', 'disabled must be a boolean.'),
      };
    }
    out.disabled = body.disabled;
  }
  if (Object.keys(out).length === 0) {
    return {
      ok: false,
      response: errorResponse(400, 'EMPTY_PATCH', 'At least one field to update is required.'),
    };
  }
  return { ok: true, ...out };
}

async function handlePatchUser(
  request: Request,
  targetUserId: string,
  env: WorkerEnv,
  admin: PublicUser,
): Promise<Response> {
  const parsed = await parseJsonBody<PatchUserBody>(request, MAX_PATCH_BODY_BYTES);
  if (!parsed.ok) return parsed.response;

  const patch = parseUserPatch(parsed.data);
  if (!patch.ok) return patch.response;

  if (patch.disabled === true && targetUserId === admin.id) {
    return errorResponse(400, 'CANNOT_DISABLE_SELF', 'You cannot disable your own admin account.');
  }

  const existing = await env.DB.prepare(
    'SELECT id, plan, quota_bytes, disabled_at FROM users WHERE id = ?',
  )
    .bind(targetUserId)
    .first<{ id: string; plan: string; quota_bytes: number | null; disabled_at: number | null }>();
  if (!existing) {
    return errorResponse(404, 'USER_NOT_FOUND', 'User not found.');
  }

  const now = Date.now();
  const nextPlan = patch.plan ?? existing.plan;
  const nextQuota = patch.quotaBytes !== undefined ? patch.quotaBytes : existing.quota_bytes;
  const nextDisabledAt =
    patch.disabled === undefined
      ? existing.disabled_at
      : patch.disabled
        ? (existing.disabled_at ?? now)
        : null;

  const statements = [
    env.DB.prepare(
      'UPDATE users SET plan = ?1, quota_bytes = ?2, disabled_at = ?3, updated_at = ?4 WHERE id = ?5',
    ).bind(nextPlan, nextQuota, nextDisabledAt, now, targetUserId),
  ];
  if (patch.disabled === true) {
    statements.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetUserId));
  }
  await env.DB.batch(statements);

  await writeAuditLog(env.DB, admin.id, 'update_user', targetUserId, {
    plan: nextPlan,
    quotaBytes: nextQuota,
    disabled: nextDisabledAt !== null,
  });

  return jsonResponse({
    ok: true,
    user: {
      id: targetUserId,
      plan: nextPlan,
      quotaBytes: nextQuota,
      effectiveQuotaBytes: resolveUserQuotaBytes(env, nextPlan, nextQuota),
      disabledAt: nextDisabledAt,
    },
  });
}

async function handleDeleteUserLibrary(
  targetUserId: string,
  env: WorkerEnv,
  admin: PublicUser,
): Promise<Response> {
  const existing = await env.DB.prepare('SELECT id FROM users WHERE id = ?')
    .bind(targetUserId)
    .first<{ id: string }>();
  if (!existing) {
    return errorResponse(404, 'USER_NOT_FOUND', 'User not found.');
  }

  await deleteUserCloudLibrary(env, targetUserId);
  await writeAuditLog(env.DB, admin.id, 'clear_user_library', targetUserId, {});
  return jsonResponse({ ok: true });
}

async function handleRunMaintenance(env: WorkerEnv, admin: PublicUser): Promise<Response> {
  const result = await runScheduledMaintenance(env);
  await writeAuditLog(env.DB, admin.id, 'run_maintenance', null, result);
  return jsonResponse({ ok: true, ...result });
}

async function handleListAuditLogs(url: URL, env: WorkerEnv): Promise<Response> {
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50));
  const rows = await env.DB.prepare(
    `SELECT l.id, l.admin_user_id, u.email AS admin_email, l.action, l.target_user_id, l.details_json, l.created_at
     FROM admin_audit_logs l
     LEFT JOIN users u ON u.id = l.admin_user_id
     ORDER BY l.created_at DESC
     LIMIT ?`,
  )
    .bind(limit)
    .all<AuditLogRow>();

  return jsonResponse({
    logs: rows.results.map((row) => ({
      id: row.id,
      adminUserId: row.admin_user_id,
      adminEmail: row.admin_email,
      action: row.action,
      targetUserId: row.target_user_id,
      details: parseJsonObject(row.details_json),
      createdAt: Number(row.created_at),
    })),
  });
}

/**
 * Privacy-preserving Owner Admin API (`/api/admin/*`).
 * Strictly gated by `user.isAdmin` (`ADMIN_USER_IDS` or verified `ADMIN_EMAILS` identity).
 * Exposes metadata, counts, and byte usage only — never returns private library contents.
 */
export async function handleAdminRoute(
  request: Request,
  url: URL,
  env: WorkerEnv,
  user: PublicUser,
): Promise<Response | null> {
  if (!user.isAdmin) {
    return errorResponse(403, 'FORBIDDEN', 'Admin access is required.');
  }

  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === '/api/admin/money' || path.startsWith('/api/admin/money/')) return handleAdminMoney(request, url, env);
  if (path.startsWith('/api/admin/publish/')) {
    return handleAdminPublishRoute(request, url, env, user);
  }
  if (path === '/api/admin/overview' && method === 'GET') return handleOverview(env);
  if (path === '/api/admin/users' && method === 'GET') return handleListUsers(url, env);
  if (path === '/api/admin/audit-logs' && method === 'GET') return handleListAuditLogs(url, env);
  if (path === '/api/admin/maintenance/run' && method === 'POST') {
    return handleRunMaintenance(env, user);
  }

  const userLibraryMatch = /^\/api\/admin\/users\/([^/]+)\/library$/.exec(path);
  if (userLibraryMatch?.[1] && method === 'DELETE') {
    return handleDeleteUserLibrary(decodeURIComponent(userLibraryMatch[1]), env, user);
  }

  const userMatch = /^\/api\/admin\/users\/([^/]+)$/.exec(path);
  if (userMatch?.[1] && method === 'PATCH') {
    return handlePatchUser(request, decodeURIComponent(userMatch[1]), env, user);
  }

  return null;
}
