// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleWorkerRequest } from '../index';
import type { PublishNovelResponse, PublishStatusResponse, WorkerEnv } from '../types';
import { apiRequest, createTestEnv, extractSessionCookie } from './harness';

interface RecordedGitHubCall {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
}

describe('Wave 2 PR 2.4 Admin Novel Publisher (/api/admin/publish/*)', () => {
  let sqlite: DatabaseSync;
  let env: WorkerEnv;

  beforeEach(() => {
    ({ sqlite, env } = createTestEnv());
    env.ADMIN_EMAILS = 'owner@saltedfishstories.com';
    env.GITHUB_PUBLISH_TOKEN = 'github_pat_test_publish_token';
    env.GITHUB_API_BASE_URL = 'https://api.github.test';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sqlite.close();
  });

  async function registerRegularUser(email = 'reader@example.com') {
    const res = await handleWorkerRequest(
      apiRequest('/api/auth/register', {
        method: 'POST',
        body: { email, password: 'StrongPassword123!' },
      }),
      env,
    );
    expect(res.status).toBe(201);
    const json = (await res.json()) as { user: { id: string } };
    return { cookie: extractSessionCookie(res), userId: json.user.id };
  }

  async function signInAdmin() {
    const regular = await registerRegularUser('admin-via-id@example.com');
    env.ADMIN_USER_IDS = regular.userId;
    return regular;
  }

  function mockGitHubGitDataApi(prNumber = 42) {
    const calls: RecordedGitHubCall[] = [];
    const blobsBySha = new Map<string, { content: string; encoding: string }>();
    let blobSeq = 0;

    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const rawBody = typeof init?.body === 'string' ? init.body : null;
      const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
      calls.push({ method, url, body: parsedBody });

      // Assert proper GitHub auth & API version headers on every request
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer github_pat_test_publish_token');
      expect(headers.get('x-github-api-version')).toBe('2022-11-28');
      expect(headers.get('accept')).toBe('application/vnd.github+json');

      if (method === 'GET' && url.endsWith('/git/ref/heads/main')) {
        return Promise.resolve(
          new Response(JSON.stringify({ object: { sha: 'sha_base_commit_1' } }), { status: 200 }),
        );
      }
      if (method === 'GET' && url.endsWith('/git/commits/sha_base_commit_1')) {
        return Promise.resolve(
          new Response(JSON.stringify({ tree: { sha: 'sha_base_tree_1' } }), { status: 200 }),
        );
      }
      if (method === 'POST' && url.endsWith('/git/blobs')) {
        const sha = `sha_blob_${++blobSeq}`;
        blobsBySha.set(sha, {
          content: typeof parsedBody?.content === 'string' ? parsedBody.content : '',
          encoding: typeof parsedBody?.encoding === 'string' ? parsedBody.encoding : 'utf-8',
        });
        return Promise.resolve(new Response(JSON.stringify({ sha }), { status: 201 }));
      }
      if (method === 'POST' && url.endsWith('/git/trees')) {
        return Promise.resolve(
          new Response(JSON.stringify({ sha: 'sha_new_tree_1' }), { status: 201 }),
        );
      }
      if (method === 'POST' && url.endsWith('/git/commits')) {
        return Promise.resolve(
          new Response(JSON.stringify({ sha: 'sha_new_commit_1' }), { status: 201 }),
        );
      }
      if (method === 'POST' && url.endsWith('/git/refs')) {
        return Promise.resolve(
          new Response(JSON.stringify({ ref: parsedBody?.ref }), { status: 201 }),
        );
      }
      if (method === 'POST' && url.endsWith('/pulls')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              number: prNumber,
              html_url: `https://github.com/baobabs-ai/saltstories/pull/${prNumber}`,
            }),
            { status: 201 },
          ),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ message: `Unexpected URL ${method} ${url}` }), {
          status: 404,
        }),
      );
    });

    return { calls, blobsBySha, spy };
  }

  function validPublishPayload(overrides: Record<string, unknown> = {}) {
    return {
      bookId: 'book-uuid-1',
      slug: 'clockwork-sea',
      title: 'The Clockwork Sea: "Part 1"\n---injected',
      originalTitle: '发条之海',
      author: 'Lin Mo',
      translator: 'Salted Mermaid',
      originalLang: 'zh',
      status: 'ongoing',
      genres: ['Fantasy', 'Mystery'],
      tags: ['fantasy', 'mystery'],
      description: 'A cartographer maps an ocean whose tides run on brass gears.',
      featured: true,
      includeBilingualZh: true,
      cover: {
        mimeType: 'image/webp',
        base64: Buffer.from('RIFF\x00\x00\x00\x00WEBP').toString('base64'),
      },
      chapters: [
        {
          id: 'ch-1',
          chapterNumber: 1,
          title: 'Chapter 1: Brass Harbor',
          originalTitle: '第一章：黄铜港',
          volume: 'Volume 1',
          description: 'The harbor bells chime thirteen.',
          translatedMarkdown: 'Opening prose of chapter one.\n\nSecond paragraph.',
          originalMarkdown: '第一章正文。',
        },
        {
          id: 'ch-2',
          chapterNumber: 2,
          title: 'Chapter 2: The Tide Engine',
          originalTitle: '第二章：潮汐引擎',
          volume: 'Volume 1',
          translatedMarkdown: 'Second chapter prose.',
          originalMarkdown: '第二章正文。',
        },
      ],
      ...overrides,
    };
  }

  it('strictly enforces admin authentication, configuration checks, and payload validation', async () => {
    // 1) Unauthenticated -> 401
    expect(
      (await handleWorkerRequest(apiRequest('/api/admin/publish/status/book-1'), env)).status,
    ).toBe(401);

    // 2) Non-admin authenticated user -> 403 on both GET status and POST publish
    const regular = await registerRegularUser();
    expect(
      (
        await handleWorkerRequest(
          apiRequest('/api/admin/publish/status/book-1', { cookie: regular.cookie }),
          env,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await handleWorkerRequest(
          apiRequest('/api/admin/publish/novel', {
            method: 'POST',
            cookie: regular.cookie,
            body: validPublishPayload(),
          }),
          env,
        )
      ).status,
    ).toBe(403);

    const admin = await signInAdmin();

    // 3) Unconfigured GITHUB_PUBLISH_TOKEN -> status configured: false, publish -> 503
    delete env.GITHUB_PUBLISH_TOKEN;
    const uncfgStatus = await handleWorkerRequest(
      apiRequest('/api/admin/publish/status/book-uuid-1', { cookie: admin.cookie }),
      env,
    );
    expect(uncfgStatus.status).toBe(200);
    expect((await uncfgStatus.json()) as PublishStatusResponse).toEqual({
      configured: false,
      targetRepo: 'baobabs-ai/saltstories',
      baseBranch: 'main',
      record: null,
    });

    const uncfgPublish = await handleWorkerRequest(
      apiRequest('/api/admin/publish/novel', {
        method: 'POST',
        cookie: admin.cookie,
        body: validPublishPayload(),
      }),
      env,
    );
    expect(uncfgPublish.status).toBe(503);
    expect(((await uncfgPublish.json()) as { code: string }).code).toBe('PUBLISH_NOT_CONFIGURED');

    env.GITHUB_PUBLISH_TOKEN = 'github_pat_test_publish_token';

    // 4) Invalid slug rejected with 400 INVALID_SLUG
    const badSlug = await handleWorkerRequest(
      apiRequest('/api/admin/publish/novel', {
        method: 'POST',
        cookie: admin.cookie,
        body: validPublishPayload({ slug: '../Escape_Slug!' }),
      }),
      env,
    );
    expect(badSlug.status).toBe(400);
    expect(((await badSlug.json()) as { code: string }).code).toBe('INVALID_SLUG');

    // 5) Duplicate chapterNumber rejected with 400 DUPLICATE_CHAPTER_NUMBER
    const dupChapter = await handleWorkerRequest(
      apiRequest('/api/admin/publish/novel', {
        method: 'POST',
        cookie: admin.cookie,
        body: validPublishPayload({
          chapters: [
            { id: 'c1', chapterNumber: 1, title: 'A', translatedMarkdown: 'a' },
            { id: 'c2', chapterNumber: 1, title: 'B', translatedMarkdown: 'b' },
          ],
        }),
      }),
      env,
    );
    expect(dupChapter.status).toBe(400);
    expect(((await dupChapter.json()) as { code: string }).code).toBe('DUPLICATE_CHAPTER_NUMBER');

    // 6) Oversized cover (> 512 KiB decoded) rejected with 413 COVER_TOO_LARGE
    const hugeCoverBase64 = Buffer.alloc(513 * 1024, 1).toString('base64');
    const bigCover = await handleWorkerRequest(
      apiRequest('/api/admin/publish/novel', {
        method: 'POST',
        cookie: admin.cookie,
        body: validPublishPayload({
          cover: { mimeType: 'image/webp', base64: hugeCoverBase64 },
        }),
      }),
      env,
    );
    expect(bigCover.status).toBe(413);
    expect(((await bigCover.json()) as { code: string }).code).toBe('COVER_TOO_LARGE');
  });

  it('creates an atomic GitHub PR with YAML-safe EN+ZH Markdown & cover, blocks slug conflicts, merges incremental chapters, and logs audit trail', async () => {
    const admin = await signInAdmin();
    const gh1 = mockGitHubGitDataApi(101);

    const res = await handleWorkerRequest(
      apiRequest('/api/admin/publish/novel', {
        method: 'POST',
        cookie: admin.cookie,
        body: validPublishPayload(),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as PublishNovelResponse;
    expect(body.ok).toBe(true);
    expect(body.slug).toBe('clockwork-sea');
    expect(body.prNumber).toBe(101);
    expect(body.prUrl).toBe('https://github.com/baobabs-ai/saltstories/pull/101');
    expect(body.branchName).toMatch(/^publish\/novel-clockwork-sea-\d+$/);
    expect(body.publishedChapterIds).toEqual(['ch-1', 'ch-2']);

    // Verify exact file paths committed in a single atomic Git tree:
    // EN _index + 2 EN chapters + ZH _index + 2 ZH chapters + cover.webp = 7 files
    expect(body.filesCreated).toEqual([
      'content/en/novels/clockwork-sea/_index.md',
      'content/en/novels/clockwork-sea/chapter-001.md',
      'content/en/novels/clockwork-sea/chapter-002.md',
      'content/zh/novels/clockwork-sea/_index.md',
      'content/zh/novels/clockwork-sea/chapter-001.md',
      'content/zh/novels/clockwork-sea/chapter-002.md',
      'static/images/novels/clockwork-sea/cover.webp',
    ]);

    // Verify tree entries and YAML injection safety on `_index.md` + `chapter-001.md`
    const treeCall = gh1.calls.find((c) => c.method === 'POST' && c.url.endsWith('/git/trees'))!;
    const treeItems = treeCall.body!.tree as Array<{ path: string; sha: string; mode: string }>;
    const byPath = new Map(treeItems.map((item) => [item.path, gh1.blobsBySha.get(item.sha)!]));

    const enIndex = byPath.get('content/en/novels/clockwork-sea/_index.md')!.content;
    // Title with colon, quotes, newline, and `---` MUST be safely JSON-encoded as a single YAML scalar!
    expect(enIndex).toContain('title: "The Clockwork Sea: \\"Part 1\\"\\n---injected"');
    expect(enIndex).toContain('slug: "clockwork-sea"');
    expect(enIndex).toContain('translationKey: "novel-clockwork-sea"');
    expect(enIndex).toContain('cover: "/images/novels/clockwork-sea/cover.webp"');
    expect(enIndex).toContain('genres: ["Fantasy", "Mystery"]');
    expect(enIndex).toContain('featured: true');
    expect(enIndex.split('\n').filter((line) => line === '---')).toHaveLength(2); // No extra YAML delimiter line injected!

    const enCh1 = byPath.get('content/en/novels/clockwork-sea/chapter-001.md')!.content;
    expect(enCh1).toContain('chapterNumber: 1');
    expect(enCh1).toContain('weight: 1');
    expect(enCh1).toContain('volume: "Volume 1"');
    expect(enCh1).toContain('translationKey: "novel-clockwork-sea-ch-1"');
    expect(enCh1).toContain('Opening prose of chapter one.');

    const zhCh1 = byPath.get('content/zh/novels/clockwork-sea/chapter-001.md')!.content;
    expect(zhCh1).toContain('title: "第一章：黄铜港"');
    expect(zhCh1).toContain('translationKey: "novel-clockwork-sea-ch-1"');
    expect(zhCh1).toContain('第一章正文。');

    const coverBlob = byPath.get('static/images/novels/clockwork-sea/cover.webp')!;
    expect(coverBlob.encoding).toBe('base64');

    // Cross-book slug conflict -> 409 SLUG_CONFLICT
    const conflict = await handleWorkerRequest(
      apiRequest('/api/admin/publish/novel', {
        method: 'POST',
        cookie: admin.cookie,
        body: validPublishPayload({ bookId: 'different-book-uuid' }),
      }),
      env,
    );
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { code: string }).code).toBe('SLUG_CONFLICT');

    // Incremental 2nd publish for the SAME book merges publishedChapterIds (ch-1, ch-2, ch-3)
    // AND preserves the previously published cover frontmatter when `cover: null`!
    gh1.spy.mockRestore();
    const gh2 = mockGitHubGitDataApi(102);
    const secondRes = await handleWorkerRequest(
      apiRequest('/api/admin/publish/novel', {
        method: 'POST',
        cookie: admin.cookie,
        body: validPublishPayload({
          includeBilingualZh: false,
          cover: null,
          chapters: [
            {
              id: 'ch-3',
              chapterNumber: 3,
              title: 'Chapter 3: Deep Currents',
              translatedMarkdown: 'Third chapter prose.',
            },
          ],
        }),
      }),
      env,
    );
    expect(secondRes.status).toBe(200);
    const secondBody = (await secondRes.json()) as PublishNovelResponse;
    expect(secondBody.prNumber).toBe(102);
    expect(secondBody.publishedChapterIds).toEqual(['ch-1', 'ch-2', 'ch-3']);

    const treeCall2 = gh2.calls.find((c) => c.method === 'POST' && c.url.endsWith('/git/trees'))!;
    const treeItems2 = treeCall2.body!.tree as Array<{ path: string; sha: string }>;
    const enIndex2 = gh2.blobsBySha.get(
      treeItems2.find((t) => t.path === 'content/en/novels/clockwork-sea/_index.md')!.sha,
    )!.content;
    expect(enIndex2).toContain('cover: "/images/novels/clockwork-sea/cover.webp"');

    // Status endpoint reflects updated record (including preserved coverPath) and audit log recorded both publishes
    const statusRes = await handleWorkerRequest(
      apiRequest('/api/admin/publish/status/book-uuid-1', { cookie: admin.cookie }),
      env,
    );
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as PublishStatusResponse;
    expect(statusJson.configured).toBe(true);
    expect(statusJson.record?.slug).toBe('clockwork-sea');
    expect(statusJson.record?.coverPath).toBe('/images/novels/clockwork-sea/cover.webp');
    expect(statusJson.record?.lastPrNumber).toBe(102);
    expect(statusJson.record?.publishedChapterIds).toEqual(['ch-1', 'ch-2', 'ch-3']);

    const auditRows = sqlite
      .prepare(`SELECT action FROM admin_audit_logs WHERE action = 'publish_novel'`)
      .all();
    expect(auditRows).toHaveLength(2);
  });

  it('rejects malformed covers/chapters and turns GitHub API failures into sanitized 502 GITHUB_API_ERROR', async () => {
    const admin = await signInAdmin();

    // Unsupported cover MIME -> 400 INVALID_COVER
    const badMime = await handleWorkerRequest(
      apiRequest('/api/admin/publish/novel', {
        method: 'POST',
        cookie: admin.cookie,
        body: validPublishPayload({ cover: { mimeType: 'image/svg+xml', base64: 'PHN2Zz4=' } }),
      }),
      env,
    );
    expect(badMime.status).toBe(400);
    expect(((await badMime.json()) as { code: string }).code).toBe('INVALID_COVER');

    // Empty chapters -> 400 INVALID_CHAPTERS
    const emptyChapters = await handleWorkerRequest(
      apiRequest('/api/admin/publish/novel', {
        method: 'POST',
        cookie: admin.cookie,
        body: validPublishPayload({ chapters: [] }),
      }),
      env,
    );
    expect(emptyChapters.status).toBe(400);
    expect(((await emptyChapters.json()) as { code: string }).code).toBe('INVALID_CHAPTERS');

    // Upstream GitHub 403 -> 502 GITHUB_API_ERROR without recording published_novels row
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 403 }),
    );
    const ghFail = await handleWorkerRequest(
      apiRequest('/api/admin/publish/novel', {
        method: 'POST',
        cookie: admin.cookie,
        body: validPublishPayload({ bookId: 'book-gh-fail', slug: 'gh-fail-slug' }),
      }),
      env,
    );
    expect(ghFail.status).toBe(502);
    expect(((await ghFail.json()) as { code: string }).code).toBe('GITHUB_API_ERROR');
    expect(
      sqlite.prepare('SELECT book_id FROM published_novels WHERE book_id = ?').get('book-gh-fail'),
    ).toBeUndefined();
  });
});
