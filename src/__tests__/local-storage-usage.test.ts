import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { getDB, resetDbForTests } from 'src/utils/indexed-db';
import {
  clearAIHistory,
  clearToastHistory,
  getLocalStorageUsage,
} from 'src/services/local-storage-usage';
import type { Novel } from 'src/models/novel';
import type { ToastHistoryItem } from 'src/stores/toast-history';

describe('local-storage-usage service', () => {
  beforeEach(async () => {
    await resetDbForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('measures IndexedDB store buckets, Cache API models, and browser storage estimate', async () => {
    const db = await getDB();

    const novel: Novel = {
      id: 'book-1',
      title: 'Test Novel',
      createdAt: new Date(1_700_000_000_000),
      lastEdited: new Date(1_700_000_000_000),
      volumes: [],
    };
    await db.put('books', novel);
    await db.put('chapter-contents', {
      chapterId: 'ch-1',
      bookId: 'book-1',
      content: JSON.stringify([{ id: 'p1', text: 'Hello world '.repeat(50) }]),
      lastModified: '2026-04-01T00:00:00Z',
    });
    await db.put('memories', {
      id: 'mem-1',
      bookId: 'book-1',
      content: 'Character met in Yokohama.',
      summary: 'Yokohama intro',
      createdAt: 1_700_000_000_000,
      lastAccessedAt: 1_700_000_000_000,
    });
    await db.put('thinking-processes', {
      id: 'task-1',
      type: 'translation',
      modelName: 'gemini-flash',
      status: 'end',
      startTime: 1_700_000_000_000,
      thinkingMessage: 'Long reasoning log '.repeat(40),
    });
    await db.put('toast-history', {
      id: 'toast-1',
      severity: 'info',
      summary: 'Done',
      detail: 'Chapter translated',
      timestamp: 1_700_000_000_000,
      read: true,
    } as ToastHistoryItem);

    // Mock navigator.storage.estimate and caches
    const originalStorage = navigator.storage;
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: () => Promise.resolve({ usage: 12_345_678, quota: 1_000_000_000 }),
      },
    });
    const fakeResponse = new Response('model-bytes', {
      headers: { 'content-length': '2048' },
    });
    vi.stubGlobal('caches', {
      keys: () => Promise.resolve(['transformers-cache']),
      open: () =>
        Promise.resolve({
          keys: () => Promise.resolve([new Request('https://example.com/model.onnx')]),
          match: () => Promise.resolve(fakeResponse),
        }),
    });

    try {
      const report = await getLocalStorageUsage();
      expect(report.browserUsageBytes).toBe(12_345_678);
      expect(report.browserQuotaBytes).toBe(1_000_000_000);
      expect(report.booksAndChapters.count).toBe(2);
      expect(report.booksAndChapters.bytes).toBeGreaterThan(500);
      expect(report.memoriesAndIndexes.count).toBe(1);
      expect(report.memoriesAndIndexes.bytes).toBeGreaterThan(50);
      expect(report.aiHistoryAndLogs.count).toBe(2);
      expect(report.aiHistoryAndLogs.bytes).toBeGreaterThan(500);
      expect(report.cachedModels.count).toBe(1);
      expect(report.cachedModels.bytes).toBe(2048);
      expect(report.measuredTotalBytes).toBe(
        report.booksAndChapters.bytes +
          report.memoriesAndIndexes.bytes +
          report.aiHistoryAndLogs.bytes +
          report.cachedModels.bytes,
      );
    } finally {
      Object.defineProperty(navigator, 'storage', {
        configurable: true,
        value: originalStorage,
      });
      vi.unstubAllGlobals();
    }
  });

  it('clears AI history and toast history without touching books or chapters', async () => {
    const db = await getDB();
    await db.put('books', {
      id: 'book-keep',
      title: 'Keep Me',
      createdAt: new Date(1_700_000_000_000),
      lastEdited: new Date(1_700_000_000_000),
      volumes: [],
    });
    await db.put('chapter-contents', {
      chapterId: 'ch-keep',
      bookId: 'book-keep',
      content: '[]',
      lastModified: '2026-04-01T00:00:00Z',
    });
    await db.put('thinking-processes', {
      id: 'tp-1',
      type: 'translation',
      modelName: 'gemini-flash',
      status: 'end',
      startTime: 1_700_000_000_000,
    });
    await db.put('toast-history', {
      id: 'th-1',
      severity: 'success',
      summary: 'OK',
      timestamp: 1_700_000_000_000,
      read: true,
    } as ToastHistoryItem);

    expect(await clearAIHistory()).toBe(1);
    expect(await clearToastHistory()).toBe(1);

    // Books & chapters remain untouched; AI history & toasts are empty
    expect(await db.count('books')).toBe(1);
    expect(await db.count('chapter-contents')).toBe(1);
    expect(await db.count('thinking-processes')).toBe(0);
    expect(await db.count('toast-history')).toBe(0);
  });
});
