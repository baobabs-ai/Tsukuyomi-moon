import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import PrimeVue from 'primevue/config';
import messages from '../i18n';
import type { Chapter, Novel } from 'src/models/novel';
import {
  PublishService,
  buildChapterPublishPayload,
  compressCoverToWebP,
  slugifyNovelTitle,
} from 'src/services/publish-service';
import { ChapterContentService } from 'src/services/chapter-content-service';
import PublishNovelDialog from 'src/components/admin/PublishNovelDialog.vue';

const toastMock = { add: vi.fn() };
vi.mock('src/composables/useToastHistory', () => ({
  useToastWithHistory: () => toastMock,
}));

function makeBook(): Novel {
  const ch1: Chapter = {
    id: 'ch-1',
    title: {
      original: '第一章 初遇',
      translation: { id: 't-ch1', translation: 'Chapter 1: First Meeting', aiModelId: 'm1' },
    },
    content: [
      {
        id: 'p-1',
        text: '窗外下着细雨。',
        selectedTranslationId: 'tr-1',
        translations: [{ id: 'tr-1', translation: 'A fine rain fell outside.', aiModelId: 'm1' }],
      },
      {
        id: 'p-2',
        text: '他推开了门。',
        selectedTranslationId: 'tr-2',
        translations: [{ id: 'tr-2', translation: 'He pushed open the door.', aiModelId: 'm1' }],
      },
    ],
    lastEdited: new Date('2026-01-01T00:00:00Z'),
    lastUpdated: new Date('2026-01-01T00:00:00Z'),
    createdAt: new Date('2026-01-01T00:00:00Z'),
  };
  const ch2: Chapter = {
    id: 'ch-2',
    title: {
      original: '第二章 黎明',
      translation: { id: 't-ch2', translation: 'Chapter 2: Dawn', aiModelId: 'm1' },
    },
    content: [
      {
        id: 'p-3',
        text: '天亮了。',
        selectedTranslationId: 'tr-3',
        translations: [{ id: 'tr-3', translation: 'Day broke.', aiModelId: 'm1' }],
      },
      {
        id: 'p-4',
        text: '路还很长。',
        selectedTranslationId: '',
        translations: [],
      },
    ],
    lastEdited: new Date('2026-01-02T00:00:00Z'),
    lastUpdated: new Date('2026-01-02T00:00:00Z'),
    createdAt: new Date('2026-01-02T00:00:00Z'),
  };
  return {
    id: 'book-1',
    title: 'Moonlit Tavern Chronicles!',
    author: 'Lin Wei',
    description: 'A cozy fantasy tale of a lantern-lit tavern.',
    tags: ['Fantasy', 'Slice of Life'],
    targetLanguage: 'en-US',
    volumes: [
      {
        id: 'vol-1',
        title: {
          original: '第一卷',
          translation: { id: 'tv-1', translation: 'Volume 1', aiModelId: 'm1' },
        },
        chapters: [ch1, ch2],
      },
    ],
    lastEdited: new Date('2026-01-02T00:00:00Z'),
    createdAt: new Date('2026-01-01T00:00:00Z'),
  };
}

let app: App | undefined;

async function flush() {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

describe('PublishService & PublishNovelDialog (Admin-only saltstories publisher)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    toastMock.add.mockClear();
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
  });

  afterEach(() => {
    app?.unmount();
    app = undefined;
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('slugifies novel titles cleanly into strict lowercase hyphenated slugs', () => {
    expect(slugifyNovelTitle('Moonlit Tavern Chronicles!')).toBe('moonlit-tavern-chronicles');
    expect(slugifyNovelTitle('  The  Fox & the   Moon — Vol. 2 ')).toBe('the-fox-the-moon-vol-2');
    expect(slugifyNovelTitle('纯中文标题')).toBe('novel');
    expect(slugifyNovelTitle('a'.repeat(120)).length).toBeLessThanOrEqual(80);
  });

  it('builds chapter Markdown payloads and computes exact translation completeness', () => {
    const book = makeBook();
    const ch1 = book.volumes![0]!.chapters![0]!;
    const ch2 = book.volumes![0]!.chapters![1]!;

    const built1 = buildChapterPublishPayload(ch1, 1, book, 'Volume 1');
    expect(built1.chapterNumber).toBe(1);
    expect(built1.title).toBe('Chapter 1: First Meeting');
    expect(built1.originalTitle).toBe('第一章 初遇');
    expect(built1.volume).toBe('Volume 1');
    expect(built1.completenessPercent).toBe(100);
    expect(built1.translatedMarkdown).toBe('A fine rain fell outside.\n\nHe pushed open the door.');
    expect(built1.originalMarkdown).toBe('窗外下着细雨。\n\n他推开了门。');

    const built2 = buildChapterPublishPayload(ch2, 2, book, 'Volume 1');
    expect(built2.completenessPercent).toBe(50);
    expect(built2.translatedMarkdown).toBe('Day broke.');
  });

  it('calls GET /api/admin/publish/status/:bookId and POST /api/admin/publish/novel with credentials', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            configured: true,
            targetRepo: 'baobabs-ai/saltstories',
            baseBranch: 'main',
            record: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            slug: 'moonlit-tavern-chronicles',
            prNumber: 42,
            prUrl: 'https://github.com/baobabs-ai/saltstories/pull/42',
            branchName: 'publish/novel-moonlit-tavern-chronicles-123',
            filesCreated: [
              'content/en/novels/moonlit-tavern-chronicles/_index.md',
              'content/en/novels/moonlit-tavern-chronicles/chapter-001.md',
            ],
            publishedChapterIds: ['ch-1'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const status = await PublishService.getStatus('book-1');
    expect(status.configured).toBe(true);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('/api/admin/publish/status/book-1');
    expect(fetchSpy.mock.calls[0]?.[1]?.credentials).toBe('include');

    const result = await PublishService.publishNovel({
      bookId: 'book-1',
      slug: 'moonlit-tavern-chronicles',
      title: 'Moonlit Tavern Chronicles',
      author: 'Lin Wei',
      originalLang: 'zh',
      status: 'ongoing',
      description: 'A cozy fantasy tale.',
      chapters: [
        {
          id: 'ch-1',
          chapterNumber: 1,
          title: 'Chapter 1',
          translatedMarkdown: 'Hello world.',
        },
      ],
    });
    expect(result.prNumber).toBe(42);
    expect(result.prUrl).toBe('https://github.com/baobabs-ai/saltstories/pull/42');
  });

  it('loads status on open, auto-selects 100% translated chapters, submits PR, and renders clickable PR link', async () => {
    const book = makeBook();
    vi.spyOn(ChapterContentService, 'loadChapterContentsBatch').mockResolvedValue(new Map());
    vi.spyOn(PublishService, 'getStatus').mockResolvedValue({
      configured: true,
      targetRepo: 'baobabs-ai/saltstories',
      baseBranch: 'main',
      record: {
        bookId: 'book-1',
        slug: 'saved-moonlit-slug',
        repo: 'baobabs-ai/saltstories',
        lastPrNumber: 12,
        lastPrUrl: 'https://github.com/baobabs-ai/saltstories/pull/12',
        publishedChapterIds: ['ch-1'],
        lastPublishedAt: 1_750_000_000_000,
        updatedAt: 1_750_000_000_000,
      },
    });
    const publishSpy = vi.spyOn(PublishService, 'publishNovel').mockResolvedValue({
      ok: true,
      slug: 'saved-moonlit-slug',
      prNumber: 42,
      prUrl: 'https://github.com/baobabs-ai/saltstories/pull/42',
      branchName: 'publish/novel-saved-moonlit-slug-999',
      filesCreated: [
        'content/en/novels/saved-moonlit-slug/_index.md',
        'content/en/novels/saved-moonlit-slug/chapter-001.md',
      ],
      publishedChapterIds: ['ch-1'],
    });

    app = createApp({
      setup: () => () => h(PublishNovelDialog, { visible: true, book }),
    });
    app
      .use(createPinia())
      .use(createI18n({ legacy: false, locale: 'en-US', messages }))
      .use(PrimeVue)
      .mount(document.body.appendChild(document.createElement('div')));
    await flush();

    const slugInput = document.querySelector<HTMLInputElement>('#publish-novel-slug');
    expect(slugInput?.value).toBe('saved-moonlit-slug');

    const submitBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Create Publish PR'),
    );
    expect(submitBtn).toBeTruthy();
    submitBtn!.click();
    await flush();

    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy.mock.calls[0]?.[0]?.slug).toBe('saved-moonlit-slug');
    expect(publishSpy.mock.calls[0]?.[0]?.chapters.map((c) => c.id)).toEqual(['ch-1']);

    const prLink = document.querySelector<HTMLAnchorElement>(
      'a[href="https://github.com/baobabs-ai/saltstories/pull/42"]',
    );
    expect(prLink).not.toBeNull();
  });

  it('disables submission and shows notice when GitHub publishing is unconfigured on server', async () => {
    const book = makeBook();
    vi.spyOn(ChapterContentService, 'loadChapterContentsBatch').mockResolvedValue(new Map());
    vi.spyOn(PublishService, 'getStatus').mockResolvedValue({
      configured: false,
      targetRepo: 'baobabs-ai/saltstories',
      baseBranch: 'main',
      record: null,
    });

    app = createApp({
      setup: () => () => h(PublishNovelDialog, { visible: true, book }),
    });
    app
      .use(createPinia())
      .use(createI18n({ legacy: false, locale: 'en-US', messages }))
      .use(PrimeVue)
      .mount(document.body.appendChild(document.createElement('div')));
    await flush();

    expect(document.body.textContent).toContain('GITHUB_PUBLISH_TOKEN');
    const submitBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Create Publish PR'),
    );
    expect(submitBtn?.disabled).toBe(true);
  });

  it('compresses cover images within 600x900 bounds and handles load errors gracefully', async () => {
    expect(await compressCoverToWebP('')).toBeNull();

    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation((mime) =>
      mime === 'image/webp'
        ? 'data:image/webp;base64,UklGRh4AAABXRUJQ'
        : 'data:image/jpeg;base64,/9j/4AAQ',
    );
    class FakeImage {
      naturalWidth = 1200;
      naturalHeight = 1800;
      crossOrigin = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(val: string) {
        queueMicrotask(() => {
          if (val.includes('broken')) this.onerror?.();
          else this.onload?.();
        });
      }
    }
    vi.stubGlobal('Image', FakeImage);

    const compressed = await compressCoverToWebP('https://example.com/cover.jpg');
    expect(compressed).not.toBeNull();
    expect(compressed?.mimeType).toBe('image/webp');
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 600, 900);

    expect(await compressCoverToWebP('https://example.com/broken.jpg')).toBeNull();
  });

  it('preserves originalTitle from book.title when admin edits title to English for bilingual publishing', async () => {
    const book = { ...makeBook(), title: '月夜酒馆' };
    vi.spyOn(ChapterContentService, 'loadChapterContentsBatch').mockResolvedValue(new Map());
    vi.spyOn(PublishService, 'getStatus').mockResolvedValue({
      configured: true,
      targetRepo: 'baobabs-ai/saltstories',
      baseBranch: 'main',
      record: null,
    });
    const publishSpy = vi.spyOn(PublishService, 'publishNovel').mockResolvedValue({
      ok: true,
      slug: 'moonlit-tavern',
      prNumber: 77,
      prUrl: 'https://github.com/baobabs-ai/saltstories/pull/77',
      branchName: 'publish/novel-moonlit-tavern-1',
      filesCreated: ['content/en/novels/moonlit-tavern/_index.md'],
      publishedChapterIds: ['ch-1'],
    });

    app = createApp({
      setup: () => () => h(PublishNovelDialog, { visible: true, book }),
    });
    app
      .use(createPinia())
      .use(createI18n({ legacy: false, locale: 'en-US', messages }))
      .use(PrimeVue)
      .mount(document.body.appendChild(document.createElement('div')));
    await flush();

    const titleInput = document.querySelector<HTMLInputElement>('#publish-novel-title')!;
    titleInput.value = 'Moonlit Tavern';
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();

    const submitBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Create Publish PR'),
    );
    submitBtn!.click();
    await flush();

    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy.mock.calls[0]?.[0]).toMatchObject({
      title: 'Moonlit Tavern',
      originalTitle: '月夜酒馆',
      slug: 'moonlit-tavern',
    });
  });
});
