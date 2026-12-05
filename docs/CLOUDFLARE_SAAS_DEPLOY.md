# Deploying Salted Fish Stories Translator SaaS on Cloudflare Workers

This deployment runs the English-first Tsukuyomi web translator (`dist/spa`) alongside a Cloudflare Worker backend (`worker/index.ts`) backed by **Cloudflare D1** (accounts, sessions, sync manifests) and **Cloudflare R2** (per-user private cloud library blobs).

## What Is Included (Phase 1 & Phase 2)

- **English-first UI & translation defaults** (`en-US`), while keeping full multilingual support (`en-US`, `zh-CN`, `zh-TW`).
- **No third-party CORS proxy or upstream analytics**: user BYOK AI API keys go directly from the browser to OpenAI, Anthropic, Google Gemini, DeepSeek, or custom endpoints (no `cors.rozx.moe`).
- **Built-in Japanese & Chinese novel scraper proxy** (`/api/kakuyomu/*`, `/api/ncode/*`, `/api/novel18/*` with automatic `over18=yes`, `/api/syosetu/*`, `/api/ixdzs8/*` plus `/api/ixdzs8/novel/clist?bid=<digits>`, and `/api/xs8/*`) strictly allowlisted on your own Worker so Kakuyomu, Syosetu/Narou, Novel18, Hameln, `ixdzs8.com`, and `xs8.cn` imports work in the browser without external proxies. Upstream pages are returned **wrapped in JSON** (`{ contents, status, url }`, `Content-Disposition: attachment`, `CSP: sandbox`), so third-party HTML/JS can never execute on your app's origin. Responses are capped at 5 MiB with a 20 s timeout and support HTTP header + `<meta charset>` fallback decoding (UTF-8 / GBK / GB18030).
- **User accounts & private cloud libraries**:
  - Email + password registration/sign-in (PBKDF2-SHA256 `100,000` iterations, `HttpOnly; Secure; SameSite=Lax` cookies, CSRF Origin checks, atomic D1 rate limiting, constant-time responses for unknown accounts).
  - Optional **Google OAuth 2.0 (PKCE)** sign-in. The OAuth `state` is bound to the initiating browser with an `HttpOnly` cookie, and Google accounts are **never auto-linked by email** to an existing password account (the user is told to sign in with their password instead).
  - Strict per-user D1 + R2 isolation (`users/<userId>/blobs/...`), atomic commits (manifest + entry index in one D1 batch, `ETag` / `409 Conflict`), optional server-side AES-256-GCM encryption at rest (`SYNC_ENCRYPTION_KEY`), and automatic local workspace cleanup when signing out or switching accounts.
  - **Bring-your-own-key stays on the device**: model API keys, custom request headers, and Tavily / Firecrawl keys are stripped before hashing and upload and are never stored by the Worker.
  - **Tiered storage quotas per user**: default quotas by plan (`free` = 50 MiB, `reader` = 250 MiB, `pro` = 1 GiB, with optional per-user overrides in `/admin`). Staged uploads reserve net space before writing to R2 (accounting for replaced entry bytes and allowing over-quota shrinking); abandoned blobs expire after 1 hour and inactive free backups (>90 days) are cleaned up by the hourly cron.

---

## One-Time Cloudflare Setup

### 1. Create the D1 database and R2 bucket

```bash
npx wrangler d1 create saltedfish-translator-db
npx wrangler r2 bucket create saltedfish-translator-library
```

> [!IMPORTANT]
> `wrangler.jsonc` is configured with the Salted Fish Stories production database (`database_id: a6ddd5a3-d62f-401c-af59-371e752e9f2a`). A D1 ID is not a credential — it only works inside the owning Cloudflare account. **If you deploy this code to a different Cloudflare account, replace it with the `database_id` printed by `wrangler d1 create`.**

### 2. Apply the D1 migrations

Apply **all** migrations in `migrations/` (currently `0001_initial.sql`, `0002_security_hardening.sql`, and `0003_wave1_storage_admin.sql`). Run this again after every update that adds a migration:

```bash
npx wrangler d1 migrations apply saltedfish-translator-db --remote
```

`0002_security_hardening.sql` adds the `sync_pending_blobs` upload-reservation table and binds Google OAuth state to the browser; `0003_wave1_storage_admin.sql` adds per-user quota overrides, activity/sync timestamps, account disable support, and `admin_audit_logs`. The Worker will not work correctly without them.

### 3. (Recommended) Set optional secrets

Encrypt R2 library blobs per-user at rest with a 32-byte base64 key:

```bash
openssl rand -base64 32 | npx wrangler secret put SYNC_ENCRYPTION_KEY
```

To enable **"Continue with Google"** sign-in:

1. In Google Cloud Console → **APIs & Services → OAuth consent screen**, configure your app name (`Salted Fish Translator`) and **publish the consent screen to Production** (leaving it in _Testing_ restricts login to manually listed test emails).
2. Under **Credentials → Create Credentials → OAuth client ID → Web application**:
   - Authorized JavaScript origin: `https://app.saltedfishstories.com`
   - Authorized redirect URI: `https://app.saltedfishstories.com/api/auth/google/callback`
3. Add the two secrets in Cloudflare (**Workers & Pages → saltedfish-translator → Settings → Variables and Secrets**) or via CLI:

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

Once deployed, `GET https://app.saltedfishstories.com/api/auth/me` will report `"providers": { "google": true }` and the **Continue with Google** button will appear automatically in the sign-in dialog.

### 4. Build and deploy

```bash
bun install --frozen-lockfile
bun run build:spa
npx wrangler deploy
```

`wrangler.jsonc` also registers an **hourly cron trigger** (`17 * * * *`). It runs `worker/maintenance.ts`, which purges expired sessions, OAuth states and stale rate-limit rows, and deletes abandoned (unreferenced, expired) staged R2 uploads. No extra setup is needed — `wrangler deploy` creates the trigger.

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

Trigger the scheduled maintenance locally with `npx wrangler dev --test-scheduled` and `curl "http://127.0.0.1:8787/__scheduled?cron=17+*+*+*+*"`.

---

## Storage Tiers, 90-Day Inactivity Purge & Owner Admin Portal

Migration `0003_wave1_storage_admin.sql` adds per-user storage quota overrides, activity/sync timestamps, account disablement, and the `admin_audit_logs` table. Apply it before deploying:

```bash
npx wrangler d1 migrations apply saltedfish-translator-db --remote
```

### Storage Quotas & Inactivity Policy

- **Plan defaults:** `free` = **50 MiB** (overrideable with `FREE_STORAGE_QUOTA_BYTES`), `reader` = **250 MiB**, `pro` = **1 GiB**. Individual accounts can also receive a per-user `quota_bytes` override from `/admin`.
- **Over-quota safety:** Accounts that exceed a lowered cap can still download, shrink, or delete their cloud library; only non-shrinking uploads over quota return `413`.
- **Base64 cover protection:** Inline `data:image/...;base64,...` covers larger than 64 KiB stay on the user's device and are excluded from Cloud Sync uploads.
- **90-day free inactivity purge:** The hourly cron (`worker/maintenance.ts`) removes stale cloud backups for `free` accounts whose `last_synced_at` and `last_active_at` are both older than 90 days. Accounts themselves are never deleted, and paid plans (`reader`, `pro`) are exempt.

### Unlocking the Owner Admin Portal (`/admin`)

The `/admin` dashboard and `/api/admin/*` endpoints are locked down by default (`403 FORBIDDEN`) until you configure the `ADMIN_EMAILS` Cloudflare Worker secret with a comma-separated list of owner emails (never commit admin emails to `wrangler.jsonc`):

```bash
npx wrangler secret put ADMIN_EMAILS
# Example value: owner@saltedfishstories.com
```

Only account metadata, counts, and byte usage are ever exposed by `/api/admin/*`—private user books, chapters, and R2 blobs are never returned. For defense in depth, you can optionally place a **Cloudflare Zero Trust Access** policy in front of `https://app.saltedfishstories.com/admin*` requiring email OTP or hardware key authentication before requests even reach the Worker.
