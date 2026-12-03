import { authenticateRequest, handleAuthRoute } from './auth';
import { assertSameOrigin, errorResponse, jsonResponse } from './http';
import { handleScraperProxyRoute } from './scraper-proxy';
import { handleSyncRoute } from './sync';
import type { WorkerEnv } from './types';

export async function handleWorkerRequest(request: Request, env: WorkerEnv): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === '/api/health' && request.method.toUpperCase() === 'GET') {
    return jsonResponse({ ok: true, service: 'saltedfish-translator' });
  }

  if (url.pathname.startsWith('/api/')) {
    const csrfError = assertSameOrigin(request);
    if (csrfError) return csrfError;

    const scraperResponse = await handleScraperProxyRoute(request, url);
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

    return errorResponse(404, 'NOT_FOUND', 'API endpoint not found.');
  }

  if (env.ASSETS) {
    return env.ASSETS.fetch(request);
  }

  return errorResponse(404, 'NOT_FOUND', 'Not found.');
}

export default {
  fetch: handleWorkerRequest,
};
