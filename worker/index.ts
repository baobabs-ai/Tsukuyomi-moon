import { handleAdminRoute } from './admin';
import { authenticateRequest, handleAuthRoute } from './auth';
import { assertSameOrigin, errorResponse, jsonResponse } from './http';
import { runScheduledMaintenance } from './maintenance';
import { handleScraperProxyRoute } from './scraper-proxy';
import { handleSyncRoute } from './sync';
import type { WorkerEnv } from './types';

async function handleApiRequest(request: Request, url: URL, env: WorkerEnv): Promise<Response> {
  const csrfError = assertSameOrigin(request);
  if (csrfError) return csrfError;

  const scraperResponse = await handleScraperProxyRoute(request, url, env);
  if (scraperResponse) return scraperResponse;

  if (url.pathname.startsWith('/api/auth/')) {
    const authResponse = await handleAuthRoute(request, url, env);
    return authResponse ?? errorResponse(404, 'NOT_FOUND', 'Auth endpoint not found.');
  }

  if (url.pathname.startsWith('/api/sync/')) {
    const user = await authenticateRequest(request, env);
    if (!user) {
      return errorResponse(401, 'UNAUTHORIZED', 'Authentication required.');
    }
    const syncResponse = await handleSyncRoute(request, url, env, user);
    return syncResponse ?? errorResponse(404, 'NOT_FOUND', 'Sync endpoint not found.');
  }

  if (url.pathname.startsWith('/api/admin/')) {
    const user = await authenticateRequest(request, env);
    if (!user) {
      return errorResponse(401, 'UNAUTHORIZED', 'Authentication required.');
    }
    const adminResponse = await handleAdminRoute(request, url, env, user);
    return adminResponse ?? errorResponse(404, 'NOT_FOUND', 'Admin endpoint not found.');
  }

  return errorResponse(404, 'NOT_FOUND', 'API endpoint not found.');
}

export async function handleWorkerRequest(request: Request, env: WorkerEnv): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === '/api/health' && request.method.toUpperCase() === 'GET') {
    return jsonResponse({ ok: true, service: 'saltedfish-translator' });
  }

  if (url.pathname.startsWith('/api/')) {
    try {
      return await handleApiRequest(request, url, env);
    } catch (error) {
      console.error('[worker] unhandled API error', error);
      return errorResponse(500, 'INTERNAL_ERROR', 'The server could not complete the request.');
    }
  }

  if (env.ASSETS) {
    return env.ASSETS.fetch(request);
  }

  return errorResponse(404, 'NOT_FOUND', 'Not found.');
}

export default {
  fetch: handleWorkerRequest,
  async scheduled(_controller: unknown, env: WorkerEnv): Promise<void> {
    await runScheduledMaintenance(env);
  },
};
