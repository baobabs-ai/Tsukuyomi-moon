import type { NovelScraper } from 'src/services/scraper/types';
import {
  SyosetuScraper,
  KakuyomuScraper,
  NcodeSyosetuScraper,
  Novel18SyosetuScraper,
  Ixdzs8Scraper,
  Xs8Scraper,
} from './scrapers';

/**
 * 爬虫服务工厂
 * 根据 URL 自动选择对应的爬虫服务
 *
 * 支持的网站：
 * - syosetu.org (ハーメルン) -> 自定义 SyosetuScraper
 * - kakuyomu.jp (カクヨム) -> 自定义 KakuyomuScraper
 * - ncode.syosetu.com (小説家になろう) -> NcodeSyosetuScraper
 * - novel18.syosetu.com (小説家になろう R18) -> Novel18SyosetuScraper
 * - ixdzs8.com (爱下电子书) -> Ixdzs8Scraper
 * - www.xs8.cn (言情小说吧) -> Xs8Scraper
 */
export class NovelScraperFactory {
  private static syosetuScraper: NovelScraper = new SyosetuScraper();
  private static kakuyomuScraper: NovelScraper = new KakuyomuScraper();
  private static ncodeSyosetuScraper: NovelScraper = new NcodeSyosetuScraper();
  private static novel18SyosetuScraper: NovelScraper = new Novel18SyosetuScraper();
  private static ixdzs8Scraper: NovelScraper = new Ixdzs8Scraper();
  private static xs8Scraper: NovelScraper = new Xs8Scraper();

  /**
   * 按主机名匹配（不是 URL 子串），避免 `evil.com/?r=syosetu.org` 或
   * `syosetu.org.attacker.com` 这样的绕过 —— CodeQL JS "incomplete URL
   * substring sanitization" 专门检查这种模式。
   */
  private static hostMatches(url: string, host: string): boolean {
    try {
      const parsed = new URL(url);
      return parsed.hostname === host || parsed.hostname.endsWith(`.${host}`);
    } catch {
      return false;
    }
  }

  /**
   * 根据 URL 获取对应的爬虫服务
   * @param url 小说 URL
   * @returns 爬虫服务实例，如果找不到则返回 null
   */
  static getScraper(url: string): NovelScraper | null {
    if (this.hostMatches(url, 'kakuyomu.jp')) {
      return this.kakuyomuScraper.isValidUrl(url) ? this.kakuyomuScraper : null;
    }
    if (this.hostMatches(url, 'novel18.syosetu.com')) {
      return this.novel18SyosetuScraper.isValidUrl(url) ? this.novel18SyosetuScraper : null;
    }
    if (this.hostMatches(url, 'ncode.syosetu.com')) {
      return this.ncodeSyosetuScraper.isValidUrl(url) ? this.ncodeSyosetuScraper : null;
    }
    // Syosetu.org (注意：这是不同的网站)
    if (this.hostMatches(url, 'syosetu.org')) {
      return this.syosetuScraper.isValidUrl(url) ? this.syosetuScraper : null;
    }
    if (this.hostMatches(url, 'ixdzs8.com')) {
      return this.ixdzs8Scraper.isValidUrl(url) ? this.ixdzs8Scraper : null;
    }
    if (this.hostMatches(url, 'xs8.cn')) {
      return this.xs8Scraper.isValidUrl(url) ? this.xs8Scraper : null;
    }
    return null;
  }

  /**
   * 验证 URL 是否被任何爬虫服务支持
   * @param url 要验证的 URL
   * @returns 是否支持
   */
  static isValidUrl(url: string): boolean {
    return this.getScraper(url) !== null;
  }

  /**
   * 获取支持的网站名称列表
   * @returns 支持的网站名称数组
   */
  static getSupportedSites(): string[] {
    return [
      'syosetu.org',
      'kakuyomu.jp',
      'ncode.syosetu.com',
      'novel18.syosetu.com',
      'ixdzs8.com',
      'www.xs8.cn',
    ];
  }

  /**
   * 获取支持的网站名称字符串（用于显示）
   * @returns 支持的网站名称字符串
   */
  static getSupportedSitesText(): string {
    return this.getSupportedSites().join('、');
  }
}
