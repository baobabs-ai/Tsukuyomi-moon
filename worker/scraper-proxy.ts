import { errorResponse } from './http';

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const ACCEPT_HTML = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8';
const ACCEPT_LANGUAGE = 'ja,en-US;q=0.9,en;q=0.8';

interface ScraperTarget {
  origin: string;
  extraCookie?: string;
}

/**
 * Strict allowlist matching src/services/proxy-fetch-plan.ts INTERNAL_PROXY_HOSTS
 * for Japanese web novel sites. Prevents SSRF and never forwards user session cookies.
 */
const SCRAPER_TARGETS: Record<string, ScraperTarget> = {
  '/api/kakuyomu': { origin: 'https://kakuyomu.jp' },
  '/api/ncode': { origin: 'https://ncode.syosetu.com' },
  '/api/novel18': { origin: 'https://novel18.syosetu.com', extraCookie: 'over18=yes' },
  '/api/syosetu': { origin: 'https://syosetu.org' },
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

export async function handleScraperProxyRoute(
  request: Request,
  url: URL,
): Promise<Response | null> {
  const matched = matchScraperTarget(url);
  if (!matched) return null;

  if (request.method.toUpperCase() !== 'GET') {
    return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Scraper proxy only supports GET requests.');
  }

  const upstreamHeaders = new Headers({
    'User-Agent': BROWSER_USER_AGENT,
    Accept: ACCEPT_HTML,
    'Accept-Language': ACCEPT_LANGUAGE,
    Referer: `${matched.target.origin}/`,
  });
  if (matched.target.extraCookie) {
    upstreamHeaders.set('Cookie', matched.target.extraCookie);
  }

  try {
    let currentUrl = matched.upstreamUrl;
    let upstreamRes: Response | null = null;

    // Follow up to 3 redirects only while remaining on allowlisted Japanese novel origins
    for (let hop = 0; hop < 4; hop++) {
      upstreamRes = await fetch(currentUrl.toString(), {
        method: 'GET',
        headers: upstreamHeaders,
        redirect: 'manual',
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

    const body = await upstreamRes.arrayBuffer();
    const responseHeaders = new Headers({
      'Content-Type': upstreamRes.headers.get('content-type') ?? 'text/html; charset=utf-8',
      'Cache-Control': 'private, max-age=60',
      'X-Content-Type-Options': 'nosniff',
    });
    return new Response(body, {
      status: upstreamRes.status,
      headers: responseHeaders,
    });
  } catch {
    return errorResponse(502, 'UPSTREAM_FETCH_ERROR', 'Could not reach upstream novel site.');
  }
}
