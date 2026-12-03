# Deploying Salted Fish Stories Translator SaaS on Cloudflare Workers

This deployment runs the English-first Tsukuyomi web translator (`dist/spa`) alongside a Cloudflare Worker backend (`worker/index.ts`) backed by **Cloudflare D1** (accounts, sessions, sync manifests) and **Cloudflare R2** (per-user private cloud library blobs).

## What Is Included (Phase 1 & Phase 2)

- **English-first UI & translation defaults** (`en-US`), while keeping full multilingual support (`en-US`, `zh-CN`, `zh-TW`).
- **No third-party CORS proxy or upstream analytics**: user BYOK AI API keys go directly from the browser to OpenAI, Anthropic, Google Gemini, DeepSeek, or custom endpoints (no `cors.rozx.moe`).
- **Built-in Japanese novel scraper proxy** (`/api/kakuyomu/*`, `/api/ncode/*`, `/api/novel18/*` with automatic `over18=yes`, `/api/syosetu/*`) strictly allowlisted on your own Worker so Kakuyomu, Syosetu/Narou, Novel18, and Hameln imports work in the browser without external proxies.
- **User accounts & private cloud libraries**:
  - Email + password registration/sign-in (PBKDF2-SHA256 `100,000` iterations, `HttpOnly; Secure; SameSite=Lax` cookies, CSRF Origin checks, D1 rate limiting).
  - Optional **Google OAuth 2.0 (PKCE)** sign-in (auto-enabled when secrets are configured).
  - Strict per-user D1 + R2 isolation (`users/<userId>/blobs/...`), optimistic concurrency (`ETag` / `409 Conflict`), optional server-side AES-256-GCM encryption at rest (`SYNC_ENCRYPTION_KEY`), and automatic local workspace cleanup when signing out or switching accounts.

---

## One-Time Cloudflare Setup

### 1. Create the D1 database and R2 bucket

```bash
npx wrangler d1 create saltedfish-translator-db
npx wrangler r2 bucket create saltedfish-translator-library
```

Copy the `database_id` returned by `wrangler d1 create` into `wrangler.jsonc` (replacing `REPLACE_WITH_YOUR_D1_DATABASE_ID`).

### 2. Apply the D1 migration

```bash
npx wrangler d1 migrations apply saltedfish-translator-db --remote
```

### 3. (Recommended) Set optional secrets

Encrypt R2 library blobs per-user at rest with a 32-byte base64 key:

```bash
openssl rand -base64 32 | npx wrangler secret put SYNC_ENCRYPTION_KEY
```

To enable **"Continue with Google"** sign-in, create a Google OAuth 2.0 Web Client with redirect URI `https://app.saltedfishstories.com/api/auth/google/callback` and set:

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

### 4. Build and deploy

```bash
bun install --frozen-lockfile
bun run build:spa
npx wrangler deploy
```

### 5. Attach your custom domain

In the Cloudflare Dashboard → **Workers & Pages** → `saltedfish-translator` → **Settings** → **Domains & Routes** → **Add Custom Domain**:

- Add `app.saltedfishstories.com` (or `translate.saltedfishstories.com`).
- Make sure `params.translatorURL` in `baobabs-ai/saltstories/config/_default/hugo.toml` points to the same URL.

---

## Local Development

```bash
bun run build:spa
npx wrangler d1 migrations apply saltedfish-translator-db --local
npx wrangler dev
```
