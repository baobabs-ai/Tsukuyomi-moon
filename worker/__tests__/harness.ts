// Shared Worker test harness: real SQLite (node:sqlite) behind a D1-shaped adapter with
// transactional batch() semantics, plus an in-memory R2 bucket.
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
  R2Bucket,
  R2ListResult,
  R2ObjectBody,
  R2ObjectHead,
  WorkerEnv,
} from '../types';

const MIGRATIONS_DIR = resolve(__dirname, '../../migrations');
const MIGRATION_SQL = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => readFileSync(resolve(MIGRATIONS_DIR, name), 'utf8'))
  .join('\n');

const ORIGIN = 'https://app.saltedfishstories.com';
export const SAMPLE_HASH_A = 'a'.repeat(64);
export const SAMPLE_HASH_B = 'b'.repeat(64);
export const SAMPLE_HASH_C = 'c'.repeat(64);

function createSqliteD1(sqlite: DatabaseSync): D1Database {
  const makeStatement = (query: string, bound: unknown[] = []): D1PreparedStatement => ({
    bind(...values: unknown[]) {
      return makeStatement(query, values);
    },
    first<T = Record<string, unknown>>(columnName?: string): Promise<T | null> {
      const row = sqlite.prepare(query).get(...(bound as SQLInputValue[])) as
        | Record<string, unknown>
        | undefined;
      if (!row) return Promise.resolve(null);
      if (columnName) return Promise.resolve((row[columnName] as T) ?? null);
      return Promise.resolve({ ...row } as T);
    },
    all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const rows = sqlite.prepare(query).all(...(bound as SQLInputValue[])) as Record<
        string,
        unknown
      >[];
      return Promise.resolve({ results: rows.map((r) => ({ ...r }) as T), success: true });
    },
    run(): Promise<D1Result> {
      const info = sqlite.prepare(query).run(...(bound as SQLInputValue[]));
      return Promise.resolve({
        results: [],
        success: true,
        meta: { changes: Number(info.changes) },
      });
    },
  });

  return {
    prepare: (query: string) => makeStatement(query),
    async batch<T = Record<string, unknown>>(
      statements: D1PreparedStatement[],
    ): Promise<D1Result<T>[]> {
      const results: D1Result<T>[] = [];
      sqlite.exec('BEGIN');
      try {
        for (const stmt of statements) {
          results.push((await stmt.run()) as D1Result<T>);
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function createMemoryR2(): R2Bucket & { store: Map<string, string> } {
  const store = new Map<string, string>();
  const encoder = new TextEncoder();

  return {
    store,
    get(key: string): Promise<R2ObjectBody | null> {
      const value = store.get(key);
      if (value === undefined) return Promise.resolve(null);
      return Promise.resolve({
        key,
        size: encoder.encode(value).byteLength,
        text: () => Promise.resolve(value),
      });
    },
    head(key: string): Promise<R2ObjectHead | null> {
      const value = store.get(key);
      if (value === undefined) return Promise.resolve(null);
      return Promise.resolve({ key, size: encoder.encode(value).byteLength });
    },
    put(key: string, value: string | ArrayBuffer | ArrayBufferView): Promise<R2ObjectHead> {
      const text =
        typeof value === 'string'
          ? value
          : new TextDecoder().decode(
              value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer),
            );
      store.set(key, text);
      return Promise.resolve({ key, size: encoder.encode(text).byteLength });
    },
    delete(keys: string | string[]): Promise<void> {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) store.delete(k);
      return Promise.resolve();
    },
    list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<R2ListResult> {
      const prefix = options?.prefix ?? '';
      const limit = options?.limit ?? 1000;
      const matched = [...store.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const start = options?.cursor ? Number(options.cursor) : 0;
      const slice = matched.slice(start, start + limit);
      const next = start + slice.length;
      const truncated = next < matched.length;
      return Promise.resolve({
        objects: slice.map(([key, value]) => ({ key, size: encoder.encode(value).byteLength })),
        truncated,
        ...(truncated ? { cursor: String(next) } : {}),
      });
    },
  };
}

export function extractSessionCookie(response: Response): string {
  const setCookie = response.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/sf_session=([^;]+)/);
  return match?.[1] ? `sf_session=${match[1]}` : '';
}

export function apiRequest(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    rawBody?: string;
    cookie?: string;
    origin?: string | null;
    headers?: Record<string, string>;
  } = {},
): Request {
  const method = options.method ?? 'GET';
  const headers = new Headers(options.headers);
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.origin !== null && method !== 'GET') {
    headers.set('origin', options.origin ?? ORIGIN);
  }
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(options.body);
  }
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
}

export function createTestEnv(): {
  sqlite: DatabaseSync;
  r2: R2Bucket & { store: Map<string, string> };
  env: WorkerEnv;
} {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec(MIGRATION_SQL);
  const r2 = createMemoryR2();
  const env: WorkerEnv = {
    DB: createSqliteD1(sqlite),
    LIBRARY_BUCKET: r2,
    ASSETS: {
      fetch: () => Promise.resolve(new Response('<html>SPA</html>', { status: 200 })),
    },
  };
  return { sqlite, r2, env };
}
