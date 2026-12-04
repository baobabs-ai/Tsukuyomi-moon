import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminService } from 'src/services/admin-service';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('AdminService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls all /api/admin/* endpoints with credentials and parses responses', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          totalUsers: 5,
          newUsers7d: 2,
          newUsers30d: 4,
          activeSessions: 3,
          totalCommittedBytes: 1024,
          totalPendingBytes: 128,
          r2FreeTierBytes: 10_737_418_240,
          usersWithCloudData: 2,
          inactiveFreeLibrariesCount: 1,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ users: [], total: 0, limit: 25, offset: 0 }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(
        jsonResponse({ ok: true, blobsDeleted: 2, inactiveLibrariesPurged: 1 }),
      )
      .mockResolvedValueOnce(jsonResponse({ logs: [] }));

    const overview = await AdminService.getOverview();
    expect(overview.totalUsers).toBe(5);

    const list = await AdminService.listUsers({ q: 'alice', sort: 'synced', limit: 25, offset: 0 });
    expect(list.total).toBe(0);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe(
      '/api/admin/users?q=alice&sort=synced&limit=25&offset=0',
    );

    await AdminService.patchUser('u-1', { plan: 'reader', quotaBytes: null });
    expect(fetchSpy.mock.calls[2]?.[1]?.method).toBe('PATCH');

    await AdminService.clearUserLibrary('u-1');
    expect(fetchSpy.mock.calls[3]?.[1]?.method).toBe('DELETE');

    const maint = await AdminService.runMaintenance();
    expect(maint.inactiveLibrariesPurged).toBe(1);

    const logs = await AdminService.getAuditLogs(10);
    expect(logs).toEqual([]);
    expect(fetchSpy.mock.calls[5]?.[0]).toBe('/api/admin/audit-logs?limit=10');
  });

  it('throws the server error message when an admin request fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ error: 'Admin access is required.', code: 'FORBIDDEN' }, 403),
    );
    await expect(AdminService.getOverview()).rejects.toThrow('Admin access is required.');
  });
});
