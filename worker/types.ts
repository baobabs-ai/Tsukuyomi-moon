/**
 * Minimal Cloudflare Workers runtime bindings + shared API DTOs.
 * Kept dependency-free so type-checking and Vitest run cleanly without extra packages.
 */

export interface D1ResultMeta {
  changes?: number;
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: D1ResultMeta;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(columnName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

export interface R2ObjectHead {
  key: string;
  size: number;
}

export interface R2ObjectBody extends R2ObjectHead {
  text(): Promise<string>;
}

export interface R2ListResult {
  objects: R2ObjectHead[];
  truncated: boolean;
  cursor?: string;
}

export interface R2Bucket {
  get(key: string): Promise<R2ObjectBody | null>;
  head(key: string): Promise<R2ObjectHead | null>;
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<R2ObjectHead | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<R2ListResult>;
}

export interface AssetsFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface WorkerEnv {
  DB: D1Database;
  LIBRARY_BUCKET: R2Bucket;
  ASSETS?: AssetsFetcher;
  /** Optional 32-byte base64 key for per-user AES-256-GCM encryption at rest in R2 */
  SYNC_ENCRYPTION_KEY?: string;
  /** Optional Google OAuth 2.0 credentials (auto-enables Google sign-in when both are set) */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Optional storage quota override in bytes (applies across plans when set; used in tests) */
  MAX_USER_STORAGE_BYTES?: string;
  /** Optional free-tier storage quota override in bytes (defaults to 50 MiB) */
  FREE_STORAGE_QUOTA_BYTES?: string;
  /** Comma-separated allowlist of verified admin emails (Cloudflare Worker secret; never commit to Git) */
  ADMIN_EMAILS?: string;
  /** Comma-separated allowlist of immutable admin user IDs (Cloudflare Worker secret; never commit to Git) */
  ADMIN_USER_IDS?: string;
  /** Optional Cloudflare Turnstile site key exposed to the frontend */
  TURNSTILE_SITE_KEY?: string;
  /** Optional Google OAuth endpoints override for testing */
  GOOGLE_TOKEN_ENDPOINT?: string;
  GOOGLE_USERINFO_ENDPOINT?: string;
}

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  plan: string;
  createdAt: number;
  isAdmin: boolean;
}

export interface AuthProviders {
  google: boolean;
  turnstileSiteKey: string | null;
}
