import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import './setup';
import { SyncDataService } from 'src/services/sync-data-service';
import { useBooksStore } from 'src/stores/books';
import { useCoverHistoryStore } from 'src/stores/cover-history';
import { useSettingsStore } from 'src/stores/settings';
import { MAX_CLOUD_INLINE_COVER_BYTES } from 'src/utils/sync-strip';
import type { Novel } from 'src/models/novel';

const HUGE_INLINE_COVER = `data:image/png;base64,${'A'.repeat(MAX_CLOUD_INLINE_COVER_BYTES + 256)}`;
const HTTPS_COVER_OLD = 'https://cdn.example.com/old-cover.jpg';
const HTTPS_COVER_REMOTE = 'https://cdn.example.com/remote-cover.jpg';

function makeNovel(id: string, title: string, lastEditedMs: number, coverUrl?: string): Novel {
  return {
    id,
    title,
    targetLanguage: 'en-US',
    createdAt: new Date(1_700_000_000_000),
    lastEdited: new Date(lastEditedMs),
    volumes: [],
    ...(coverUrl ? { cover: { url: coverUrl } } : {}),
  };
}

describe('Cloud Sync local-only >64 KiB inline base64 cover preservation on download', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    localStorage.clear();
    const settingsStore = useSettingsStore();
    await settingsStore.loadSettings();
    await settingsStore.updateCloudSync({
      enabled: true,
      syncParams: { userId: 'u-1', email: 'u@example.com' },
      lastSyncTime: 1_700_000_500_000,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('preserves local-only >64 KiB inline base64 covers in coverHistory while propagating remote HTTPS cover deletions', async () => {
    const coverHistoryStore = useCoverHistoryStore();
    await coverHistoryStore.upsertCovers([
      {
        id: 'cover-huge-local',
        url: HUGE_INLINE_COVER,
        addedAt: new Date(1_700_000_100_000),
      },
      {
        id: 'cover-https-deleted-remotely',
        url: HTTPS_COVER_OLD,
        addedAt: new Date(1_700_000_100_000),
      },
    ]);

    const failed = await SyncDataService.applyPartialRemoteData({
      'cover-history': {
        kind: 'cover-history',
        value: [
          {
            id: 'cover-https-remote',
            url: HTTPS_COVER_REMOTE,
            addedAt: new Date(1_700_000_600_000),
          },
        ],
      },
    });

    expect(failed).toEqual([]);
    const urls = coverHistoryStore.covers.map((c) => c.url);
    expect(urls).toContain(HUGE_INLINE_COVER);
    expect(urls).toContain(HTTPS_COVER_REMOTE);
    expect(urls).not.toContain(HTTPS_COVER_OLD);
  });

  it('preserves local >64 KiB inline base64 novel.cover when a newer remote novel has cover: undefined due to cloud stripping', async () => {
    const booksStore = useBooksStore();
    const localBook = makeNovel('book-1', 'Local Title', 1_700_000_100_000, HUGE_INLINE_COVER);
    await booksStore.addBook(localBook);

    const newerRemoteStripped = makeNovel('book-1', 'Updated Remote Title', 1_700_000_900_000);
    const failed = await SyncDataService.applyPartialRemoteData({
      'novel:book-1': { kind: 'novel', value: newerRemoteStripped },
    });

    expect(failed).toEqual([]);
    const updated = booksStore.books.find((b) => b.id === 'book-1');
    expect(updated?.title).toBe('Updated Remote Title');
    expect(updated?.cover?.url).toBe(HUGE_INLINE_COVER);
  });

  it('allows a newer remote HTTPS cover to replace a local >64 KiB cover, and propagates remote deletion of an HTTPS cover', async () => {
    const localWithHuge = makeNovel('book-a', 'A', 1_700_000_100_000, HUGE_INLINE_COVER);
    const remoteWithHttps = makeNovel('book-a', 'A2', 1_700_000_900_000, HTTPS_COVER_REMOTE);
    const mergedReplaced = await SyncDataService.mergeNovelWithLocalContent(
      remoteWithHttps,
      localWithHuge,
      1_700_000_500_000,
    );
    expect(mergedReplaced.cover?.url).toBe(HTTPS_COVER_REMOTE);

    const localWithHttps = makeNovel('book-b', 'B', 1_700_000_100_000, HTTPS_COVER_OLD);
    const remoteRemovedCover = makeNovel('book-b', 'B2', 1_700_000_900_000);
    const mergedRemoved = await SyncDataService.mergeNovelWithLocalContent(
      remoteRemovedCover,
      localWithHttps,
      1_700_000_500_000,
    );
    expect(mergedRemoved.cover).toBeUndefined();
  });
});
