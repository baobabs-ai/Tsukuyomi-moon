export const SESSION_COOKIE_NAME = 'sf_session';
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  return new Response(JSON.stringify(body), { status, headers });
}

export function errorResponse(
  status: number,
  code: string,
  error: string,
  extra?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse({ error, code, ...extra }, status, extraHeaders);
}

/**
 * Streams a Request or Response body with a hard byte limit so an oversized or chunked payload
 * with an omitted/spoofed Content-Length cannot exhaust Worker memory.
 */
export async function readBodyBytesCapped(
  source: Request | Response,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: 'too_large' | 'read_error' }> {
  const declaredLength = Number(source.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { ok: false, reason: 'too_large' };
  }
  if (!source.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: 'read_error' };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

/** Reads a request body as UTF-8 text while enforcing a strict UTF-8 byte cap. */
export async function readRequestTextCapped(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: 'too_large' | 'read_error' }> {
  const raw = await readBodyBytesCapped(request, maxBytes);
  if (!raw.ok) return raw;
  const text = textDecoder.decode(raw.bytes);
  if (textEncoder.encode(text).byteLength > maxBytes) {
    return { ok: false, reason: 'too_large' };
  }
  return { ok: true, text };
}

export async function parseJsonBody<T>(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  const raw = await readRequestTextCapped(request, maxBytes);
  if (!raw.ok) {
    return {
      ok: false,
      response:
        raw.reason === 'too_large'
          ? errorResponse(413, 'PAYLOAD_TOO_LARGE', 'Request payload exceeds size limit')
          : errorResponse(400, 'INVALID_BODY', 'Could not read request body'),
    };
  }

  try {
    const data = JSON.parse(raw.text) as T;
    if (data === null || typeof data !== 'object') {
      return {
        ok: false,
        response: errorResponse(400, 'INVALID_JSON', 'Request body must be a JSON object'),
      };
    }
    return { ok: true, data };
  } catch {
    return {
      ok: false,
      response: errorResponse(400, 'INVALID_JSON', 'Request body must be valid JSON'),
    };
  }
}

export function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq).trim() === name) {
      return trimmed.slice(eq + 1).trim();
    }
  }
  return null;
}

export function isSecureRequest(request: Request): boolean {
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return true;
  }
}

export function buildCookie(
  name: string,
  value: string,
  options: { secure: boolean; maxAgeSeconds: number; path?: string },
): string {
  const parts = [
    `${name}=${value}`,
    `Path=${options.path ?? '/'}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`,
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

export function buildSessionCookie(token: string, secure: boolean, maxAgeSeconds: number): string {
  return buildCookie(SESSION_COOKIE_NAME, token, { secure, maxAgeSeconds });
}

export function clearSessionCookie(secure: boolean): string {
  return buildSessionCookie('', secure, 0);
}

/**
 * CSRF origin check for state-changing cookie-authenticated API endpoints.
 * Allows same-origin browser requests and rejects cross-origin requests.
 */
export function assertSameOrigin(request: Request): Response | null {
  if (!MUTATING_METHODS.has(request.method.toUpperCase())) return null;

  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(request.url).origin;
  } catch {
    return errorResponse(400, 'INVALID_URL', 'Invalid request URL');
  }

  const origin = request.headers.get('origin');
  if (origin) {
    if (origin !== expectedOrigin) {
      return errorResponse(403, 'CSRF_ORIGIN_MISMATCH', 'Cross-origin request rejected');
    }
    return null;
  }

  const referer = request.headers.get('referer');
  if (referer) {
    try {
      if (new URL(referer).origin !== expectedOrigin) {
        return errorResponse(403, 'CSRF_ORIGIN_MISMATCH', 'Cross-origin request rejected');
      }
      return null;
    } catch {
      return errorResponse(403, 'CSRF_ORIGIN_MISMATCH', 'Invalid referer header');
    }
  }

  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return errorResponse(403, 'CSRF_ORIGIN_MISMATCH', 'Cross-site request rejected');
  }

  return null;
}

export function getClientIp(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || 'unknown';
}
