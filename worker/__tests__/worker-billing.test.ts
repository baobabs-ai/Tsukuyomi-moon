// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultManagedAIModel } from '../../src/services/ai/core/managed-ai';
import { resolveModelLimits } from '../../src/services/ai/model-limits/resolve';
import { handleWorkerRequest } from '../index';
import { createStripeClient, STRIPE_API_VERSION, verifyStripeWebhookEvent } from '../stripe-client';
import type { R2Bucket, WalletSnapshot, WorkerEnv, WorkerExecutionContext } from '../types';
import { apiRequest, createTestEnv, extractSessionCookie } from './harness';

const DAY_MS = 24 * 60 * 60 * 1000;

function createAwaitableCtx(): { ctx: WorkerExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
    },
    async flush() {
      while (pending.length > 0) {
        const batch = pending.splice(0, pending.length);
        await Promise.all(batch);
      }
    },
  };
}

describe('Wave 2 PR 2.1 Billing Ledger, OpenRouter Managed Proxy & Turnstile Starter Trial', () => {
  let sqlite: DatabaseSync;
  let r2: R2Bucket & { store: Map<string, string> };
  let env: WorkerEnv;

  beforeEach(() => {
    ({ sqlite, r2, env } = createTestEnv());
    env.OPENROUTER_API_KEY = 'sk-or-v1-test-secret-key';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sqlite.close();
  });

  async function registerUser(
    email: string,
    options: {
      password?: string;
      displayName?: string;
      turnstileToken?: string;
      referralCode?: string;
      ip?: string;
    } = {},
  ) {
    const res = await handleWorkerRequest(
      apiRequest('/api/auth/register', {
        method: 'POST',
        headers: options.ip ? { 'cf-connecting-ip': options.ip } : undefined,
        body: {
          email,
          password: options.password ?? 'StrongPassword123!',
          ...(options.displayName ? { displayName: options.displayName } : {}),
          ...(options.turnstileToken !== undefined
            ? { turnstileToken: options.turnstileToken }
            : {}),
          ...(options.referralCode !== undefined ? { referralCode: options.referralCode } : {}),
        },
      }),
      env,
    );
    const json = (await res.json()) as {
      user?: { id: string; email: string };
      trialGranted?: boolean;
      code?: string;
    };
    return { res, json, cookie: extractSessionCookie(res), userId: json.user?.id ?? '' };
  }

  describe('Turnstile verification, starter trial anti-abuse & referral attribution', () => {
    it('grants 100 starter credits on signup, enforces Turnstile when configured, and blocks Gmail alias + IP farming', async () => {
      // 1) With TURNSTILE_SECRET_KEY configured, missing or failed token is rejected with 403 TURNSTILE_FAILED
      env.TURNSTILE_SECRET_KEY = 'turnstile-test-secret';
      const missingToken = await registerUser('bot@example.com');
      expect(missingToken.res.status).toBe(403);
      expect(missingToken.json.code).toBe('TURNSTILE_FAILED');

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
      );
      const badToken = await registerUser('bot@example.com', { turnstileToken: 'bad-token' });
      expect(badToken.res.status).toBe(403);
      expect(badToken.json.code).toBe('TURNSTILE_FAILED');

      // Valid Turnstile response succeeds and grants 100_000 starter microcredits
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, hostname: 'app.saltedfishstories.com' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const first = await registerUser('Jane.Doe+trial1@gmail.com', {
        turnstileToken: 'valid-token-1',
        ip: '203.0.113.50',
      });
      expect(first.res.status).toBe(201);
      expect(first.json.trialGranted).toBe(true);

      const balRes = await handleWorkerRequest(
        apiRequest('/api/billing/balance', { cookie: first.cookie }),
        env,
      );
      expect(balRes.status).toBe(200);
      const bal = (await balRes.json()) as WalletSnapshot & {
        trialClaimedAt: number | null;
        referralCode: string | null;
      };
      expect(bal.starterBalanceMicro).toBe(100_000);
      expect(bal.availableForStarterModelsMicro).toBe(100_000);
      expect(bal.availableForStandardMicro).toBe(0);
      expect(bal.trialClaimedAt).not.toBeNull();
      expect(typeof bal.referralCode).toBe('string');
      expect(bal.referralCode!.length).toBeGreaterThanOrEqual(6);

      // Turnstile disabled -> bypassed cleanly for remaining anti-abuse checks
      delete env.TURNSTILE_SECRET_KEY;

      // 2) Same canonical Gmail address (dots + +alias + googlemail.com) registers cleanly
      //    but receives NO second starter grant!
      const aliasDup = await registerUser('janedoe+alt@googlemail.com', { ip: '203.0.113.51' });
      expect(aliasDup.res.status).toBe(201);
      expect(aliasDup.json.trialGranted).toBe(false);
      const aliasBal = (await (
        await handleWorkerRequest(
          apiRequest('/api/billing/balance', { cookie: aliasDup.cookie }),
          env,
        )
      ).json()) as WalletSnapshot;
      expect(aliasBal.starterBalanceMicro).toBe(0);

      // 3) Per-IP 30-day cap: max 2 grants per IP (2nd distinct email on .50 succeeds, 3rd gets 0)
      const secondOnIp = await registerUser('second@example.com', { ip: '203.0.113.50' });
      expect(secondOnIp.res.status).toBe(201);
      expect(secondOnIp.json.trialGranted).toBe(true);

      const thirdOnIp = await registerUser('third@example.com', { ip: '203.0.113.50' });
      expect(thirdOnIp.res.status).toBe(201);
      expect(thirdOnIp.json.trialGranted).toBe(false);
      const thirdBal = (await (
        await handleWorkerRequest(
          apiRequest('/api/billing/balance', { cookie: thirdOnIp.cookie }),
          env,
        )
      ).json()) as WalletSnapshot;
      expect(thirdBal.starterBalanceMicro).toBe(0);

      // After 31 days elapse, IP window resets and a new account on .50 can claim again
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * DAY_MS);
      const afterReset = await registerUser('fourth@example.com', { ip: '203.0.113.50' });
      expect(afterReset.res.status).toBe(201);
      expect(afterReset.json.trialGranted).toBe(true);
    });

    it('attributes valid referral codes on register and Google OAuth while rejecting self-referrals', async () => {
      const referrer = await registerUser('Alice.Smith@gmail.com', { ip: '198.51.100.1' });
      const refBal = (await (
        await handleWorkerRequest(
          apiRequest('/api/billing/balance', { cookie: referrer.cookie }),
          env,
        )
      ).json()) as { referralCode: string };
      const code = refBal.referralCode;
      expect(code).toBeTruthy();

      // Self-referral via canonical Gmail alias must be ignored (no referral row created)
      const selfAlt = await registerUser('alicesmith+self@gmail.com', {
        referralCode: code,
        ip: '198.51.100.2',
      });
      expect(selfAlt.res.status).toBe(201);
      const selfRow = sqlite
        .prepare('SELECT id FROM referrals WHERE referee_user_id = ?')
        .get(selfAlt.userId);
      expect(selfRow).toBeUndefined();

      // Legitimate password signup with referralCode records signed_up referral
      const friend = await registerUser('friend@example.com', {
        referralCode: code.toLowerCase(),
        ip: '198.51.100.3',
      });
      expect(friend.res.status).toBe(201);
      const refRow = sqlite
        .prepare(
          'SELECT referrer_user_id, referee_user_id, status FROM referrals WHERE referee_user_id = ?',
        )
        .get(friend.userId) as {
        referrer_user_id: string;
        referee_user_id: string;
        status: string;
      };
      expect(refRow).toEqual({
        referrer_user_id: referrer.userId,
        referee_user_id: friend.userId,
        status: 'signed_up',
      });

      // Google OAuth with ?ref=<code> attributes referral + grants starter credits + sets email_verified_at
      env.GOOGLE_CLIENT_ID = 'google-client-id';
      env.GOOGLE_CLIENT_SECRET = 'google-client-secret';
      const startRes = await handleWorkerRequest(
        apiRequest(`/api/auth/google?ref=${encodeURIComponent(code)}`),
        env,
      );
      expect(startRes.status).toBe(302);
      const state = new URL(startRes.headers.get('location')!).searchParams.get('state')!;
      const binding = /sf_oauth_binding=([^;]+)/.exec(
        startRes.headers.get('set-cookie') ?? '',
      )![1]!;

      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 }),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              sub: 'google-ref-sub-1',
              email: 'google-friend@example.com',
              email_verified: true,
              name: 'Google Friend',
            }),
            { status: 200 },
          ),
        );

      const cbRes = await handleWorkerRequest(
        apiRequest(`/api/auth/google/callback?code=c&state=${encodeURIComponent(state)}`, {
          cookie: `sf_oauth_binding=${binding}`,
          headers: { 'cf-connecting-ip': '198.51.100.4' },
        }),
        env,
      );
      expect(cbRes.status).toBe(302);
      const googleCookie = extractSessionCookie(cbRes);
      const googleBal = (await (
        await handleWorkerRequest(apiRequest('/api/billing/balance', { cookie: googleCookie }), env)
      ).json()) as WalletSnapshot & { trialClaimedAt: number | null };
      expect(googleBal.starterBalanceMicro).toBe(100_000);
      expect(googleBal.trialClaimedAt).not.toBeNull();

      const googleUser = sqlite
        .prepare(
          'SELECT id, email_verified_at, referred_by_user_id FROM users WHERE google_sub = ?',
        )
        .get('google-ref-sub-1') as {
        id: string;
        email_verified_at: number | null;
        referred_by_user_id: string | null;
      };
      expect(googleUser.email_verified_at).not.toBeNull();
      expect(googleUser.referred_by_user_id).toBe(referrer.userId);
    });
  });

  describe('OpenRouter Managed AI Proxy & Billing API', () => {
    it('serves curated models and enforces auth, allowlist (400), starter/balance (402), and freeze (403)', async () => {
      // Catalog metadata is public. Wallets and completions still require a session.
      expect((await handleWorkerRequest(apiRequest('/api/billing/balance'), env)).status).toBe(401);
      expect((await handleWorkerRequest(apiRequest('/api/managed-ai/v1/models'), env)).status).toBe(
        200,
      );
      expect(
        (
          await handleWorkerRequest(
            apiRequest('/api/managed-ai/v1/chat/completions', { method: 'POST' }),
            env,
          )
        ).status,
      ).toBe(401);

      const user = await registerUser('reader@example.com', { ip: '198.51.100.20' });

      // Curated models list is OpenAI-compatible with tier/starterEligible metadata
      const modelsRes = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/models', { cookie: user.cookie }),
        env,
      );
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as {
        object: string;
        data: Array<{ id: string; starterEligible: boolean; tier: string }>;
      };
      expect(modelsJson.object).toBe('list');
      expect(
        modelsJson.data.some((m) => m.id === 'google/gemini-3.6-flash' && m.starterEligible),
      ).toBe(true);
      expect(
        modelsJson.data.some((m) => m.id === 'google/gemini-4-hydrogen' && !m.starterEligible),
      ).toBe(true);

      // Non-allowlisted model -> 400 MODEL_NOT_ALLOWED
      const badModelRes = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie: user.cookie,
          body: { model: 'evil/unlisted-model', messages: [{ role: 'user', content: 'hi' }] },
        }),
        env,
      );
      expect(badModelRes.status).toBe(400);
      expect(((await badModelRes.json()) as { code: string }).code).toBe('MODEL_NOT_ALLOWED');

      // Starter-only user trying a non-starter model (google/gemini-2.5-pro) -> 402 INSUFFICIENT_CREDITS
      const proBlocked = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie: user.cookie,
          body: {
            model: 'google/gemini-2.5-pro',
            messages: [{ role: 'user', content: 'Translate this' }],
            max_tokens: 1000,
          },
        }),
        env,
      );
      expect(proBlocked.status).toBe(402);
      const proErr = (await proBlocked.json()) as {
        code: string;
        starterEligible: boolean;
        balance: WalletSnapshot;
        error: { code: string; message: string };
      };
      expect(proErr.code).toBe('INSUFFICIENT_CREDITS');
      expect(proErr.error.code).toBe('INSUFFICIENT_CREDITS');
      expect(proErr.starterEligible).toBe(false);
      expect(proErr.balance.starterBalanceMicro).toBe(100_000);
      expect(proErr.balance.availableForStandardMicro).toBe(0);

      // Frozen account -> 403 ACCOUNT_FROZEN even on starter-eligible model
      await env.CREDIT_LEDGER!.getByName(user.userId).setFrozen(true);
      const frozenRes = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie: user.cookie,
          body: {
            model: 'google/gemini-2.5-flash',
            messages: [{ role: 'user', content: 'hello' }],
          },
        }),
        env,
      );
      expect(frozenRes.status).toBe(403);
      expect(((await frozenRes.json()) as { code: string }).code).toBe('ACCOUNT_FROZEN');
    });

    it('proxies streaming SSE without buffering, ignores comments & duplicate finish_reason, and settles exact usage.cost', async () => {
      const user = await registerUser('streamer@example.com', { ip: '198.51.100.30' });
      const preset = createDefaultManagedAIModel();
      const limits = await resolveModelLimits(preset);
      const { ctx, flush } = createAwaitableCtx();

      const sseChunks = [
        ': OPENROUTER PROCESSING\n\n',
        'data: {"id":"gen-stream-99","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello "},"finish_reason":null}]}\n\n',
        'data: {"id":"gen-stream-99","choices":[{"index":0,"delta":{"content":"world"},"finish_reason":"stop"}]}\n\n',
        // OpenRouter 2026 repeats finish_reason on the final usage chunk before [DONE]
        'data: {"id":"gen-stream-99","choices":[{"index":0,"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":15,"total_tokens":135,"cost":0.004}}\n\n',
        'data: [DONE]\n\n',
      ];
      const encoder = new TextEncoder();
      const upstreamStream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of sseChunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      });

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(upstreamStream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'x-generation-id': 'gen-stream-99',
          },
        }),
      );

      const res = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie: user.cookie,
          body: {
            model: preset.model,
            stream: true,
            max_tokens: limits.maxOutput,
            messages: [{ role: 'user', content: 'Translate: こんにちは' }],
          },
        }),
        env,
        ctx,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      expect(res.headers.get('x-generation-id')).toBe('gen-stream-99');

      // Verify OpenRouter headers & hashed user attribution (never raw userId or deprecated usage flags)
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
      expect(calledUrl).toBe('https://openrouter.ai/api/v1/chat/completions');
      const headers = new Headers((calledInit as RequestInit).headers);
      expect(headers.get('authorization')).toBe('Bearer sk-or-v1-test-secret-key');
      expect(headers.get('http-referer')).toBe('https://app.saltedfishstories.com');
      expect(headers.get('x-openrouter-title')).toBe('Salted Fish Translator');
      const sentBody = JSON.parse((calledInit as RequestInit).body as string) as Record<
        string,
        unknown
      >;
      expect(sentBody.max_tokens).toBe(preset.maxOutputTokens);
      expect(typeof sentBody.user).toBe('string');
      expect((sentBody.user as string).length).toBe(24);
      expect(sentBody.user).not.toBe(user.userId);
      expect(sentBody.usage).toBeUndefined();
      expect(sentBody.stream_options).toBeUndefined();

      // Consume the stream verbatim and await waitUntil settlement
      const receivedText = await res.text();
      expect(receivedText).toBe(sseChunks.join(''));
      await flush();

      // 0.004 USD * 1.35 * 1_000_000 = 5_400 microcredits deducted from starter_balance
      const bal = (await (
        await handleWorkerRequest(apiRequest('/api/billing/balance', { cookie: user.cookie }), env)
      ).json()) as WalletSnapshot;
      expect(bal.activeHoldsMicro).toBe(0);
      expect(bal.starterBalanceMicro).toBe(100_000 - 5_400);

      // Ledger lists both starter_grant and usage entry
      const ledgerRes = await handleWorkerRequest(
        apiRequest('/api/billing/ledger?limit=10&offset=0', { cookie: user.cookie }),
        env,
      );
      expect(ledgerRes.status).toBe(200);
      const ledgerJson = (await ledgerRes.json()) as {
        total: number;
        entries: Array<{ kind: string; totalDeltaMicro: number }>;
      };
      expect(ledgerJson.total).toBe(2);
      expect(ledgerJson.entries[0]?.kind).toBe('usage');
      expect(ledgerJson.entries[0]?.totalDeltaMicro).toBe(-5_400);
      expect(ledgerJson.entries[1]?.kind).toBe('starter_grant');
      expect(ledgerJson.entries[1]?.totalDeltaMicro).toBe(100_000);
    });

    it('uses the tighter of two output limits, including a request shorter than the usual floor', async () => {
      const user = await registerUser('short-reply@example.com');
      const { ctx, flush } = createAwaitableCtx();
      const upstream = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(Response.json({ choices: [], usage: { cost: 0 } }));
      const result = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie: user.cookie,
          body: {
            model: 'openai/gpt-4.1-mini',
            messages: [{ role: 'user', content: 'Hello' }],
            max_tokens: 7,
            max_completion_tokens: 512,
          },
        }),
        env,
        ctx,
      );
      expect(result.status).toBe(200);
      const body = JSON.parse(upstream.mock.calls[0]![1]?.body as string);
      expect(body.max_completion_tokens).toBe(7);
      expect(body.max_tokens).toBeUndefined();
      await flush();
    });

    it('fits the forwarded output to spendable credit and releases it on a provider error', async () => {
      const user = await registerUser('small-wallet@example.com');
      const ledger = env.CREDIT_LEDGER!.getByName(user.userId);
      const { ctx, flush } = createAwaitableCtx();
      await ledger.reserveHold({
        holdId: 'other-request',
        estimatedMicro: 97_000,
        model: 'openai/gpt-4.1-mini',
        starterEligible: true,
      });
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: 400,
              message: 'private user text',
              metadata: { raw: 'secret upstream payload' },
            },
          },
          { status: 400, headers: { 'x-request-id': 'req-12345' } },
        ),
      );
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const send = () =>
        handleWorkerRequest(
          apiRequest('/api/managed-ai/v1/chat/completions', {
            method: 'POST',
            cookie: user.cookie,
            body: {
              model: 'openai/gpt-4.1-mini',
              messages: [{ role: 'user', content: 'hello' }],
              reasoning_effort: 'low',
            },
          }),
          env,
          ctx,
        );
      expect((await send()).status).toBe(400);
      const forwarded = JSON.parse(fetchSpy.mock.calls[0]![1]?.body as string);
      expect(forwarded.max_tokens).toBeGreaterThanOrEqual(256);
      expect(forwarded.max_tokens).toBeLessThan(8192);
      expect(Math.ceil(1.35 * (80 * 0.4 + forwarded.max_tokens * 1.6))).toBeLessThanOrEqual(3000);
      expect(forwarded.reasoning_effort).toBeUndefined();
      await flush();
      expect(JSON.stringify(log.mock.calls)).toContain('req-12345');
      expect(JSON.stringify(log.mock.calls)).not.toMatch(
        /private user text|secret upstream payload/,
      );
      expect((await ledger.getBalance()).activeHoldsMicro).toBe(97_000);
      await ledger.reserveHold({
        holdId: 'another-request',
        estimatedMicro: 2500,
        model: 'openai/gpt-4.1-mini',
        starterEligible: true,
      });
      const denied = await send();
      expect(denied.status).toBe(402);
      expect(await denied.json()).toMatchObject({
        requiredMicro: 1000,
        balance: { availableForStarterModelsMicro: 500 },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('starts a second reader while a book is streaming, and only bills admitted calls', async () => {
      const book = await registerUser('book@example.test', { ip: '198.51.100.70' });
      const reader = await registerUser('reader@example.test', { ip: '198.51.100.71' });
      const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
      const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
        const { messages } = JSON.parse(init!.body as string) as { messages: { content: string }[] };
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                streams.set(messages[0]!.content, c);
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          ),
        );
      });
      const { ctx, flush } = createAwaitableCtx();
      const send = (cookie: string, label: string, signal?: AbortSignal) => {
        const request = apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie,
          body: {
            model: 'openai/gpt-4.1-mini',
            stream: true,
            max_tokens: 256,
            messages: [{ role: 'user', content: label }],
          },
        });
        return handleWorkerRequest(signal ? new Request(request, { signal }) : request, env, ctx);
      };
      const ledger = env.CREDIT_LEDGER!.getByName(book.userId);
      const first = await send(book.cookie, 'one');
      const second = await send(book.cookie, 'two');
      const held = (await ledger.getBalance()).activeHoldsMicro;
      const queue = env.MANAGED_QUEUE!.getByName('openrouter');
      const enter = vi.spyOn(queue, 'enter');
      const third = send(book.cookie, 'three');
      const abort = new AbortController();
      const cancelled = send(book.cookie, 'cancel', abort.signal);
      await vi.waitFor(() => expect(enter).toHaveBeenCalledTimes(2));
      expect((await ledger.getBalance()).activeHoldsMicro).toBe(held);
      const other = await send(reader.cookie, 'reader');
      expect(other.status).toBe(200);
      expect([...streams.keys()]).toEqual(['one', 'two', 'reader']);
      abort.abort();
      expect((await cancelled).status).toBe(499);
      // A stream is still active after the HTTP headers arrive. Free its slot at EOF.
      const complete = (label: string) => {
        const stream = streams.get(label)!;
        stream.enqueue(new TextEncoder().encode('data: {"usage":{"cost":0.001}}\n\n'));
        stream.close();
      };
      complete('one');
      await first.text();
      const admitted = await third;
      expect(admitted.status).toBe(200);
      expect(upstream).toHaveBeenCalledTimes(4);
      for (const label of ['two', 'three', 'reader']) complete(label);
      await Promise.all([second.text(), admitted.text(), other.text()]);
      await flush();
      expect((await ledger.getBalance()).activeHoldsMicro).toBe(0);
      expect((await ledger.getBalance()).starterBalanceMicro).toBe(100000 - 3 * 1350);
    });

    it('settles non-streaming completions, releases holds on upstream errors (preserving Retry-After), and never leaks upstream 402 as user 402', async () => {
      const user = await registerUser('nonstream@example.com', { ip: '198.51.100.31' });
      const { ctx, flush } = createAwaitableCtx();

      // 1) Non-streaming 200 OK settles immediately
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'gen-sync-1',
            choices: [{ index: 0, message: { role: 'assistant', content: 'Done' } }],
            usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, cost: 0.002 },
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-generation-id': 'gen-sync-1',
            },
          },
        ),
      );

      const okRes = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie: user.cookie,
          body: {
            model: 'google/gemini-2.5-flash',
            stream: false,
            max_tokens: 200,
            messages: [{ role: 'user', content: 'Hi' }],
          },
        }),
        env,
        ctx,
      );
      expect(okRes.status).toBe(200);
      await flush();

      const bal1 = (await (
        await handleWorkerRequest(apiRequest('/api/billing/balance', { cookie: user.cookie }), env)
      ).json()) as WalletSnapshot;
      // 0.002 * 1.35 * 1_000_000 = 2_700 microcredits
      expect(bal1.starterBalanceMicro).toBe(100_000 - 2_700);
      expect(bal1.activeHoldsMicro).toBe(0);

      // 2) Upstream 429 releases hold immediately and preserves Retry-After
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Provider rate limit' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '12' },
        }),
      );
      const rateRes = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie: user.cookie,
          body: {
            model: 'google/gemini-2.5-flash',
            messages: [{ role: 'user', content: 'Hi again' }],
          },
        }),
        env,
        ctx,
      );
      expect(rateRes.status).toBe(429);
      expect(rateRes.headers.get('retry-after')).toBe('12');
      await flush();

      // 3) Upstream 402 (OpenRouter platform key exhausted) maps to 503 (never confuses user with 402)
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'OpenRouter credits exhausted' } }), {
          status: 402,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const platformErr = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie: user.cookie,
          body: {
            model: 'openai/gpt-4.1-mini',
            messages: [{ role: 'user', content: 'Hi third' }],
          },
        }),
        env,
        ctx,
      );
      expect(platformErr.status).toBe(503);
      await flush();

      // Balance unchanged and zero active holds remain
      const bal2 = (await (
        await handleWorkerRequest(apiRequest('/api/billing/balance', { cookie: user.cookie }), env)
      ).json()) as WalletSnapshot;
      expect(bal2.starterBalanceMicro).toBe(100_000 - 2_700);
      expect(bal2.activeHoldsMicro).toBe(0);
    });

    it('aborts upstream fetch on client disconnect mid-stream and leaves generation_id hold for DO alarm reconciliation', async () => {
      const user = await registerUser('disconnect@example.com', { ip: '198.51.100.32' });
      const { ctx, flush } = createAwaitableCtx();

      let capturedSignal: AbortSignal | undefined;
      const encoder = new TextEncoder();
      const slowStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"id":"gen-disc-1","choices":[{"index":0,"delta":{"content":"part 1"}}]}\n\n',
            ),
          );
          // Leave stream open to simulate client cancelling before completion
        },
      });

      vi.spyOn(globalThis, 'fetch').mockImplementationOnce((_url, init) => {
        capturedSignal = init?.signal ?? undefined;
        return Promise.resolve(
          new Response(slowStream, {
            status: 200,
            headers: {
              'content-type': 'text/event-stream; charset=utf-8',
              'x-generation-id': 'gen-disc-1',
            },
          }),
        );
      });

      const res = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie: user.cookie,
          body: {
            model: 'google/gemini-2.5-flash',
            stream: true,
            max_tokens: 500,
            messages: [{ role: 'user', content: 'Long chapter' }],
          },
        }),
        env,
        ctx,
      );
      expect(res.status).toBe(200);

      // Read first chunk then disconnect
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      await reader.cancel();
      await flush();

      expect(capturedSignal?.aborted).toBe(true);
      // Hold remains active with generation_id attached so DO alarm can settle non-cancelable provider cost
      const bal = (await (
        await handleWorkerRequest(apiRequest('/api/billing/balance', { cookie: user.cookie }), env)
      ).json()) as WalletSnapshot;
      expect(bal.activeHoldsMicro).toBeGreaterThan(0);

      // Alarm runs after hold TTL expires: first gets 404 (defers +30s), then 200 with $0.003 cost
      const ledgerCore = env.CREDIT_LEDGER!.getByName(user.userId) as unknown as {
        reconcileExpiredHolds(
          now?: number,
        ): Promise<{ settled: number; deferred: number; released: number }>;
      };
      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('pending', { status: 404 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ data: { id: 'gen-disc-1', total_cost: 0.003 } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      const afterTtl = Date.now() + 185_000;
      expect(await ledgerCore.reconcileExpiredHolds(afterTtl)).toEqual({
        settled: 0,
        deferred: 1,
        released: 0,
      });
      expect(await ledgerCore.reconcileExpiredHolds(afterTtl + 35_000)).toEqual({
        settled: 1,
        deferred: 0,
        released: 0,
      });

      const finalBal = (await (
        await handleWorkerRequest(apiRequest('/api/billing/balance', { cookie: user.cookie }), env)
      ).json()) as WalletSnapshot;
      expect(finalBal.activeHoldsMicro).toBe(0);
      // 0.003 USD * 1.35 * 1_000_000 = 4_050 microcredits
      expect(finalBal.starterBalanceMicro).toBe(100_000 - 4_050);
    });

    it('strips OpenRouter allowlist-bypass/amplification params, clamps max_tokens, and settles immediately if client cancels after usage.cost', async () => {
      const user = await registerUser('hardened-or@example.com', { ip: '198.51.100.33' });
      const { ctx, flush } = createAwaitableCtx();
      // Give ample topup so 32_768 max_tokens hold passes
      await env.CREDIT_LEDGER!.getByName(user.userId).grantCredits({
        txId: 'topup:or-hardening',
        kind: 'topup',
        topupDeltaMicro: 500_000,
      });

      const encoder = new TextEncoder();
      const danglingStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"id":"gen-done-cancel","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"cost":0.002}}\n\ndata: [DONE]\n\n',
            ),
          );
          // Keep upstream open so client cancel rejects pipeTo before flush() runs
        },
      });

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(danglingStream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'x-generation-id': 'gen-done-cancel',
          },
        }),
      );

      const res = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie: user.cookie,
          body: {
            model: 'google/gemini-2.5-flash',
            stream: true,
            temperature: 0.4,
            reasoning_effort: 'low',
            max_tokens: 999_999,
            max_completion_tokens: 500_000,
            // Malicious OpenRouter routing/plugin/multiplier bypass attempts
            models: ['anthropic/claude-opus-4'],
            plugins: [{ id: 'web' }],
            preset: '@preset/expensive',
            route: 'fallback',
            provider: { order: ['OpenAI'] },
            transforms: ['middle-out'],
            n: 8,
            web_search_options: { search_context_size: 'high' },
            messages: [{ role: 'user', content: 'Hello' }],
          },
        }),
        env,
        ctx,
      );
      expect(res.status).toBe(200);

      // Verify forwarded payload preserved validated reasoning_effort, stripped bypass fields, & clamped token caps
      const sentBody = JSON.parse(
        (fetchSpy.mock.calls[0]![1] as RequestInit).body as string,
      ) as Record<string, unknown>;
      expect(sentBody.model).toBe('google/gemini-3.6-flash');
      expect(sentBody.temperature).toBe(0.4);
      expect(sentBody.provider).toEqual({ max_price: { prompt: '0.75', completion: '3.75' } });
      expect(sentBody.reasoning_effort).toBe('low');
      expect(sentBody.max_tokens).toBeUndefined();
      expect(sentBody.max_completion_tokens).toBe(32_768);
      for (const forbidden of [
        'models',
        'plugins',
        'preset',
        'route',
        'transforms',
        'n',
        'web_search_options',
      ]) {
        expect(sentBody[forbidden]).toBeUndefined();
      }

      // Client reads the [DONE] chunk and cancels immediately before upstream EOF -> must settle immediately!
      const reader = res.body!.getReader();
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      await reader.cancel();
      await flush();

      const bal = (await (
        await handleWorkerRequest(apiRequest('/api/billing/balance', { cookie: user.cookie }), env)
      ).json()) as WalletSnapshot;
      expect(bal.activeHoldsMicro).toBe(0);
      // 0.002 USD * 1.35 * 1_000_000 = 2_700 microcredits charged immediately
      expect(bal.starterBalanceMicro).toBe(100_000 - 2_700);

      // Arbitrary invalid reasoning_effort values MUST be stripped rather than forwarded
      fetchSpy.mockClear();
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'gen-bad-effort',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.001 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
      const res2 = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie: user.cookie,
          body: {
            model: 'google/gemini-2.5-flash',
            stream: false,
            reasoning_effort: 'extreme',
            messages: [{ role: 'user', content: 'Test invalid effort' }],
          },
        }),
        env,
        ctx,
      );
      expect(res2.status).toBe(200);
      const sentBody2 = JSON.parse(
        (fetchSpy.mock.calls[0]![1] as RequestInit).body as string,
      ) as Record<string, unknown>;
      expect(sentBody2.reasoning_effort).toBeUndefined();
    });

    it('replaces provisional-only DeepSeek V3 0324 with DeepSeek V4.1 Flash and logs safe OpenRouter metadata on 402', async () => {
      const modelsRes = await handleWorkerRequest(apiRequest('/api/managed-ai/v1/models'), env);
      expect(modelsRes.status).toBe(200);
      const modelsPayload = (await modelsRes.json()) as {
        data: Array<{
          id: string;
          name: string;
          starterEligible: boolean;
          supportsReasoning: boolean;
        }>;
      };
      expect(
        modelsPayload.data.find((m) => m.id === 'deepseek/deepseek-chat-v3-0324'),
      ).toBeUndefined();
      expect(modelsPayload.data).toContainEqual(
        expect.objectContaining({
          id: 'deepseek/deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          starterEligible: true,
        }),
      );

      const user = await registerUser('deepseek-migrate@example.com', { ip: '198.51.100.88' });
      const { ctx, flush } = createAwaitableCtx();
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'gen-ds-v41',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 12, completion_tokens: 4, cost: 0.0005 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
      const res = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie: user.cookie,
          body: {
            model: 'deepseek/deepseek-chat-v3-0324',
            stream: false,
            messages: [{ role: 'user', content: 'Translate' }],
          },
        }),
        env,
        ctx,
      );
      expect(res.status).toBe(200);
      const sentBody = JSON.parse(
        (fetchSpy.mock.calls[0]![1] as RequestInit).body as string,
      ) as Record<string, unknown>;
      expect(sentBody.model).toBe('deepseek/deepseek-v4.1-flash');
      await flush();

      // Upstream 402 with OpenRouter limit_source / reason metadata logs allowlisted values only
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: 402,
              message: 'SECRET_PROMPT_ECHO should never be logged',
              metadata: {
                limit_source: 'openrouter_credits',
                reason: 'weight_exceeds_budget',
              },
            },
          }),
          {
            status: 402,
            headers: { 'content-type': 'application/json', 'x-request-id': 'req-402-1' },
          },
        ),
      );
      const errRes = await handleWorkerRequest(
        apiRequest('/api/managed-ai/v1/chat/completions', {
          method: 'POST',
          cookie: user.cookie,
          body: {
            model: 'deepseek/deepseek-v4.1-flash',
            stream: false,
            messages: [{ role: 'user', content: 'Hi' }],
          },
        }),
        env,
        ctx,
      );
      expect(errRes.status).toBe(503);
      await flush();
      expect(errSpy).toHaveBeenCalledWith(
        '[managed-ai] OpenRouter request failed',
        expect.objectContaining({
          model: 'deepseek/deepseek-v4.1-flash',
          status: 402,
          code: 402,
          limitSource: 'openrouter_credits',
          reason: 'weight_exceeds_budget',
          requestId: 'req-402-1',
        }),
      );
      expect(JSON.stringify(errSpy.mock.calls)).not.toContain('SECRET_PROMPT_ECHO');
    });
  });

  // Reference r2 to ensure test harness fixture stays wired cleanly
  it('retains existing R2 bucket isolation and initializes Workers-safe Stripe v23 client + webhook verifier', async () => {
    expect(r2.store.size).toBe(0);
    expect(STRIPE_API_VERSION).toBe('2026-09-30.endive');
    const stripe = createStripeClient('sk_test_123');
    const payload = JSON.stringify({ id: 'evt_test_1', object: 'event', type: 'invoice.paid' });
    const secret = 'whsec_test_secret_12345';
    const sig = await stripe.webhooks.generateTestHeaderStringAsync({
      payload,
      secret,
    });
    const event = await verifyStripeWebhookEvent(payload, sig, secret);
    expect(event.id).toBe('evt_test_1');
    expect(event.type).toBe('invoice.paid');
  });
});
