import type * as cheerio from 'cheerio';

/** 补全协议相对封面链接并过滤无效占位地址 */
export function normalizeCoverUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  if (!/^https?:\/\//i.test(normalized)) return undefined;
  if (normalized.endsWith('/')) return undefined;
  return normalized;
}

/** 读取 meta[property=...] 或 meta[name=...] 的非空 content */
export function readMetaContent($: cheerio.CheerioAPI, selector: string): string | undefined {
  const value = $(selector).first().attr('content')?.trim();
  return value || undefined;
}

/** 将相对或绝对 href 解析为同站完整 URL，拒绝跨站与非 HTTP(S) 协议 */
export function resolveSameSiteHref(
  href: string | undefined,
  baseUrl: string,
  allowedHostSuffix: string,
): string | null {
  if (!href) return null;
  try {
    const resolved = new URL(href, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    const host = resolved.hostname.toLowerCase();
    const suffix = allowedHostSuffix.toLowerCase();
    if (host !== suffix && !host.endsWith(`.${suffix}`)) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

/** 解析中文站点常见日期格式：`YYYY-MM-DD HH:mm[:ss]` 或 `YYYY-MM-DD` 或 ISO 时间戳 */
export function parseChineseDateString(dateString: string): Date | undefined {
  const cleaned = dateString.trim();
  if (!cleaned) return undefined;
  const match = cleaned.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (match && match[1] && match[2] && match[3]) {
    const year = Number.parseInt(match[1], 10);
    const month = Number.parseInt(match[2], 10) - 1;
    const day = Number.parseInt(match[3], 10);
    const date = new Date(year, month, day);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }
  const iso = new Date(cleaned);
  return Number.isNaN(iso.getTime()) ? undefined : iso;
}

/** 从正文容器中提取清洗后的中文段落，过滤空段落与站点广告提示 */
export function extractCleanParagraphs(
  $: cheerio.CheerioAPI,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  container: cheerio.Cheerio<any>,
  noisePatterns: readonly RegExp[] = [],
): string[] {
  const paragraphs: string[] = [];
  container.find('p').each((_, element) => {
    const cleanedEl = $(element).clone();
    cleanedEl.find('script, style, noscript, iframe, template').remove();
    const text = cleanedEl.text().replace(/^[\u3000\s]+|[\u3000\s]+$/g, '');
    if (!text) return;
    if (noisePatterns.some((pattern) => pattern.test(text))) return;
    paragraphs.push(text);
  });
  return paragraphs;
}

/** 按去重顺序收集非空标签文本，可排除噪音标签 */
export function collectUniqueTags(
  candidates: Iterable<string | undefined>,
  excluded: ReadonlySet<string> = new Set(),
): string[] {
  const tags: string[] = [];
  for (const raw of candidates) {
    const text = raw?.trim();
    if (!text || excluded.has(text) || tags.includes(text)) continue;
    tags.push(text);
  }
  return tags;
}
