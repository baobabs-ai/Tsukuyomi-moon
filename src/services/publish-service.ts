import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import { getChapterDisplayTitle } from 'src/utils/novel-utils';
import { getSelectedParagraphTranslationText } from 'src/utils/translation-utils';
import { parseJsonResponseSafe } from 'src/utils/http-json';

export type PublishOriginalLang = 'zh' | 'ja' | 'ko' | 'en' | 'other';
export type PublishNovelStatus = 'ongoing' | 'completed';
export type PublishCoverMime = 'image/webp' | 'image/jpeg' | 'image/png';

export type PublishedNovelRecordDto = {
  readonly bookId: string;
  readonly slug: string;
  readonly repo: string;
  readonly lastPrNumber: number | null;
  readonly lastPrUrl: string | null;
  readonly publishedChapterIds: readonly string[];
  readonly lastPublishedAt: number;
  readonly updatedAt: number;
};

export type PublishStatusResponse = {
  readonly configured: boolean;
  readonly targetRepo: string;
  readonly baseBranch: string;
  readonly record: PublishedNovelRecordDto | null;
};

export type PublishCoverPayload = {
  readonly mimeType: PublishCoverMime;
  readonly base64: string;
};

export type PublishChapterRequest = {
  readonly id: string;
  readonly chapterNumber: number;
  readonly title: string;
  readonly translatedTitle?: string;
  readonly originalTitle?: string;
  readonly volume?: string;
  readonly description?: string;
  readonly translatedMarkdown: string;
  readonly originalMarkdown?: string;
};

export type PublishNovelRequest = {
  readonly bookId: string;
  readonly slug: string;
  readonly title: string;
  readonly originalTitle?: string;
  readonly author: string;
  readonly translator?: string;
  readonly originalLang: PublishOriginalLang;
  readonly status: PublishNovelStatus;
  readonly genres?: readonly string[];
  readonly tags?: readonly string[];
  readonly description: string;
  readonly featured?: boolean;
  readonly includeBilingualZh?: boolean;
  readonly cover?: PublishCoverPayload | null;
  readonly chapters: readonly PublishChapterRequest[];
};

export type PublishNovelResponse = {
  readonly ok: boolean;
  readonly slug: string;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly branchName: string;
  readonly filesCreated: readonly string[];
  readonly publishedChapterIds: readonly string[];
};

export type PreparedChapterPublishItem = PublishChapterRequest & {
  readonly totalParagraphs: number;
  readonly translatedParagraphs: number;
  readonly completenessPercent: number;
};

const MAX_COVER_WIDTH = 600;
const MAX_COVER_HEIGHT = 900;
const MAX_COVER_BYTES = 512 * 1024;
const SLUG_VALID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isValidNovelSlug(slug: string): boolean {
  return slug.length >= 1 && slug.length <= 80 && SLUG_VALID_RE.test(slug);
}

/**
 * Converts a book title into a strict `^[a-z0-9]+(?:-[a-z0-9]+)*$` URL slug (<= 80 chars).
 * Falls back to `'novel'` if the title contains no ASCII alphanumeric characters.
 */
export function slugifyNovelTitle(title: string): string {
  const ascii = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
  return ascii || 'novel';
}

function extractRawChapterTitle(chapter: Chapter): string {
  if (typeof chapter.title === 'string') return chapter.title.trim();
  return chapter.title?.original?.trim() || '';
}

function extractTranslatedChapterTitle(chapter: Chapter, book?: Novel): string {
  const original = extractRawChapterTitle(chapter);
  const display = getChapterDisplayTitle(chapter, book, book?.targetLanguage ?? 'en-US').trim();
  if (display && display !== original) return display;
  if (typeof chapter.title !== 'string' && chapter.title?.translation?.translation?.trim()) {
    return chapter.title.translation.translation.trim();
  }
  return display || original;
}

function extractParagraphTranslation(paragraph: Paragraph, chapter: Chapter, book?: Novel): string {
  const localized = getSelectedParagraphTranslationText(paragraph, book, chapter).trim();
  if (localized) return localized;
  if (paragraph.selectedTranslationId) {
    const fallback = paragraph.translations.find((tr) => tr.id === paragraph.selectedTranslationId);
    if (fallback?.translation?.trim()) return fallback.translation.trim();
  }
  return '';
}

export function buildChapterPublishPayload(
  chapter: Chapter,
  chapterNumber: number,
  book?: Novel,
  volumeTitle?: string,
  paragraphsOverride?: readonly Paragraph[],
): PreparedChapterPublishItem {
  const paragraphs = paragraphsOverride ?? chapter.content ?? [];
  const translatedChunks: string[] = [];
  const originalChunks: string[] = [];
  let nonEmptyCount = 0;
  let translatedCount = 0;

  for (const p of paragraphs) {
    const original = (p.text ?? '').trim();
    const translated = extractParagraphTranslation(p, chapter, book);
    if (!original && !translated) continue;
    nonEmptyCount += 1;
    if (original) originalChunks.push(original);
    if (translated) {
      translatedCount += 1;
      translatedChunks.push(translated);
    }
  }

  const completenessPercent =
    nonEmptyCount === 0 ? 0 : Math.round((translatedCount / nonEmptyCount) * 100);
  const originalTitle = extractRawChapterTitle(chapter);
  const translatedTitle = extractTranslatedChapterTitle(chapter, book);
  const translatedMarkdown = translatedChunks.join('\n\n');
  const originalMarkdown = originalChunks.join('\n\n');

  return {
    id: chapter.id,
    chapterNumber,
    title: translatedTitle || `Chapter ${chapterNumber}`,
    ...(translatedTitle ? { translatedTitle } : {}),
    ...(originalTitle ? { originalTitle } : {}),
    ...(volumeTitle?.trim() ? { volume: volumeTitle.trim() } : {}),
    translatedMarkdown,
    ...(originalMarkdown ? { originalMarkdown } : {}),
    totalParagraphs: nonEmptyCount,
    translatedParagraphs: translatedCount,
    completenessPercent,
  };
}

function decodeDataUrlPayload(
  dataUrl: string,
): { mimeType: PublishCoverMime; base64: string; bytes: number } | null {
  const match = /^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) return null;
  const mimeType = match[1] as PublishCoverMime;
  const base64 = match[2]!;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const bytes = Math.floor((base64.length * 3) / 4) - padding;
  return { mimeType, base64, bytes };
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (!src.startsWith('data:') && !src.startsWith('blob:')) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Image load failed'));
    img.src = src;
  });
}

function computeScaledDimensions(
  naturalWidth: number,
  naturalHeight: number,
): { width: number; height: number } | null {
  if (naturalWidth <= 0 || naturalHeight <= 0) return null;
  const scale = Math.min(1, MAX_COVER_WIDTH / naturalWidth, MAX_COVER_HEIGHT / naturalHeight);
  return {
    width: Math.max(1, Math.round(naturalWidth * scale)),
    height: Math.max(1, Math.round(naturalHeight * scale)),
  };
}

function encodeCanvasWithinLimit(
  canvas: HTMLCanvasElement,
): (PublishCoverPayload & { byteLength: number }) | null {
  const qualities = [0.85, 0.72, 0.58];
  const formats: PublishCoverMime[] = ['image/webp', 'image/jpeg'];
  for (const mime of formats) {
    for (const quality of qualities) {
      const decoded = decodeDataUrlPayload(canvas.toDataURL(mime, quality));
      if (decoded && decoded.mimeType === mime && decoded.bytes <= MAX_COVER_BYTES) {
        return {
          mimeType: decoded.mimeType,
          base64: decoded.base64,
          byteLength: decoded.bytes,
        };
      }
    }
  }
  return null;
}

/**
 * Scales an image to fit within 600x900 (preserving aspect ratio) and encodes as WebP (quality 0.85,
 * with JPEG fallback) guaranteed <= 512 KiB. Returns `null` gracefully if cross-origin canvas taint
 * or browser environment prevents extraction.
 */
export async function compressCoverToWebP(
  sourceUrl: string,
): Promise<(PublishCoverPayload & { byteLength: number }) | null> {
  if (!sourceUrl?.trim() || typeof document === 'undefined') return null;
  try {
    const img = await loadImageElement(sourceUrl);
    const dims = computeScaledDimensions(
      img.naturalWidth || img.width,
      img.naturalHeight || img.height,
    );
    if (!dims) return null;
    const canvas = document.createElement('canvas');
    canvas.width = dims.width;
    canvas.height = dims.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, dims.width, dims.height);
    return encodeCanvasWithinLimit(canvas);
  } catch {
    return null;
  }
}

export function buildIndexPreviewMarkdown(input: {
  title: string;
  slug: string;
  author: string;
  translator: string;
  originalLang: PublishOriginalLang;
  status: PublishNovelStatus;
  genres: readonly string[];
  tags: readonly string[];
  description: string;
  featured: boolean;
  coverMime?: PublishCoverMime | null;
}): string {
  const lines = [
    '---',
    `title: ${JSON.stringify(input.title)}`,
    `slug: ${JSON.stringify(input.slug)}`,
    `translationKey: ${JSON.stringify(`novel-${input.slug}`)}`,
    `author: ${JSON.stringify(input.author)}`,
    `translator: ${JSON.stringify(input.translator || 'Salted Fish Stories')}`,
    `originalLang: ${JSON.stringify(input.originalLang)}`,
    `status: ${JSON.stringify(input.status)}`,
    `genres: ${JSON.stringify(input.genres)}`,
    `tags: ${JSON.stringify(input.tags)}`,
  ];
  if (input.coverMime) {
    const ext =
      input.coverMime === 'image/png' ? 'png' : input.coverMime === 'image/jpeg' ? 'jpg' : 'webp';
    lines.push(`cover: ${JSON.stringify(`/images/novels/${input.slug}/cover.${ext}`)}`);
  }
  lines.push(
    `description: ${JSON.stringify(input.description)}`,
    `featured: ${input.featured ? 'true' : 'false'}`,
    '---',
    '',
    input.description,
  );
  return lines.join('\n');
}

export class PublishService {
  static async getStatus(bookId: string): Promise<PublishStatusResponse> {
    const response = await fetch(`/api/admin/publish/status/${encodeURIComponent(bookId)}`, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    const data = await parseJsonResponseSafe<
      PublishStatusResponse & { error?: string; message?: string }
    >(response);
    if (!response.ok || !data) {
      throw new Error(data?.message || data?.error || `Publish status failed (${response.status})`);
    }
    return data;
  }

  static async publishNovel(payload: PublishNovelRequest): Promise<PublishNovelResponse> {
    const response = await fetch('/api/admin/publish/novel', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const data = await parseJsonResponseSafe<
      PublishNovelResponse & { error?: string; message?: string }
    >(response);
    if (!response.ok || !data?.ok) {
      throw new Error(data?.message || data?.error || `Publish failed (${response.status})`);
    }
    return data;
  }
}
