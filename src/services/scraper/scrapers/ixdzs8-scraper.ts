import * as cheerio from 'cheerio';
import type { Novel } from 'src/models/novel';
import type {
  ParsedChapterInfo,
  ParsedNovelInfo,
  ScraperPageSnapshot,
} from 'src/services/scraper/types';
import { LocalizedError } from 'src/utils/localized-error';
import { BaseScraper } from '../core';
import {
  collectUniqueTags,
  extractCleanParagraphs,
  normalizeCoverUrl,
  parseChineseDateString,
  readMetaContent,
  resolveSameSiteHref,
} from '../core/chinese-novel-helpers';

const IXDZS8_NOISE_PATTERNS: readonly RegExp[] = [
  /爱下电子书/,
  /ixdzs8?\.com/i,
  /请收藏本站/,
  /最新网址[:：]/,
];

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function hasTruncatedCatalogHint(html: string): boolean {
  return html.includes('/novel/html') || html.includes('catalog-all');
}

function extractIxdzs8Description($: cheerio.CheerioAPI): string | undefined {
  const introEl = $('#intro').first().clone();
  if (introEl.length > 0) {
    introEl.find('.c-more').remove();
    introEl.find('br').replaceWith('\n');
    const text = introEl
      .text()
      .split('\n')
      .map((line) => line.replace(/^[\u3000\s]+|[\u3000\s]+$/g, ''))
      .filter(Boolean)
      .join('\n');
    if (text) return text;
  }
  return readMetaContent($, 'meta[property="og:description"]');
}

function extractIxdzs8Chapters(
  $: cheerio.CheerioAPI,
  baseUrl: string,
  bookId: string | null,
): ParsedChapterInfo[] {
  const selectors = ['#a-list ul.u-chapter li a', 'ul.u-chapter li:not(.catalog-all) a'];
  const chapterPathPrefix = bookId ? `/read/${bookId}/p` : '/read/';
  const chapters: ParsedChapterInfo[] = [];
  const seen = new Set<string>();

  for (const selector of selectors) {
    $(selector).each((_, element) => {
      const $link = $(element);
      const title = $link.text().trim();
      const resolved = resolveSameSiteHref($link.attr('href'), baseUrl, 'ixdzs8.com');
      if (!title || !resolved || seen.has(resolved)) return;
      const pathname = new URL(resolved).pathname;
      if (!pathname.startsWith(chapterPathPrefix) || !/\/p\d+\.html$/i.test(pathname)) return;
      seen.add(resolved);
      chapters.push({ title, url: resolved });
    });
    if (chapters.length > 0) break;
  }

  return chapters;
}

/**
 * 爱下电子书 (ixdzs8.com) 内置中文网文爬虫。
 * 支持：
 * - 作品目录页：`https://ixdzs8.com/read/<bookId>/`
 * - 章节正文页：`https://ixdzs8.com/read/<bookId>/p<n>.html`
 *
 * 目录页初始 HTML 仅展示抽样章节，完整目录通过 Worker 代理的 `/novel/clist?bid=<bookId>`
 * （服务端转发为 `POST https://ixdzs8.com/novel/html`）拼回 `#a-list ul.u-chapter`。
 */
export class Ixdzs8Scraper extends BaseScraper<ParsedNovelInfo> {
  private static readonly BASE_URL = 'https://ixdzs8.com';
  private static readonly NOVEL_URL_PATTERN =
    /^https?:\/\/(?:www\.)?ixdzs8\.com\/read\/(\d+)(?:\/(?:p\d+\.html)?)?\/?(?:[?#].*)?$/i;
  private static readonly CHAPTER_URL_PATTERN =
    /^https?:\/\/(?:www\.)?ixdzs8\.com\/read\/(\d+)\/p\d+\.html(?:[?#].*)?$/i;

  isValidUrl(url: string): boolean {
    return Ixdzs8Scraper.NOVEL_URL_PATTERN.test(url);
  }

  extractBookId(url: string): string | null {
    return url.match(Ixdzs8Scraper.NOVEL_URL_PATTERN)?.[1] ?? null;
  }

  protected override getNovelIndexUrl(url: string): string {
    const bookId = this.extractBookId(url);
    return bookId ? `${Ixdzs8Scraper.BASE_URL}/read/${bookId}/` : url;
  }

  protected override getInvalidUrlError(): LocalizedError {
    return this.invalidUrlError('ixdzs8.com');
  }

  protected override parseDateString(dateString: string): Date | undefined {
    return parseChineseDateString(dateString);
  }

  override async fetchPageSnapshot(
    url: string,
    signal?: AbortSignal,
  ): Promise<ScraperPageSnapshot> {
    const snapshot = await super.fetchPageSnapshot(url, signal);
    const bookId = this.extractBookId(url);
    const isChapterPage = Ixdzs8Scraper.CHAPTER_URL_PATTERN.test(url);
    if (!bookId || isChapterPage || !hasTruncatedCatalogHint(snapshot.html)) {
      return snapshot;
    }

    const clistUrl = `${Ixdzs8Scraper.BASE_URL}/novel/clist?bid=${bookId}`;
    try {
      const clistSnapshot = await super.fetchPageSnapshot(clistUrl, signal);
      const mergedHtml = this.spliceFullCatalogHtml(snapshot.html, clistSnapshot.html, bookId);
      return mergedHtml ? { ...snapshot, html: mergedHtml } : snapshot;
    } catch (error) {
      if (isAbortError(error)) throw error;
      // 回退到目录页内嵌章节列表，避免因外部接口波动导致整书导入中断
      return snapshot;
    }
  }

  private spliceFullCatalogHtml(
    indexHtml: string,
    clistHtml: string,
    bookId: string,
  ): string | null {
    if (!clistHtml.includes(`/read/${bookId}/p`)) return null;
    const $ = cheerio.load(indexHtml);
    const list = $('#a-list ul.u-chapter').first();
    if (list.length === 0) return null;
    list.html(clistHtml);
    return $.html();
  }

  protected override async parseNovelInfoFromUrl(novelIndexUrl: string): Promise<ParsedNovelInfo> {
    const snapshot = await this.fetchPageSnapshot(novelIndexUrl);
    return this.parseNovelInfoFromSnapshot(snapshot.html, novelIndexUrl);
  }

  protected override parseNovelInfoFromSnapshot(html: string, url: string): ParsedNovelInfo {
    const $ = cheerio.load(html);
    const bookId = this.extractBookId(url);
    const indexUrl = this.getNovelIndexUrl(url);

    const title =
      $('.n-text h1, h1').first().text().trim() ||
      readMetaContent($, 'meta[property="og:novel:book_name"]') ||
      readMetaContent($, 'meta[property="og:title"]') ||
      '未知标题';

    const author =
      $('.n-text a.bauthor').first().text().trim() ||
      readMetaContent($, 'meta[property="og:novel:author"]');

    const description = extractIxdzs8Description($);
    const cover = normalizeCoverUrl(
      readMetaContent($, 'meta[property="og:image"]') ?? $('.n-img img').first().attr('src'),
    );

    const tagCandidates: Array<string | undefined> = [
      $('.n-text a.nsort').first().text(),
      readMetaContent($, 'meta[property="og:novel:category"]'),
    ];
    $('.tags em a').each((_, el) => {
      tagCandidates.push($(el).text());
    });
    const tags = collectUniqueTags(tagCandidates);
    const chapters = extractIxdzs8Chapters($, indexUrl, bookId);

    return {
      title,
      author,
      description,
      cover,
      tags: tags.length > 0 ? tags : undefined,
      chapters,
      webUrl: indexUrl,
    };
  }

  protected override convertToNovel(info: ParsedNovelInfo): Novel {
    return this.buildNovelFromParsedInfo(info, '正文');
  }

  protected override extractParagraphsFromHtml(html: string): string[] {
    const $ = cheerio.load(html);
    const container = this.selectContentElement($, [
      'article.page-content section',
      'article.page-content',
      '.page-content section',
    ]);
    if (!container) {
      throw new LocalizedError('SCRAPER_CONTENT_MISSING', 'bookUi.scraper.contentMissing');
    }
    const paragraphs = extractCleanParagraphs($, container, IXDZS8_NOISE_PATTERNS);
    if (paragraphs.length === 0) {
      throw new LocalizedError('SCRAPER_CONTENT_MISSING', 'bookUi.scraper.contentMissing');
    }
    return paragraphs;
  }

  protected override mergeParagraphs(paragraphs: string[]): string {
    return paragraphs.join('\n');
  }
}
