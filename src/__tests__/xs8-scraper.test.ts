import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NovelScraperFactory } from 'src/services/scraper/novel-scraper-factory';
import { Xs8Scraper } from 'src/services/scraper/scrapers/xs8-scraper';
import * as PageTransport from 'src/services/scraper/core/page-transport';
import { LocalizedError } from 'src/utils/localized-error';

const EXAMPLE_DIR = join(__dirname, 'examplePages');
const BOOK_HTML = readFileSync(join(EXAMPLE_DIR, 'xs8-book.html'), 'utf-8');
const CHAPTER_HTML = readFileSync(join(EXAMPLE_DIR, 'xs8-chapter.html'), 'utf-8');
const VIP_CHAPTER_HTML = readFileSync(join(EXAMPLE_DIR, 'xs8-vip-chapter.html'), 'utf-8');
const BQX_HTML = readFileSync(join(EXAMPLE_DIR, 'xs8-bqx.html'), 'utf-8');

describe('Xs8Scraper', () => {
  const scraper = new Xs8Scraper();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates native book, chapter, and /bqx/ URLs while rejecting spoofed hosts', () => {
    expect(scraper.isValidUrl('https://www.xs8.cn/book/33358861104391807')).toBe(true);
    expect(scraper.isValidUrl('https://xs8.cn/chapter/33358861104391807/89560067409501419')).toBe(
      true,
    );
    expect(scraper.isValidUrl('https://www.xs8.cn/bqx/njfohvtutu')).toBe(true);
    expect(scraper.isValidUrl('https://www.xs8.cn/all')).toBe(false);
    expect(scraper.isValidUrl('https://xs8.cn.evil.test/book/123')).toBe(false);

    expect(
      NovelScraperFactory.getScraper('https://www.xs8.cn/book/33358861104391807'),
    ).toBeInstanceOf(Xs8Scraper);
    expect(NovelScraperFactory.getScraper('https://www.xs8.cn/bqx/njfohvtutu')).toBeInstanceOf(
      Xs8Scraper,
    );
    expect(NovelScraperFactory.getScraper('https://xs8.cn.evil.test/book/123')).toBeNull();
    expect(NovelScraperFactory.getSupportedSites()).toContain('www.xs8.cn');
    expect(
      scraper.catalogUrl('https://www.xs8.cn/chapter/33358861104391807/89560067409501419'),
    ).toBe('https://www.xs8.cn/book/33358861104391807');
  });

  it('parses native book metadata, normalizes protocol-relative covers, and skips VIP volumes', async () => {
    vi.spyOn(PageTransport, 'fetchScraperPage').mockResolvedValueOnce({
      html: BOOK_HTML,
      requestUrl: 'https://www.xs8.cn/book/33358861104391807',
      transportUrl: '/api/xs8/book/33358861104391807',
      status: 200,
      contentType: 'text/html',
    });

    const result = await scraper.fetchNovel('https://www.xs8.cn/book/33358861104391807');
    expect(result.success).toBe(true);
    expect(result.novel?.title).toBe('重生换宗，小可怜被大佬们团宠了');
    expect(result.novel?.author).toBe('月澄澈');
    expect(result.novel?.cover?.url).toBe(
      'https://bookcover.yuewen.com/qdbimg/349573/c_33358861104391807/180.jpg',
    );
    expect(result.novel?.tags).toEqual(['仙侠奇缘', '古代言情']);
    expect(result.novel?.volumes).toHaveLength(1);
    const firstVolumeTitle = result.novel?.volumes?.[0]?.title;
    expect(
      typeof firstVolumeTitle === 'string' ? firstVolumeTitle : firstVolumeTitle?.original,
    ).toBe('正文卷');
    expect(result.novel?.volumes?.[0]?.chapters?.map((c) => c.webUrl)).toEqual([
      'https://www.xs8.cn/chapter/33358861104391807/89560067409501419',
      'https://www.xs8.cn/chapter/33358861104391807/89560103631517327',
    ]);
  });

  it('throws a localized SCRAPER_EXTERNAL_CATALOG error on /bqx/ Qidian redirect pages', async () => {
    vi.spyOn(PageTransport, 'fetchScraperPage').mockResolvedValueOnce({
      html: BQX_HTML,
      requestUrl: 'https://www.xs8.cn/bqx/njfohvtutu',
      transportUrl: '/api/xs8/bqx/njfohvtutu',
      status: 200,
      contentType: 'text/html',
    });

    const result = await scraper.fetchNovel('https://www.xs8.cn/bqx/njfohvtutu');
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('SCRAPER_EXTERNAL_CATALOG');
    expect(result.cause).toBeInstanceOf(LocalizedError);
  });

  it('throws SCRAPER_VIP_ONLY when a book has only VIP chapters', () => {
    const vipOnlyHtml = `
      <html><body>
        <h1 class="book-title">全VIP书</h1>
        <div class="volume">
          <h3>VIP卷<span class="vip">VIP</span></h3>
          <ul><li><a href="/chapter/1/2">第1章</a></li></ul>
        </div>
      </body></html>
    `;
    let caught: unknown;
    try {
      scraper.parseNovelSnapshot(vipOnlyHtml, 'https://www.xs8.cn/book/1');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LocalizedError);
    expect((caught as LocalizedError).code).toBe('SCRAPER_VIP_ONLY');
  });

  it('extracts clean paragraphs from free chapters and rejects VIP chapters cleanly', () => {
    const parsed = scraper.parseChapterSnapshot(CHAPTER_HTML);
    expect(parsed.paragraphs).toEqual([
      '上云宗大殿',
      '“沈慈，你简直冥顽不灵。”',
      '娘亲的声音还是那么温和沉静。',
    ]);
    expect(parsed.text).toBe(parsed.paragraphs.join('\n'));

    let caught: unknown;
    try {
      scraper.parseChapterSnapshot(VIP_CHAPTER_HTML);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LocalizedError);
    expect((caught as LocalizedError).code).toBe('SCRAPER_VIP_CHAPTER');
  });

  it('strips inline script tags and window.fkp anti-scraping payloads inside chapter paragraphs', () => {
    const htmlWithScripts = `
      <html><body>
        <div class="read-content">
          <p>黄酒入喉，甘甜醇香。<script>window.fkp = "abc123";</script></p>
          <p><script>window.fkp = "d2luZG93Lm9ua2V5Zm9jdXM="; </script></p>
          <p>   window.fkp = "raw-leak";   </p>
          <p>深夜的原平县，零零散散几处地方亮着灯火。<style>.ad{display:none}</style></p>
        </div>
      </body></html>
    `;
    const parsed = scraper.parseChapterSnapshot(htmlWithScripts);
    expect(parsed.paragraphs).toEqual([
      '黄酒入喉，甘甜醇香。',
      '深夜的原平县，零零散散几处地方亮着灯火。',
    ]);
  });
});
