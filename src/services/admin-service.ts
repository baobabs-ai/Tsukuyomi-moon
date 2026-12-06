import { addMoneyWallet, emptyMoneyWallet } from '../../shared/admin-money';
import type { MoneyCosts, MoneyReport, MoneyWalletPage } from '../../shared/admin-money';

export type AdminUserSort = 'bytes' | 'created' | 'synced';

export interface AdminOverview {
  totalUsers: number;
  newUsers7d: number;
  newUsers30d: number;
  activeSessions: number;
  totalCommittedBytes: number;
  totalPendingBytes: number;
  r2FreeTierBytes: number;
  usersWithCloudData: number;
  inactiveFreeLibrariesCount: number;
}

export interface AdminUserRow {
  id: string;
  email: string;
  displayName: string;
  plan: string;
  createdAt: number;
  lastActiveAt: number;
  lastSyncedAt: number | null;
  entryCount: number;
  committedBytes: number;
  pendingBytes: number;
  quotaBytes: number | null;
  effectiveQuotaBytes: number;
  disabledAt: number | null;
  trialClaimedAt?: number | null;
  hasTopUp?: boolean;
}

export interface AdminUsersResponse {
  users: AdminUserRow[];
  total: number;
  limit: number;
  offset: number;
}

export interface AdminAuditLogRow {
  id: string;
  adminUserId: string;
  adminEmail: string | null;
  action: string;
  targetUserId: string | null;
  details: Record<string, unknown>;
  createdAt: number;
}

export interface AdminMaintenanceResult {
  ok: boolean;
  blobsDeleted: number;
  inactiveLibrariesPurged: number;
}

async function adminFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    credentials: 'include',
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });

  const data = (await response.json().catch(() => null)) as
    | (T & { error?: string; code?: string })
    | null;
  if (!response.ok || !data) {
    throw new Error(data?.error || `Request failed (${response.status})`);
  }
  return data;
}

export class AdminService {
  static async getMoney(signal: AbortSignal, reconcileFees = false) {
    const report = await adminFetch<MoneyReport>(
      reconcileFees ? '/api/admin/money/fees' : '/api/admin/money',
      { method: reconcileFees ? 'POST' : 'GET', signal },
    );
    const wallet = emptyMoneyWallet();
    let cursor = '';
    do {
      const query = new URLSearchParams({ after: cursor });
      const page: MoneyWalletPage = await adminFetch<MoneyWalletPage>(
        '/api/admin/money/wallets?' + query.toString(),
        { signal },
      );
      addMoneyWallet(wallet, page.totals);
      cursor = page.next ?? '';
    } while (cursor);
    return { ...report, wallet };
  }

  static saveMoneyCosts(costs: MoneyCosts): Promise<{ ok: boolean }> {
    return adminFetch('/api/admin/money/costs', { method: 'PUT', body: JSON.stringify(costs) });
  }

  static getOverview(): Promise<AdminOverview> {
    return adminFetch<AdminOverview>('/api/admin/overview');
  }

  static listUsers(
    params: {
      q?: string;
      sort?: AdminUserSort;
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<AdminUsersResponse> {
    const search = new URLSearchParams();
    if (params.q?.trim()) search.set('q', params.q.trim());
    if (params.sort) search.set('sort', params.sort);
    if (params.limit !== undefined) search.set('limit', String(params.limit));
    if (params.offset !== undefined) search.set('offset', String(params.offset));
    const qs = search.toString();
    return adminFetch<AdminUsersResponse>(`/api/admin/users${qs ? `?${qs}` : ''}`);
  }

  static async patchUser(
    userId: string,
    patch: { plan?: string; quotaBytes?: number | null; disabled?: boolean },
  ): Promise<void> {
    await adminFetch<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  static async clearUserLibrary(userId: string): Promise<void> {
    await adminFetch<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(userId)}/library`, {
      method: 'DELETE',
    });
  }

  static runMaintenance(): Promise<AdminMaintenanceResult> {
    return adminFetch<AdminMaintenanceResult>('/api/admin/maintenance/run', {
      method: 'POST',
    });
  }

  static async getAuditLogs(limit = 50): Promise<AdminAuditLogRow[]> {
    const data = await adminFetch<{ logs: AdminAuditLogRow[] }>(
      `/api/admin/audit-logs?limit=${encodeURIComponent(String(limit))}`,
    );
    return data.logs;
  }
}