import { errorResponse, getClientIp, readBodyBytesCapped } from './http';
import type { D1Database, WorkerEnv } from './types';

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const ACCEPT_HTML = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8';
const ACCEPT_LANGUAGE_JA = 'ja,en-US;q=0.9,en;q=0.8';
const ACCEPT_LANGUAGE_ZH = 'zh-CN,zh;q=0.9,en;q=0.8';
const MAX_UPSTREAM_BYTES = 5 * 1024 * 1024; // 5 MiB — far above any real chapter/TOC page
const UPSTREAM_TIMEOUT_MS = 20_000;
const BODYLESS_STATUSES = new Set([204, 205, 304]);
const IXDZS8_BID_PATTERN = /^\d{1,12}$/;
const IXDZS8_CLIST_PATH = '/api/ixdzs8/novel/clist';
const SCRAPER_RATE_LIMIT = 60;
const SCRAPER_RATE_WINDOW_MS = 60 * 1000;

/** Headers that make the envelope inert even if a user navigates to the proxy URL directly. */
const SAFE_ENVELOPE_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Content-Disposition': 'attachment; filename="page.json"',
  'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'private, max-age=60',
};

interface ScraperTarget {
  origin: string;
  extraCookie?: string;
  acceptLanguage?: string;
}

/**
 * Strict allowlist matching src/services/proxy-fetch-plan.ts INTERNAL_PROXY_HOSTS
 * for supported Japanese & Chinese web novel sites. Prevents SSRF and never forwards user cookies.
 */
const SCRAPER_TARGETS: Record<string, ScraperTarget> = {
  '/api/kakuyomu': { origin: 'https://kakuyomu.jp' },
  '/api/ncode': { origin: 'https://ncode.syosetu.com' },
  '/api/novel18': { origin: 'https://novel18.syosetu.com', extraCookie: 'over18=yes' },
  '/api/syosetu': { origin: 'https://syosetu.org' },
  '/api/ixdzs8': { origin: 'https://ixdzs8.com', acceptLanguage: ACCEPT_LANGUAGE_ZH },
  '/api/xs8': { origin: 'https://www.xs8.cn', acceptLanguage: ACCEPT_LANGUAGE_ZH },
};

const ALLOWED_REDIRECT_ORIGINS = new Set(Object.values(SCRAPER_TARGETS).map((t) => t.origin));

function matchScraperTarget(
  url: URL,
): { target: ScraperTarget; upstreamUrl: URL } | null {
  for (const [prefix, target] of Object.entries(SCRAPER_TARGETS)) {
    if (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) {
      const remainder = url.pathname.slice(prefix.length) || '/';
      const upstreamUrl = new URL(`${remainder}${url.search}`, target.origin);
      if (upstreamUrl.origin !== target.origin) return null;
      return { target, upstreamUrl };
    }
  }
  return null;
}

class UpstreamTooLargeError extends Error {}

/**
 * Atomic per-IP sliding-window counter backed by `auth_rate_limits` (`scraper:<ip>:<slot>`).
 * Weights the preceding window by `(1 - elapsed / windowMs)` to prevent boundary bursts, and
 * rejects without inflating the counter when the weighted total reaches `SCRAPER_RATE_LIMIT`.
 */
async function consumeScraperRateLimit(
  db: D1Database,
  ip: string,
): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
  const now = Date.now();
  const slot = Math.floor(now / SCRAPER_RATE_WINDOW_MS);
  const slotStart = slot * SCRAPER_RATE_WINDOW_MS;
  const prevSlotStart = (slot - 1) * SCRAPER_RATE_WINDOW_MS;
  const currentKey = `scraper:${ip}:${slot}`;
  const prevKey = `scraper:${ip}:${slot - 1}`;
  const elapsedFraction = (now - slotStart) / SCRAPER_RATE_WINDOW_MS;
  const prevWeight = 1 - elapsedFraction;

  const updated = await db
    .prepare(
      `INSERT INTO auth_rate_limits (bucket_key, count, window_start)
       SELECT ?1, 1, ?2
       WHERE (
         COALESCE((SELECT count FROM auth_rate_limits WHERE bucket_key = ?1), 0)
         + COALESCE((SELECT count FROM auth_rate_limits WHERE bucket_key = ?3 AND window_start = ?4), 0) * ?5
       ) < ?6
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = auth_rate_limits.count + 1
       RETURNING count`,
    )
    .bind(currentKey, slotStart, prevKey, prevSlotStart, prevWeight, SCRAPER_RATE_LIMIT)
    .first<{ count: number }>();

  if (updated !== null) {
    return { allowed: true };
  }

  const counts = await db
    .prepare(
      `SELECT
         COALESCE((SELECT count FROM auth_rate_limits WHERE bucket_key = ?1), 0) AS current_count,
         COALESCE((SELECT count FROM auth_rate_limits WHERE bucket_key = ?2 AND window_start = ?3), 0) AS prev_count`,
    )
    .bind(currentKey, prevKey, prevSlotStart)
    .first<{ current_count: number; prev_count: number }>();

  const currentCount = Number(counts?.current_count ?? SCRAPER_RATE_LIMIT);
  const prevCount = Number(counts?.prev_count ?? 0);
  let waitMs: number;
  if (currentCount >= SCRAPER_RATE_LIMIT || prevCount <= 0) {
    const remainingInSlot = slotStart + SCRAPER_RATE_WINDOW_MS - now;
    waitMs = remainingInSlot + Math.ceil(SCRAPER_RATE_WINDOW_MS / SCRAPER_RATE_LIMIT);
  } else {
    const headroom = SCRAPER_RATE_LIMIT - currentCount;
    const targetElapsed = 1 - headroom / prevCount;
    const targetTs = slotStart + targetElapsed * SCRAPER_RATE_WINDOW_MS;
    waitMs = Math.max(1000, targetTs - now);
  }
  const retryAfterSeconds = Math.max(1, Math.ceil(waitMs / 1000));
  return { allowed: false, retryAfterSeconds };
}

/** Reads the upstream body with a hard byte cap so a huge page can't exhaust Worker memory. */
async function readCappedBody(response: Response): Promise<Uint8Array> {
  const result = await readBodyBytesCapped(response, MAX_UPSTREAM_BYTES);
  if (!result.ok) {
    if (result.reason === 'too_large') throw new UpstreamTooLargeError();
    throw new Error('UPSTREAM_READ_ERROR');
  }
  return result.bytes;
}

function sniffMetaCharset(bytes: Uint8Array): string | null {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 2048));
  const match = /<meta\b[^>]*charset\s*=\s*["']?\s*([A-Za-z0-9_-]+)/i.exec(head);
  return match?.[1]?.trim() || null;
}

function tryDecodeWithLabel(bytes: Uint8Array, label: string | null): string | null {
  if (!label) return null;
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return null;
  }
}

function decodeUpstreamText(bytes: Uint8Array, contentType: string): string {
  const headerCharset = /charset=([^;]+)/i.exec(contentType)?.[1]?.trim().replace(/["']/g, '') ?? null;
  return (
    tryDecodeWithLabel(bytes, headerCharset) ??
    tryDecodeWithLabel(bytes, sniffMetaCharset(bytes)) ??
    new TextDecoder('utf-8').decode(bytes)
  );
}

/**
 * Third-party HTML is never served as `text/html` on the app origin: opening a proxied URL
 * directly would otherwise run upstream scripts with the translator's origin privileges
 * (localStorage, IndexedDB, session cookie). The page is wrapped in a JSON envelope
 * (`{ contents }`) that `page-transport.ts` already unwraps, and the response is
 * additionally sandboxed / non-sniffable / download-only if someone navigates to it.
 */
function wrappedPageResponse(html: string, status: number, finalUrl: string): Response {
  const safeStatus = status >= 200 && status < 600 && !BODYLESS_STATUSES.has(status) ? status : 502;
  return new Response(JSON.stringify({ contents: html, status, url: finalUrl }), {
    status: safeStatus,
    headers: SAFE_ENVELOPE_HEADERS,
  });
}

function handleProxyError(error: unknown): Response {
  if (error instanceof UpstreamTooLargeError) {
    return errorResponse(502, 'UPSTREAM_TOO_LARGE', 'Upstream page exceeds the size limit.');
  }
  return errorResponse(502, 'UPSTREAM_FETCH_ERROR', 'Could not reach upstream novel site.');
}

async function fetchFollowingSafeRedirects(
  startUrl: URL,
  headers: Headers,
): Promise<{ response: Response; finalUrl: URL } | Response> {
  let currentUrl = startUrl;
  let upstreamRes: Response | null = null;

  // Follow up to 3 redirects only while remaining on allowlisted novel origins
  for (let hop = 0; hop < 4; hop++) {
    upstreamRes = await fetch(currentUrl.toString(), {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (upstreamRes.status < 300 || upstreamRes.status >= 400) break;
    const location = upstreamRes.headers.get('location');
    if (!location) break;
    const nextUrl = new URL(location, currentUrl);
    if (!ALLOWED_REDIRECT_ORIGINS.has(nextUrl.origin)) {
      return errorResponse(502, 'UNSAFE_REDIRECT', 'Upstream redirect target is not allowed.');
    }
    currentUrl = nextUrl;
  }

  if (!upstreamRes) {
    return errorResponse(502, 'UPSTREAM_FAILED', 'Failed to fetch upstream page.');
  }
  return { response: upstreamRes, finalUrl: currentUrl };
}

async function enforceScraperRateLimit(
  request: Request,
  env: WorkerEnv,
): Promise<Response | null> {
  const rate = await consumeScraperRateLimit(env.DB, getClientIp(request));
  if (rate.allowed) return null;
  return errorResponse(
    429,
    'RATE_LIMITED',
    'Too many scraper requests. Please try again later.',
    undefined,
    { 'Retry-After': String(rate.retryAfterSeconds) },
  );
}

/**
 * Narrow, CSRF-safe GET adapter for ixdzs8.com's full chapter list API.
 * Validates a numeric `bid` and translates it server-side into `POST https://ixdzs8.com/novel/html`
 * without exposing a generic POST proxy.
 */
async function handleIxdzs8CatalogList(
  request: Request,
  url: URL,
  env: WorkerEnv,
): Promise<Response> {
  if (request.method.toUpperCase() !== 'GET') {
    return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Scraper proxy only supports GET requests.');
  }
  const bid = url.searchParams.get('bid') ?? '';
  if (!IXDZS8_BID_PATTERN.test(bid)) {
    return errorResponse(400, 'INVALID_BOOK_ID', 'A numeric ixdzs8 book ID is required.');
  }

  const rateLimited = await enforceScraperRateLimit(request, env);
  if (rateLimited) return rateLimited;

  const upstreamUrl = 'https://ixdzs8.com/novel/html';
  try {
    const upstreamRes = await fetch(upstreamUrl, {
      method: 'POST',
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: ACCEPT_HTML,
        'Accept-Language': ACCEPT_LANGUAGE_ZH,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Origin: 'https://ixdzs8.com',
        Referer: `https://ixdzs8.com/read/${bid}/`,
      },
      body: `bid=${bid}`,
      redirect: 'manual',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const bytes = await readCappedBody(upstreamRes);
    const html = decodeUpstreamText(bytes, upstreamRes.headers.get('content-type') ?? '');
    return wrappedPageResponse(html, upstreamRes.status, upstreamUrl);
  } catch (error) {
    return handleProxyError(error);
  }
}

export async function handleScraperProxyRoute(
  request: Request,
  url: URL,
  env: WorkerEnv,
): Promise<Response | null> {
  if (url.pathname === IXDZS8_CLIST_PATH) {
    return handleIxdzs8CatalogList(request, url, env);
  }

  const matched = matchScraperTarget(url);
  if (!matched) return null;

  if (request.method.toUpperCase() !== 'GET') {
    return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Scraper proxy only supports GET requests.');
  }

  const rateLimited = await enforceScraperRateLimit(request, env);
  if (rateLimited) return rateLimited;

  const upstreamHeaders = new Headers({
    'User-Agent': BROWSER_USER_AGENT,
    Accept: ACCEPT_HTML,
    'Accept-Language': matched.target.acceptLanguage ?? ACCEPT_LANGUAGE_JA,
    Referer: `${matched.target.origin}/`,
  });
  if (matched.target.extraCookie) {
    upstreamHeaders.set('Cookie', matched.target.extraCookie);
  }

  try {
    const fetched = await fetchFollowingSafeRedirects(matched.upstreamUrl, upstreamHeaders);
    if (fetched instanceof Response) return fetched;

    const bytes = await readCappedBody(fetched.response);
    const html = decodeUpstreamText(bytes, fetched.response.headers.get('content-type') ?? '');
    return wrappedPageResponse(html, fetched.response.status, fetched.finalUrl.toString());
  } catch (error) {
    return handleProxyError(error);
  }
}
