import { errorResponse, jsonResponse, parseJsonBody } from './http';
import type {
  D1Database,
  PublicUser,
  PublishedNovelRecordDto,
  PublishNovelResponse,
  PublishStatusResponse,
  WorkerEnv,
} from './types';

const DEFAULT_PUBLISH_REPO = 'baobabs-ai/saltstories';
const DEFAULT_BASE_BRANCH = 'main';
const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';
const DEFAULT_TRANSLATOR = 'Salted Fish Stories';
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const ALLOWED_LANGS = new Set(['zh', 'ja', 'ko', 'en', 'other']);
const ALLOWED_STATUSES = new Set(['ongoing', 'completed']);
const COVER_EXT_BY_MIME: Record<string, string> = {
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};
const MAX_COVER_BYTES = 512 * 1024;
const MAX_PUBLISH_BODY_BYTES = 12 * 1024 * 1024;
const MAX_CHAPTERS = 100;
const BLOB_BATCH_SIZE = 6;

interface PublishedNovelRow {
  book_id: string;
  slug: string;
  repo: string;
  cover_path: string | null;
  last_pr_number: number | null;
  last_pr_url: string | null;
  published_chapter_ids_json: string;
  last_published_at: number;
  updated_at: number;
}

interface ValidatedCover {
  ext: string;
  base64: string;
}

interface ValidatedChapter {
  id: string;
  chapterNumber: number;
  title: string;
  originalTitle: string | null;
  volume: string | null;
  description: string | null;
  translatedMarkdown: string;
  originalMarkdown: string | null;
}

interface ValidatedPublishPayload {
  bookId: string;
  slug: string;
  title: string;
  originalTitle: string | null;
  author: string;
  translator: string;
  originalLang: string;
  status: string;
  genres: string[];
  tags: string[];
  description: string;
  featured: boolean;
  includeBilingualZh: boolean;
  cover: ValidatedCover | null;
  chapters: ValidatedChapter[];
}

interface PublishFileSpec {
  path: string;
  content: string;
  encoding: 'utf-8' | 'base64';
}

interface GitHubClientConfig {
  token: string;
  repo: string;
  baseBranch: string;
  apiBaseUrl: string;
}

class GitHubApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function yamlStr(value: string): string {
  return JSON.stringify(value);
}

function yamlStrArray(items: string[]): string {
  return `[${items.map(yamlStr).join(', ')}]`;
}

function trimNonEmpty(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

function sanitizeStringList(value: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const clean = trimNonEmpty(item, maxLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function parsePublishedChapterIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [];
  } catch {
    return [];
  }
}

function toRecordDto(row: PublishedNovelRow): PublishedNovelRecordDto {
  return {
    bookId: row.book_id,
    slug: row.slug,
    repo: row.repo,
    coverPath: row.cover_path ?? null,
    lastPrNumber: row.last_pr_number === null ? null : Number(row.last_pr_number),
    lastPrUrl: row.last_pr_url,
    publishedChapterIds: parsePublishedChapterIds(row.published_chapter_ids_json),
    lastPublishedAt: Number(row.last_published_at),
    updatedAt: Number(row.updated_at),
  };
}

function resolveRepoConfig(env: WorkerEnv): { targetRepo: string; baseBranch: string } {
  const rawRepo = env.GITHUB_PUBLISH_REPO?.trim() || DEFAULT_PUBLISH_REPO;
  const targetRepo = REPO_PATTERN.test(rawRepo) ? rawRepo : DEFAULT_PUBLISH_REPO;
  const baseBranch = env.GITHUB_PUBLISH_BASE_BRANCH?.trim() || DEFAULT_BASE_BRANCH;
  return { targetRepo, baseBranch };
}

function validateCover(
  raw: unknown,
): { ok: true; cover: ValidatedCover | null } | { ok: false; response: Response } {
  if (raw === undefined || raw === null) return { ok: true, cover: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, response: errorResponse(400, 'INVALID_COVER', 'Cover payload is invalid.') };
  }
  const candidate = raw as { mimeType?: unknown; base64?: unknown };
  const ext = typeof candidate.mimeType === 'string' ? COVER_EXT_BY_MIME[candidate.mimeType] : undefined;
  const cleanBase64 =
    typeof candidate.base64 === 'string' ? candidate.base64.replace(/\s+/g, '') : '';
  if (!ext || !cleanBase64 || cleanBase64.length % 4 !== 0 || !BASE64_PATTERN.test(cleanBase64)) {
    return {
      ok: false,
      response: errorResponse(400, 'INVALID_COVER', 'Cover must be valid base64 WebP, JPEG, or PNG.'),
    };
  }
  const padding = cleanBase64.endsWith('==') ? 2 : cleanBase64.endsWith('=') ? 1 : 0;
  const decodedBytes = (cleanBase64.length / 4) * 3 - padding;
  if (decodedBytes > MAX_COVER_BYTES) {
    return {
      ok: false,
      response: errorResponse(413, 'COVER_TOO_LARGE', 'Cover image exceeds the 512 KiB size limit.'),
    };
  }
  return { ok: true, cover: { ext, base64: cleanBase64 } };
}

function parseSingleChapter(raw: unknown): ValidatedChapter | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  const id = trimNonEmpty(c.id, 128);
  const num = typeof c.chapterNumber === 'number' ? c.chapterNumber : Number.NaN;
  const title = trimNonEmpty(c.translatedTitle ?? c.title, 240);
  const translatedMarkdown = typeof c.translatedMarkdown === 'string' ? c.translatedMarkdown.trim() : '';
  if (!id || !Number.isInteger(num) || num < 1 || num > 99_999 || !title || !translatedMarkdown) {
    return null;
  }
  return {
    id,
    chapterNumber: num,
    title,
    originalTitle: trimNonEmpty(c.originalTitle, 240),
    volume: trimNonEmpty(c.volume, 120),
    description: trimNonEmpty(c.description, 320),
    translatedMarkdown,
    originalMarkdown:
      typeof c.originalMarkdown === 'string' && c.originalMarkdown.trim()
        ? c.originalMarkdown.trim()
        : null,
  };
}

function validateChapters(
  raw: unknown,
): { ok: true; chapters: ValidatedChapter[] } | { ok: false; response: Response } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CHAPTERS) {
    return {
      ok: false,
      response: errorResponse(
        400,
        'INVALID_CHAPTERS',
        `Between 1 and ${MAX_CHAPTERS} chapters must be selected.`,
      ),
    };
  }
  const chapters: ValidatedChapter[] = [];
  const seenNumbers = new Set<number>();
  for (const item of raw) {
    const chapter = parseSingleChapter(item);
    if (!chapter) {
      return {
        ok: false,
        response: errorResponse(400, 'INVALID_CHAPTERS', 'One or more chapter payloads are invalid.'),
      };
    }
    if (seenNumbers.has(chapter.chapterNumber)) {
      return {
        ok: false,
        response: errorResponse(
          400,
          'DUPLICATE_CHAPTER_NUMBER',
          `Duplicate chapterNumber ${chapter.chapterNumber} in request.`,
        ),
      };
    }
    seenNumbers.add(chapter.chapterNumber);
    chapters.push(chapter);
  }
  chapters.sort((a, b) => a.chapterNumber - b.chapterNumber);
  return { ok: true, chapters };
}

function validatePublishPayload(
  raw: Record<string, unknown>,
): { ok: true; payload: ValidatedPublishPayload } | { ok: false; response: Response } {
  const bookId = trimNonEmpty(raw.bookId, 128);
  const slug = typeof raw.slug === 'string' ? raw.slug.trim() : '';
  if (!slug || slug.length > 80 || !SLUG_PATTERN.test(slug)) {
    return {
      ok: false,
      response: errorResponse(
        400,
        'INVALID_SLUG',
        'Slug must be lowercase alphanumeric words separated by hyphens (1-80 chars).',
      ),
    };
  }

  const title = trimNonEmpty(raw.title, 240);
  const author = trimNonEmpty(raw.author, 160);
  const description = trimNonEmpty(raw.description, 4000);
  const originalLang = typeof raw.originalLang === 'string' ? raw.originalLang.trim() : '';
  const status = typeof raw.status === 'string' ? raw.status.trim() : '';
  if (
    !bookId ||
    !title ||
    !author ||
    !description ||
    !ALLOWED_LANGS.has(originalLang) ||
    !ALLOWED_STATUSES.has(status)
  ) {
    return {
      ok: false,
      response: errorResponse(
        400,
        'INVALID_PAYLOAD',
        'bookId, title, author, description, originalLang, and status are required.',
      ),
    };
  }

  const coverRes = validateCover(raw.cover);
  if (!coverRes.ok) return coverRes;

  const chaptersRes = validateChapters(raw.chapters);
  if (!chaptersRes.ok) return chaptersRes;

  return {
    ok: true,
    payload: {
      bookId,
      slug,
      title,
      originalTitle: trimNonEmpty(raw.originalTitle, 240),
      author,
      translator: trimNonEmpty(raw.translator, 120) ?? DEFAULT_TRANSLATOR,
      originalLang,
      status,
      genres: sanitizeStringList(raw.genres, 8, 48),
      tags: sanitizeStringList(raw.tags, 12, 48),
      description,
      featured: raw.featured === true,
      includeBilingualZh: raw.includeBilingualZh === true,
      cover: coverRes.cover,
      chapters: chaptersRes.chapters,
    },
  };
}

function buildNovelIndexMarkdown(params: {
  title: string;
  payload: ValidatedPublishPayload;
  dateStr: string;
  coverUrl: string | null;
}): string {
  const { title, payload, dateStr, coverUrl } = params;
  const lines = [
    '---',
    `title: ${yamlStr(title)}`,
    `slug: ${yamlStr(payload.slug)}`,
    `translationKey: ${yamlStr(`novel-${payload.slug}`)}`,
    `author: ${yamlStr(payload.author)}`,
    `translator: ${yamlStr(payload.translator)}`,
    `originalLang: ${yamlStr(payload.originalLang)}`,
    `status: ${yamlStr(payload.status)}`,
    `genres: ${yamlStrArray(payload.genres)}`,
    `tags: ${yamlStrArray(payload.tags)}`,
    ...(coverUrl ? [`cover: ${yamlStr(coverUrl)}`] : []),
    `description: ${yamlStr(payload.description)}`,
    `date: ${dateStr}`,
    `lastmod: ${dateStr}`,
    `featured: ${payload.featured ? 'true' : 'false'}`,
    '---',
    '',
    payload.description,
    '',
  ];
  return lines.join('\n');
}

function buildChapterMarkdown(params: {
  slug: string;
  chapter: ValidatedChapter;
  title: string;
  body: string;
  dateStr: string;
}): string {
  const { slug, chapter, title, body, dateStr } = params;
  const lines = [
    '---',
    `title: ${yamlStr(title)}`,
    `chapterNumber: ${chapter.chapterNumber}`,
    ...(chapter.volume ? [`volume: ${yamlStr(chapter.volume)}`] : []),
    `date: ${dateStr}`,
    `weight: ${chapter.chapterNumber}`,
    `translationKey: ${yamlStr(`novel-${slug}-ch-${chapter.chapterNumber}`)}`,
    ...(chapter.description ? [`description: ${yamlStr(chapter.description)}`] : []),
    '---',
    '',
    body,
    '',
  ];
  return lines.join('\n');
}

function buildPublishFiles(
  payload: ValidatedPublishPayload,
  dateStr: string,
  existingCoverUrl: string | null,
): PublishFileSpec[] {
  const coverUrl = payload.cover
    ? `/images/novels/${payload.slug}/cover.${payload.cover.ext}`
    : existingCoverUrl;
  const files: PublishFileSpec[] = [
    {
      path: `content/en/novels/${payload.slug}/_index.md`,
      content: buildNovelIndexMarkdown({ title: payload.title, payload, dateStr, coverUrl }),
      encoding: 'utf-8',
    },
  ];

  for (const chapter of payload.chapters) {
    const fileSlug = `chapter-${String(chapter.chapterNumber).padStart(3, '0')}.md`;
    files.push({
      path: `content/en/novels/${payload.slug}/${fileSlug}`,
      content: buildChapterMarkdown({
        slug: payload.slug,
        chapter,
        title: chapter.title,
        body: chapter.translatedMarkdown,
        dateStr,
      }),
      encoding: 'utf-8',
    });
  }

  const zhChapters = payload.includeBilingualZh
    ? payload.chapters.filter((ch) => ch.originalMarkdown !== null)
    : [];
  if (zhChapters.length > 0) {
    files.push({
      path: `content/zh/novels/${payload.slug}/_index.md`,
      content: buildNovelIndexMarkdown({
        title: payload.originalTitle ?? payload.title,
        payload,
        dateStr,
        coverUrl,
      }),
      encoding: 'utf-8',
    });
    for (const chapter of zhChapters) {
      const fileSlug = `chapter-${String(chapter.chapterNumber).padStart(3, '0')}.md`;
      files.push({
        path: `content/zh/novels/${payload.slug}/${fileSlug}`,
        content: buildChapterMarkdown({
          slug: payload.slug,
          chapter,
          title: chapter.originalTitle ?? chapter.title,
          body: chapter.originalMarkdown!,
          dateStr,
        }),
        encoding: 'utf-8',
      });
    }
  }

  if (payload.cover) {
    files.push({
      path: `static/images/novels/${payload.slug}/cover.${payload.cover.ext}`,
      content: payload.cover.base64,
      encoding: 'base64',
    });
  }

  return files;
}

async function githubRequest<T>(
  config: GitHubClientConfig,
  method: 'GET' | 'POST',
  endpointPath: string,
  body?: unknown,
): Promise<T> {
  const url = `${config.apiBaseUrl}/repos/${config.repo}${endpointPath}`;
  const res = await fetch(url, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${config.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'saltedfish-translator-worker',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new GitHubApiError(res.status, `GitHub API ${method} ${endpointPath} failed (${res.status})`);
  }
  return (await res.json()) as T;
}

async function createBlobsInChunks(
  config: GitHubClientConfig,
  files: PublishFileSpec[],
): Promise<Array<{ path: string; mode: '100644'; type: 'blob'; sha: string }>> {
  const treeEntries: Array<{ path: string; mode: '100644'; type: 'blob'; sha: string }> = [];
  for (let i = 0; i < files.length; i += BLOB_BATCH_SIZE) {
    const batch = files.slice(i, i + BLOB_BATCH_SIZE);
    const created = await Promise.all(
      batch.map(async (file) => {
        const blob = await githubRequest<{ sha: string }>(config, 'POST', '/git/blobs', {
          content: file.content,
          encoding: file.encoding,
        });
        return { path: file.path, mode: '100644' as const, type: 'blob' as const, sha: blob.sha };
      }),
    );
    treeEntries.push(...created);
  }
  return treeEntries;
}

function buildPrBody(payload: ValidatedPublishPayload, files: PublishFileSpec[]): string {
  const chapterList = payload.chapters
    .map((ch) => `- Chapter ${ch.chapterNumber}: ${ch.title}`)
    .join('\n');
  return [
    `## Publish Novel: ${payload.title}`,
    '',
    `- **Slug**: \`${payload.slug}\``,
    `- **Author**: ${payload.author} | **Translator**: ${payload.translator}`,
    `- **Status**: ${payload.status} | **Original Language**: ${payload.originalLang}`,
    `- **Files in commit**: ${files.length}`,
    '',
    '### Chapters',
    chapterList,
    '',
    '### Review Checklist',
    '- [ ] Inspect the Cloudflare Preview URL before merging',
    '- [ ] Verify chapter formatting, headings, cover image, and EN/ZH links',
  ].join('\n');
}

async function createGitHubPublishPr(
  config: GitHubClientConfig,
  payload: ValidatedPublishPayload,
  files: PublishFileSpec[],
  now: number,
): Promise<{ prNumber: number; prUrl: string; branchName: string }> {
  const refData = await githubRequest<{ object: { sha: string } }>(
    config,
    'GET',
    `/git/ref/heads/${encodeURIComponent(config.baseBranch)}`,
  );
  const baseCommitSha = refData.object.sha;
  const commitData = await githubRequest<{ tree: { sha: string } }>(
    config,
    'GET',
    `/git/commits/${baseCommitSha}`,
  );
  const treeEntries = await createBlobsInChunks(config, files);
  const newTree = await githubRequest<{ sha: string }>(config, 'POST', '/git/trees', {
    base_tree: commitData.tree.sha,
    tree: treeEntries,
  });

  const chapterCount = payload.chapters.length;
  const commitMessage = `publish(${payload.slug}): add ${chapterCount} chapter${chapterCount === 1 ? '' : 's'}`;
  const newCommit = await githubRequest<{ sha: string }>(config, 'POST', '/git/commits', {
    message: commitMessage,
    tree: newTree.sha,
    parents: [baseCommitSha],
  });

  const branchName = `publish/novel-${payload.slug}-${now}`;
  await githubRequest(config, 'POST', '/git/refs', {
    ref: `refs/heads/${branchName}`,
    sha: newCommit.sha,
  });

  const prTitle = `Publish novel: ${payload.title.replace(/[\r\n]+/g, ' ').slice(0, 120)} (${chapterCount} chapter${chapterCount === 1 ? '' : 's'})`;
  const pr = await githubRequest<{ number: number; html_url: string }>(config, 'POST', '/pulls', {
    title: prTitle,
    head: branchName,
    base: config.baseBranch,
    body: buildPrBody(payload, files),
  });

  return { prNumber: pr.number, prUrl: pr.html_url, branchName };
}

async function upsertPublishedNovelRecord(
  db: D1Database,
  params: {
    bookId: string;
    slug: string;
    repo: string;
    coverPath: string | null;
    prNumber: number;
    prUrl: string;
    chapterIds: string[];
    now: number;
  },
): Promise<string[]> {
  const existing = await db
    .prepare('SELECT published_chapter_ids_json FROM published_novels WHERE book_id = ?')
    .bind(params.bookId)
    .first<{ published_chapter_ids_json: string }>();

  const mergedIds = [
    ...new Set([
      ...parsePublishedChapterIds(existing?.published_chapter_ids_json ?? null),
      ...params.chapterIds,
    ]),
  ];
  await db
    .prepare(
      `INSERT INTO published_novels (
         book_id, slug, repo, cover_path, last_pr_number, last_pr_url, published_chapter_ids_json,
         last_published_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(book_id) DO UPDATE SET
         slug = excluded.slug,
         repo = excluded.repo,
         cover_path = COALESCE(excluded.cover_path, published_novels.cover_path),
         last_pr_number = excluded.last_pr_number,
         last_pr_url = excluded.last_pr_url,
         published_chapter_ids_json = excluded.published_chapter_ids_json,
         last_published_at = excluded.last_published_at,
         updated_at = excluded.updated_at`,
    )
    .bind(
      params.bookId,
      params.slug,
      params.repo,
      params.coverPath,
      params.prNumber,
      params.prUrl,
      JSON.stringify(mergedIds),
      params.now,
      params.now,
    )
    .run();
  return mergedIds;
}

async function handlePublishStatus(bookId: string, env: WorkerEnv): Promise<Response> {
  const cleanBookId = bookId.trim();
  if (!cleanBookId || cleanBookId.length > 128) {
    return errorResponse(400, 'INVALID_BOOK_ID', 'Invalid book ID.');
  }
  const { targetRepo, baseBranch } = resolveRepoConfig(env);
  const row = await env.DB.prepare(
    `SELECT book_id, slug, repo, cover_path, last_pr_number, last_pr_url,
            published_chapter_ids_json, last_published_at, updated_at
     FROM published_novels WHERE book_id = ?`,
  )
    .bind(cleanBookId)
    .first<PublishedNovelRow>();

  const response: PublishStatusResponse = {
    configured: Boolean(env.GITHUB_PUBLISH_TOKEN?.trim()),
    targetRepo,
    baseBranch,
    record: row ? toRecordDto(row) : null,
  };
  return jsonResponse(response);
}

async function handlePublishNovel(
  request: Request,
  env: WorkerEnv,
  admin: PublicUser,
): Promise<Response> {
  const token = env.GITHUB_PUBLISH_TOKEN?.trim();
  if (!token) {
    return errorResponse(
      503,
      'PUBLISH_NOT_CONFIGURED',
      'GitHub publishing token is not configured on this Worker.',
    );
  }

  const parsed = await parseJsonBody<Record<string, unknown>>(request, MAX_PUBLISH_BODY_BYTES);
  if (!parsed.ok) return parsed.response;

  const validated = validatePublishPayload(parsed.data);
  if (!validated.ok) return validated.response;
  const { payload } = validated;

  // Reject cross-book slug collision before touching GitHub
  const slugOwner = await env.DB.prepare('SELECT book_id FROM published_novels WHERE slug = ?')
    .bind(payload.slug)
    .first<{ book_id: string }>();
  if (slugOwner && slugOwner.book_id !== payload.bookId) {
    return errorResponse(
      409,
      'SLUG_CONFLICT',
      `Slug "${payload.slug}" is already published by another book.`,
    );
  }

  // Preserve previously published cover path when re-publishing chapters without re-uploading a cover
  const existingRecord = await env.DB.prepare(
    'SELECT slug, cover_path FROM published_novels WHERE book_id = ?',
  )
    .bind(payload.bookId)
    .first<{ slug: string; cover_path: string | null }>();
  const existingCoverPath =
    existingRecord?.slug === payload.slug ? (existingRecord.cover_path ?? null) : null;
  const effectiveCoverPath = payload.cover
    ? `/images/novels/${payload.slug}/cover.${payload.cover.ext}`
    : existingCoverPath;

  const now = Date.now();
  const dateStr = new Date(now).toISOString().slice(0, 10);
  const files = buildPublishFiles(payload, dateStr, existingCoverPath);
  const { targetRepo, baseBranch } = resolveRepoConfig(env);
  const apiBaseUrl = (env.GITHUB_API_BASE_URL?.trim() || DEFAULT_GITHUB_API_BASE).replace(
    /\/+$/,
    '',
  );

  let prResult: { prNumber: number; prUrl: string; branchName: string };
  try {
    prResult = await createGitHubPublishPr(
      { token, repo: targetRepo, baseBranch, apiBaseUrl },
      payload,
      files,
      now,
    );
  } catch (error) {
    const detail = error instanceof GitHubApiError ? ` (HTTP ${error.status})` : '';
    return errorResponse(502, 'GITHUB_API_ERROR', `Failed to open GitHub publish PR${detail}.`);
  }

  const publishedChapterIds = await upsertPublishedNovelRecord(env.DB, {
    bookId: payload.bookId,
    slug: payload.slug,
    repo: targetRepo,
    coverPath: effectiveCoverPath,
    prNumber: prResult.prNumber,
    prUrl: prResult.prUrl,
    chapterIds: payload.chapters.map((ch) => ch.id),
    now,
  });

  await env.DB.prepare(
    `INSERT INTO admin_audit_logs (id, admin_user_id, action, target_user_id, details_json, created_at)
     VALUES (?, ?, 'publish_novel', NULL, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      admin.id,
      JSON.stringify({
        bookId: payload.bookId,
        slug: payload.slug,
        prNumber: prResult.prNumber,
        chapterCount: payload.chapters.length,
        filesCreated: files.length,
      }),
      now,
    )
    .run();

  const response: PublishNovelResponse = {
    ok: true,
    slug: payload.slug,
    prNumber: prResult.prNumber,
    prUrl: prResult.prUrl,
    branchName: prResult.branchName,
    filesCreated: files.map((file) => file.path),
    publishedChapterIds,
  };
  return jsonResponse(response);
}

/**
 * Mounted under `/api/admin/publish/*` by `handleAdminRoute` (strictly admin-only).
 */
export async function handleAdminPublishRoute(
  request: Request,
  url: URL,
  env: WorkerEnv,
  admin: PublicUser,
): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path.startsWith('/api/admin/publish/status/') && method === 'GET') {
    const bookId = decodeURIComponent(path.slice('/api/admin/publish/status/'.length));
    return handlePublishStatus(bookId, env);
  }
  if (path === '/api/admin/publish/novel' && method === 'POST') {
    return handlePublishNovel(request, env, admin);
  }
  return null;
}
