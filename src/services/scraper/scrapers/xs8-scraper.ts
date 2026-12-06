import * as cheerio from 'cheerio';
import type { Novel } from 'src/models/novel';
import type {
  ParsedChapterInfo,
  ParsedNovelInfo,
  ParsedVolumeInfo,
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

const XS8_EXCLUDED_TAGS = new Set(['VIP', '签约', '免费', '连载', '已完结', '完结']);
const XS8_NOISE_PATTERNS: readonly RegExp[] = [/言情小说吧/, /www\.xs8\.cn/i, /\bwindow\.fkp\b/i];

function isXs8ExternalRedirectPage($: cheerio.CheerioAPI, url: string): boolean {
  if (/\/bqx\/[A-Za-z0-9_-]+/i.test(url)) return true;
  if ($('article[data-bqd]').length > 0) return true;
  return (
    $('.volume').length === 0 &&
    $('a[href*="qidian.com/book/"], a[href*="qidian.com/chapter/"]').length > 0
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractXs8VolumeTitle($volume: cheerio.Cheerio<any>): string {
  const header = $volume.find('h3').first().clone();
  header.find('i, span, em').remove();
  const title = header
    .text()
    .replace(/共\d+章.*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return title || '正文卷';
}

function extractXs8VolumesAndChapters(
  $: cheerio.CheerioAPI,
  baseUrl: string,
): {
  chapters: ParsedChapterInfo[];
  volumes: ParsedVolumeInfo[];
  skippedVipCount: number;
} {
  const chapters: ParsedChapterInfo[] = [];
  const volumes: ParsedVolumeInfo[] = [];
  const seen = new Set<string>();
  let skippedVipCount = 0;

  $('.volume').each((_, volumeEl) => {
    const $volume = $(volumeEl);
    const isVipVolume = $volume.find('h3 .vip').length > 0;
    const listItems = $volume.find('li');
    if (isVipVolume) {
      skippedVipCount += listItems.length;
      return;
    }

    const startIndex = chapters.length;
    const volumeTitle = extractXs8VolumeTitle($volume);

    listItems.each((__, itemEl) => {
      const $item = $(itemEl);
      if ($item.find('.vip, em.iconfont, [class*="lock"]').length > 0) {
        skippedVipCount++;
        return;
      }
      const $link = $item.find('a[href*="/chapter/"]').first();
      const title = $link.text().trim();
      const resolved = resolveSameSiteHref($link.attr('href'), baseUrl, 'xs8.cn');
      if (!title || !resolved || seen.has(resolved)) return;
      seen.add(resolved);
      chapters.push({ title, url: resolved });
    });

    if (chapters.length > startIndex) {
      volumes.push({ title: volumeTitle, startIndex });
    }
  });

  return { chapters, volumes, skippedVipCount };
}

/**
 * 言情小说吧 (xs8.cn) 内置中文网文爬虫。
 * 支持：
 * - 站内作品页：`https://www.xs8.cn/book/<bookId>`
 * - 站内免费章节页：`https://www.xs8.cn/chapter/<bookId>/<chapterId>`
 * - SEO 跳转目录页：`https://www.xs8.cn/bqx/<slug>`（检测外站起点跳转并给出清晰提示）
 *
 * 自动跳过目录中的 VIP 付费章节；若整书无公开免费章节或直接抓取 VIP 章节页，则抛出本地化提示。
 */
export class Xs8Scraper extends BaseScraper<ParsedNovelInfo> {
  private static readonly BASE_URL = 'https://www.xs8.cn';
  private static readonly BOOK_URL_PATTERN =
    /^https?:\/\/(?:www\.)?xs8\.cn\/book\/(\d+)(?:\/.*)?$/i;
  private static readonly CHAPTER_URL_PATTERN =
    /^https?:\/\/(?:www\.)?xs8\.cn\/chapter\/(\d+)\/(\d+)(?:\/.*)?$/i;
  private static readonly BQX_URL_PATTERN =
    /^https?:\/\/(?:www\.)?xs8\.cn\/bqx\/[A-Za-z0-9_-]+(?:\/.*)?$/i;

  isValidUrl(url: string): boolean {
    return (
      Xs8Scraper.BOOK_URL_PATTERN.test(url) ||
      Xs8Scraper.CHAPTER_URL_PATTERN.test(url) ||
      Xs8Scraper.BQX_URL_PATTERN.test(url)
    );
  }

  extractBookId(url: string): string | null {
    return (
      url.match(Xs8Scraper.BOOK_URL_PATTERN)?.[1] ??
      url.match(Xs8Scraper.CHAPTER_URL_PATTERN)?.[1] ??
      null
    );
  }

  protected override getNovelIndexUrl(url: string): string {
    const bookId = this.extractBookId(url);
    return bookId ? `${Xs8Scraper.BASE_URL}/book/${bookId}` : url;
  }

  protected override getInvalidUrlError(): LocalizedError {
    return this.invalidUrlError('xs8.cn');
  }

  protected override parseDateString(dateString: string): Date | undefined {
    return parseChineseDateString(dateString);
  }

  protected override async parseNovelInfoFromUrl(novelIndexUrl: string): Promise<ParsedNovelInfo> {
    const html = await this.fetchPage(novelIndexUrl);
    return this.parseNovelInfoFromSnapshot(html, novelIndexUrl);
  }

  protected override parseNovelInfoFromSnapshot(html: string, url: string): ParsedNovelInfo {
    const $ = cheerio.load(html);
    if (isXs8ExternalRedirectPage($, url)) {
      throw new LocalizedError('SCRAPER_EXTERNAL_CATALOG', 'bookUi.scraper.xs8ExternalRedirect');
    }

    const indexUrl = this.getNovelIndexUrl(url);
    const title =
      $('h1.book-title, h1').first().text().trim() ||
      readMetaContent($, 'meta[property="og:novel:book_name"]') ||
      readMetaContent($, 'meta[property="og:title"]') ||
      '未知标题';

    const author =
      $('.book-info .book-author, .writer').first().text().trim() ||
      readMetaContent($, 'meta[property="og:novel:author"]');

    const description =
      $('.book-info .intro').first().text().trim() ||
      readMetaContent($, 'meta[property="og:description"]');

    const cover = normalizeCoverUrl(
      readMetaContent($, 'meta[property="og:image"]') ?? $('.book-img img').first().attr('src'),
    );

    const tagCandidates: Array<string | undefined> = [
      readMetaContent($, 'meta[property="og:novel:category"]'),
    ];
    $('.book-tags a, .book-tags i').each((_, el) => {
      tagCandidates.push($(el).text());
    });
    const tags = collectUniqueTags(tagCandidates, XS8_EXCLUDED_TAGS);

    const { chapters, volumes, skippedVipCount } = extractXs8VolumesAndChapters($, indexUrl);
    if (chapters.length === 0 && skippedVipCount > 0) {
      throw new LocalizedError('SCRAPER_VIP_ONLY', 'bookUi.scraper.vipOnlyBook');
    }

    return {
      title,
      author,
      description,
      cover,
      tags: tags.length > 0 ? tags : undefined,
      chapters,
      volumes: volumes.length > 0 ? volumes : undefined,
      webUrl: indexUrl,
    };
  }

  protected override convertToNovel(info: ParsedNovelInfo): Novel {
    return this.buildNovelFromParsedInfo(info, '正文卷');
  }

  protected override extractParagraphsFromHtml(html: string): string[] {
    const $ = cheerio.load(html);
    if ($('.vip-limit-wrap, .subscribe-btn-wrap').length > 0) {
      throw new LocalizedError('SCRAPER_VIP_CHAPTER', 'bookUi.scraper.vipChapter');
    }
    const container = this.selectContentElement($, [
      '.read-content',
      '.ywskythunderfont',
      '.chapter-content',
    ]);
    if (!container) {
      throw new LocalizedError('SCRAPER_CONTENT_MISSING', 'bookUi.scraper.contentMissing');
    }
    const paragraphs = extractCleanParagraphs($, container, XS8_NOISE_PATTERNS);
    if (paragraphs.length === 0) {
      throw new LocalizedError('SCRAPER_CONTENT_MISSING', 'bookUi.scraper.contentMissing');
    }
    return paragraphs;
  }

  protected override mergeParagraphs(paragraphs: string[]): string {
    return paragraphs.join('\n');
  }
}
