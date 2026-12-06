// Shared Worker test harness: real SQLite (node:sqlite) behind a D1-shaped adapter with
// transactional batch() semantics, SQLite-backed CreditLedger DO adapter, and in-memory R2 bucket.
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { CreditLedgerCore } from '../credit-ledger';
import { ManagedQueue } from '../managed-queue';
import type { DurableObjectState } from 'cloudflare:workers';
import type {
  CreditLedgerNamespace,
  D1Database,
  D1PreparedStatement,
  D1Result,
  DoSqlCursor,
  DoStorageAdapter,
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

function createSqliteDoStorage(): { storage: DoStorageAdapter; close: () => void } {
  const db = new DatabaseSync(':memory:');
  let alarmAt: number | null = null;
  let inTx = false;

  const storage: DoStorageAdapter = {
    sql: {
      exec<T extends Record<string, unknown> = Record<string, unknown>>(
        query: string,
        ...bindings: unknown[]
      ): DoSqlCursor<T> {
        const trimmed = query.trim();
        // Multi-statement DDL batches (initSchema) use exec(); single statements use prepare().
        if (bindings.length === 0 && trimmed.includes(';')) {
          const statements = trimmed
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean);
          if (statements.length > 1) {
            db.exec(trimmed);
            return {
              toArray: () => [],
              one: () => {
                throw new Error('No rows returned');
              },
            };
          }
        }
        const stmt = db.prepare(trimmed);
        const upper = trimmed.toUpperCase();
        const returnsRows =
          upper.startsWith('SELECT') || upper.startsWith('WITH') || upper.includes('RETURNING');
        const rows = returnsRows
          ? (stmt.all(...(bindings as SQLInputValue[])) as Record<string, unknown>[]).map(
              (r) => ({ ...r }) as T,
            )
          : (() => {
              stmt.run(...(bindings as SQLInputValue[]));
              return [] as T[];
            })();
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) {
              throw new Error(`Expected 1 row, got ${rows.length}`);
            }
            return rows[0]!;
          },
        };
      },
    },
    transactionSync<T>(closure: () => T): T {
      if (inTx) return closure();
      inTx = true;
      db.exec('BEGIN');
      try {
        const out = closure();
        db.exec('COMMIT');
        return out;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      } finally {
        inTx = false;
      }
    },
    getAlarm: () => Promise.resolve(alarmAt),
    setAlarm: (scheduledTime: number) => {
      alarmAt = scheduledTime;
      return Promise.resolve();
    },
    deleteAlarm: () => {
      alarmAt = null;
      return Promise.resolve();
    },
  };

  return { storage, close: () => db.close() };
}

function createSqliteCreditLedgerNamespace(getEnv: () => WorkerEnv): CreditLedgerNamespace & {
  closeAll: () => void;
} {
  const instances = new Map<string, { core: CreditLedgerCore; close: () => void }>();
  return {
    getByName(name: string) {
      let entry = instances.get(name);
      if (!entry) {
        const { storage, close } = createSqliteDoStorage();
        const core = new CreditLedgerCore(storage, getEnv());
        core.initSchema();
        entry = { core, close };
        instances.set(name, entry);
      }
      return entry.core;
    },
    closeAll() {
      for (const entry of instances.values()) entry.close();
      instances.clear();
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
    headers?: Record<string, string> | undefined;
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
  const creditLedger = createSqliteCreditLedgerNamespace(() => env);
  env.CREDIT_LEDGER = creditLedger;

  const queueStorage = createSqliteDoStorage();
  const state: DurableObjectState = {
    storage: queueStorage.storage,
    id: { name: 'openrouter', toString: () => 'openrouter', equals: () => false },
    blockConcurrencyWhile: (callback) => callback(),
    waitUntil: (promise) => {
      void promise;
    },
  };
  const queue = new ManagedQueue(state, env);
  const queueRpc = {
    enter: (reader: string, ticket: string, model: string) =>
      Promise.resolve(queue.enter(reader, ticket, model)),
    claim: (ticket: string) => Promise.resolve(queue.claim(ticket)),
    renew: (ticket: string) => Promise.resolve(queue.renew(ticket)),
    leave: (ticket: string, cooldownUntil?: number) =>
      Promise.resolve(queue.leave(ticket, cooldownUntil)),
  };
  env.MANAGED_QUEUE = { getByName: () => queueRpc };

  // Ensure per-user in-memory DO SQLite instances close when sqlite.close() runs in afterEach.
  const origClose = sqlite.close.bind(sqlite);
  sqlite.close = () => {
    creditLedger.closeAll();
    queueStorage.close();
    origClose();
  };

  return { sqlite, r2, env };
}
