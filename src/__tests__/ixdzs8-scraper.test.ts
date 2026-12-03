import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NovelScraperFactory } from 'src/services/scraper/novel-scraper-factory';
import { Ixdzs8Scraper } from 'src/services/scraper/scrapers/ixdzs8-scraper';
import * as PageTransport from 'src/services/scraper/core/page-transport';

const EXAMPLE_DIR = join(__dirname, 'examplePages');
const BOOK_HTML = readFileSync(join(EXAMPLE_DIR, 'ixdzs8-book.html'), 'utf-8');
const CLIST_HTML = readFileSync(join(EXAMPLE_DIR, 'ixdzs8-clist.html'), 'utf-8');
const CHAPTER_HTML = readFileSync(join(EXAMPLE_DIR, 'ixdzs8-chapter.html'), 'utf-8');

describe('Ixdzs8Scraper', () => {
  const scraper = new Ixdzs8Scraper();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates ixdzs8.com catalog and chapter URLs and rejects spoofed hosts', () => {
    expect(scraper.isValidUrl('https://ixdzs8.com/read/45121/')).toBe(true);
    expect(scraper.isValidUrl('https://www.ixdzs8.com/read/45121')).toBe(true);
    expect(scraper.isValidUrl('https://ixdzs8.com/read/45121/p1.html')).toBe(true);
    expect(scraper.isValidUrl('https://ixdzs8.com/sort/6/')).toBe(false);
    expect(scraper.isValidUrl('https://ixdzs8.com.evil.test/read/45121/')).toBe(false);

    expect(NovelScraperFactory.getScraper('https://ixdzs8.com/read/45121/')).toBeInstanceOf(
      Ixdzs8Scraper,
    );
    expect(NovelScraperFactory.getScraper('https://ixdzs8.com.evil.test/read/45121/')).toBeNull();
    expect(NovelScraperFactory.getSupportedSites()).toContain('ixdzs8.com');
    expect(scraper.catalogUrl('https://ixdzs8.com/read/45121/p12.html')).toBe(
      'https://ixdzs8.com/read/45121/',
    );
  });

  it('parses metadata, cover, tags, and inline chapters from a catalog snapshot', () => {
    const page = scraper.parseNovelSnapshot(BOOK_HTML, 'https://ixdzs8.com/read/45121/');
    expect(page.catalogStartUrl).toBe('https://ixdzs8.com/read/45121/');
    expect(page.nextPageUrls).toEqual([]);
    expect(page.info.title).toBe('末世涅凰');
    expect(page.info.author).toBe('曾经的青柳');
    expect(page.info.cover).toBe(
      'https://img22.ixdzs.com/dd/2b/dd2b5a81d63139692200e4b597a1287e.jpg',
    );
    expect(page.info.tags).toEqual(['科幻末世', '末世', '重生', '求生']);
    expect(page.info.description).toContain('生命总会寻找出路');
    expect(page.info.description).toContain('肖雨馨率领团队');
    expect(page.info.chapters.map((c) => c.url)).toEqual([
      'https://ixdzs8.com/read/45121/p1.html',
      'https://ixdzs8.com/read/45121/p2.html',
      'https://ixdzs8.com/read/45121/p87.html',
    ]);
  });

  it('splices full chapter list from /novel/clist when catalog page is truncated', async () => {
    const fetchSpy = vi
      .spyOn(PageTransport, 'fetchScraperPage')
      .mockResolvedValueOnce({
        html: BOOK_HTML,
        requestUrl: 'https://ixdzs8.com/read/45121/',
        transportUrl: '/api/ixdzs8/read/45121/',
        status: 200,
        contentType: 'text/html',
      })
      .mockResolvedValueOnce({
        html: CLIST_HTML,
        requestUrl: 'https://ixdzs8.com/novel/clist?bid=45121',
        transportUrl: '/api/ixdzs8/novel/clist?bid=45121',
        status: 200,
        contentType: 'text/html',
      });

    const result = await scraper.fetchNovel('https://ixdzs8.com/read/45121/p1.html');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe('https://ixdzs8.com/novel/clist?bid=45121');
    expect(result.success).toBe(true);
    const chapters = result.novel?.volumes?.[0]?.chapters ?? [];
    expect(chapters.map((c) => c.webUrl)).toEqual([
      'https://ixdzs8.com/read/45121/p1.html',
      'https://ixdzs8.com/read/45121/p2.html',
      'https://ixdzs8.com/read/45121/p3.html',
      'https://ixdzs8.com/read/45121/p4.html',
    ]);
  });

  it('falls back to inline catalog chapters when /novel/clist fails', async () => {
    vi.spyOn(PageTransport, 'fetchScraperPage')
      .mockResolvedValueOnce({
        html: BOOK_HTML,
        requestUrl: 'https://ixdzs8.com/read/45121/',
        transportUrl: '/api/ixdzs8/read/45121/',
        status: 200,
        contentType: 'text/html',
      })
      .mockRejectedValueOnce(new Error('clist unavailable'));

    const snapshot = await scraper.fetchPageSnapshot('https://ixdzs8.com/read/45121/');
    const parsed = scraper.parseNovelSnapshot(snapshot.html, 'https://ixdzs8.com/read/45121/');
    expect(parsed.info.chapters).toHaveLength(3);
  });

  it('extracts clean chapter paragraphs and strips site boilerplate', () => {
    const parsed = scraper.parseChapterSnapshot(CHAPTER_HTML);
    expect(parsed.paragraphs).toEqual([
      '今天是上班的第三十天，她表现得非常冷静。',
      '她工作的地方是市中心医院，是市内首屈一指的大医院。',
      '“雨馨，过来一下！”宋尚德叫道。',
    ]);
    expect(parsed.text).toBe(parsed.paragraphs.join('\n'));
    expect(parsed.text).not.toContain('爱下电子书');
  });

  it('throws SCRAPER_CONTENT_MISSING on empty chapter HTML and parses Chinese date formats', () => {
    expect(() => scraper.parseChapterSnapshot('<html><body></body></html>')).toThrow();
    const parsedDate = scraper.parseCatalogDate('2017-02-21 19:07');
    expect(parsedDate?.getFullYear()).toBe(2017);
    expect(parsedDate?.getMonth()).toBe(1);
    expect(parsedDate?.getDate()).toBe(21);
  });
});
