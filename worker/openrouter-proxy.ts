import { sha256Hex } from './crypto';
import { errorResponse, jsonResponse, parseJsonBody } from './http';
import {
  computeBilledMicro,
  estimateHoldMicro,
  getManagedModel,
  listManagedModels,
  resolveCostMultiplier,
} from './managed-models';
import { ensureUserReferralCode } from './turnstile';
import type {
  CreditLedgerRpc,
  ManagedModelDto,
  PublicUser,
  WalletSnapshot,
  WorkerEnv,
  WorkerExecutionContext,
} from './types';

const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
const OPENROUTER_REFERER = 'https://app.saltedfishstories.com';
const OPENROUTER_TITLE = 'Salted Fish Translator';
const MAX_CHAT_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB max completion request

interface ChatCompletionRequestBody {
  model?: unknown;
  messages?: unknown;
  stream?: unknown;
  max_tokens?: unknown;
  max_completion_tokens?: unknown;
  [key: string]: unknown;
}

interface ParsedUsage {
  cost?: unknown;
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
}

interface ParsedSseChunk {
  id?: unknown;
  usage?: ParsedUsage;
  error?: { message?: unknown; code?: unknown } | string;
  choices?: Array<{ error?: { message?: unknown } }>;
}

interface StreamAccountingState {
  generationId: string | null;
  costUsd: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  streamError: string | null;
}

function managedErrorResponse(
  status: number,
  code: string,
  message: string,
  errorType: string,
  extra?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse({ code, message, error: { code, message, type: errorType }, ...extra }, status, extraHeaders);
}

function emptyWalletSnapshot(): WalletSnapshot {
  return {
    subBalanceMicro: 0,
    subExpiresAt: 0,
    topupBalanceMicro: 0,
    starterBalanceMicro: 0,
    activeHoldsMicro: 0,
    availableForStandardMicro: 0,
    availableForStarterModelsMicro: 0,
    frozen: false,
  };
}

function extractChunkErrorMessage(chunk: ParsedSseChunk): string | null {
  if (typeof chunk.error === 'string' && chunk.error.trim()) return chunk.error.trim();
  if (chunk.error && typeof chunk.error === 'object' && typeof chunk.error.message === 'string') {
    return chunk.error.message;
  }
  const choiceErr = chunk.choices?.[0]?.error;
  return choiceErr && typeof choiceErr.message === 'string' ? choiceErr.message : null;
}

function toFiniteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function toOptionalNumber(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

function buildUsageMetadata(state: StreamAccountingState & { costUsd: number }): Record<string, unknown> {
  return {
    ...(state.generationId ? { generationId: state.generationId } : {}),
    openrouterCostUsd: state.costUsd,
    ...(state.promptTokens !== null ? { promptTokens: state.promptTokens } : {}),
    ...(state.completionTokens !== null ? { completionTokens: state.completionTokens } : {}),
    ...(state.streamError ? { streamError: state.streamError } : {}),
  };
}

function mapUpstreamErrorStatus(upstreamStatus: number): number {
  // Never confuse end-users with OpenRouter's own platform auth/billing errors (401/402/403).
  if (upstreamStatus === 401 || upstreamStatus === 402 || upstreamStatus === 403) return 503;
  if (upstreamStatus === 400 || upstreamStatus === 429 || upstreamStatus === 503) {
    return upstreamStatus;
  }
  return 502;
}

function parseJsonChunk(rawText: string): ParsedSseChunk | null {
  try {
    const candidate: unknown = JSON.parse(rawText);
    return candidate && typeof candidate === 'object' ? (candidate as ParsedSseChunk) : null;
  } catch {
    return null;
  }
}

function parseSseDataLine(rawLine: string): ParsedSseChunk | null {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  // Ignore empty lines and SSE keep-alive comments like `: OPENROUTER PROCESSING`.
  if (!line || line.startsWith(':') || !line.startsWith('data:')) return null;
  const payload = line.slice(5).trim();
  if (!payload || payload === '[DONE]') return null;
  return parseJsonChunk(payload);
}

function applyParsedChunk(
  chunk: ParsedSseChunk,
  state: StreamAccountingState,
  onNewGenId: (genId: string) => void,
): void {
  if (!state.generationId && typeof chunk.id === 'string' && chunk.id.trim()) {
    state.generationId = chunk.id.trim();
    onNewGenId(state.generationId);
  }
  const errMsg = extractChunkErrorMessage(chunk);
  if (errMsg) state.streamError = errMsg;

  // Do NOT terminate on first `finish_reason`; capture authoritative `usage.cost` on final chunk.
  const cost = toFiniteNonNegative(chunk.usage?.cost);
  if (cost !== null) {
    state.costUsd = cost;
    state.promptTokens = toOptionalNumber(chunk.usage?.prompt_tokens);
    state.completionTokens = toOptionalNumber(chunk.usage?.completion_tokens);
  }
}

async function handleNonStreamingResponse(params: {
  upstream: Response;
  ledger: CreditLedgerRpc;
  holdId: string;
  headerGenId: string | null;
  costMultiplier: number;
  ctx: WorkerExecutionContext;
}): Promise<Response> {
  const { upstream, ledger, holdId, headerGenId, costMultiplier, ctx } = params;
  const rawText = await upstream.text();
  const parsed = parseJsonChunk(rawText);
  const state: StreamAccountingState = {
    generationId: headerGenId,
    costUsd: null,
    promptTokens: null,
    completionTokens: null,
    streamError: null,
  };
  let discoveredGenId: string | null = null;
  if (parsed) {
    applyParsedChunk(parsed, state, (genId) => {
      discoveredGenId = genId;
    });
  }

  if (state.costUsd !== null) {
    await ledger.settleHold({
      holdId,
      actualMicro: computeBilledMicro(state.costUsd, costMultiplier),
      metadata: buildUsageMetadata({ ...state, costUsd: state.costUsd }),
    });
  } else if (state.streamError) {
    await ledger.settleHold({
      holdId,
      actualMicro: 0,
      metadata: { reason: 'upstream_body_error', streamError: state.streamError },
    });
  } else if (discoveredGenId) {
    ctx.waitUntil(ledger.attachGenerationId(holdId, discoveredGenId));
  } else if (!state.generationId) {
    await ledger.settleHold({ holdId, actualMicro: 0, metadata: { reason: 'non_stream_no_usage' } });
  }

  return new Response(rawText, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(state.generationId ? { 'X-Generation-Id': state.generationId } : {}),
    },
  });
}

function scheduleStreamSettlement(
  ledger: CreditLedgerRpc,
  holdId: string,
  state: StreamAccountingState,
  costMultiplier: number,
  ctx: WorkerExecutionContext,
): void {
  if (state.costUsd !== null) {
    ctx.waitUntil(
      ledger.settleHold({
        holdId,
        actualMicro: computeBilledMicro(state.costUsd, costMultiplier),
        metadata: buildUsageMetadata({ ...state, costUsd: state.costUsd }),
      }),
    );
    return;
  }
  if (!state.generationId) {
    ctx.waitUntil(
      ledger.settleHold({
        holdId,
        actualMicro: 0,
        metadata: {
          reason: state.streamError ? 'stream_error' : 'stream_no_usage',
          ...(state.streamError ? { streamError: state.streamError } : {}),
        },
      }),
    );
  }
  // If generationId is attached without inline usage (truncated stream), DO alarm reconciles via /generation.
}

function handleStreamingResponse(params: {
  upstream: Response;
  ledger: CreditLedgerRpc;
  holdId: string;
  headerGenId: string | null;
  costMultiplier: number;
  abortController: AbortController;
  ctx: WorkerExecutionContext;
}): Response {
  const { upstream, ledger, holdId, headerGenId, costMultiplier, abortController, ctx } = params;
  const decoder = new TextDecoder('utf-8');
  let lineBuffer = '';
  let settledOrScheduled = false;
  const state: StreamAccountingState = {
    generationId: headerGenId,
    costUsd: null,
    promptTokens: null,
    completionTokens: null,
    streamError: null,
  };

  const inspectLine = (rawLine: string): void => {
    const chunk = parseSseDataLine(rawLine);
    if (!chunk) return;
    applyParsedChunk(chunk, state, (genId) => {
      ctx.waitUntil(ledger.attachGenerationId(holdId, genId));
    });
  };

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      // Zero-buffering pass-through: enqueue immediately so Worker RAM stays O(1).
      controller.enqueue(chunk);
      lineBuffer += decoder.decode(chunk, { stream: true });
      const lines = lineBuffer.split('\n');
      lineBuffer = lines.pop() ?? '';
      for (const line of lines) inspectLine(line);
    },
    flush() {
      const tail = lineBuffer + decoder.decode();
      if (tail) {
        for (const line of tail.split('\n')) inspectLine(line);
      }
      settledOrScheduled = true;
      scheduleStreamSettlement(ledger, holdId, state, costMultiplier, ctx);
    },
  });

  const pipePromise = upstream.body!.pipeTo(transform.writable).catch(() => {
    abortController.abort();
    if (!settledOrScheduled && !state.generationId) {
      return ledger.settleHold({
        holdId,
        actualMicro: 0,
        metadata: { reason: 'client_disconnect_unattached' },
      });
    }
    return undefined;
  });
  ctx.waitUntil(pipePromise);

  return new Response(transform.readable, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(headerGenId ? { 'X-Generation-Id': headerGenId } : {}),
    },
  });
}

async function reserveChatHold(params: {
  ledger: CreditLedgerRpc;
  holdId: string;
  modelSpec: ManagedModelDto;
  body: ChatCompletionRequestBody;
  costMultiplier: number;
}): Promise<Response | null> {
  const { ledger, holdId, modelSpec, body, costMultiplier } = params;
  const estimatedMicro = estimateHoldMicro(
    modelSpec,
    body.messages,
    body.max_completion_tokens ?? body.max_tokens,
    costMultiplier,
  );
  const reservation = await ledger.reserveHold({
    holdId,
    estimatedMicro,
    model: modelSpec.id,
    starterEligible: modelSpec.starterEligible,
  });
  if (reservation.ok) return null;

  if (reservation.reason === 'frozen') {
    return managedErrorResponse(
      403,
      'ACCOUNT_FROZEN',
      'Your managed AI credit account is currently frozen.',
      'billing_error',
      { balance: reservation.balance },
    );
  }
  return managedErrorResponse(
    402,
    'INSUFFICIENT_CREDITS',
    'Insufficient credits to run this model.',
    'billing_error',
    {
      model: modelSpec.id,
      starterEligible: modelSpec.starterEligible,
      requiredMicro: reservation.requiredMicro,
      balance: reservation.balance,
    },
  );
}

async function buildUpstreamErrorResponse(
  upstream: Response,
  ledger: CreditLedgerRpc,
  holdId: string,
  ctx: WorkerExecutionContext,
): Promise<Response> {
  ctx.waitUntil(
    ledger.settleHold({
      holdId,
      actualMicro: 0,
      metadata: { reason: 'upstream_http_error', upstreamStatus: upstream.status },
    }),
  );
  const status = mapUpstreamErrorStatus(upstream.status);
  const retryAfter =
    status === 429 || status === 503 ? upstream.headers.get('retry-after')?.trim() : undefined;
  await upstream.body?.cancel();
  return managedErrorResponse(
    status,
    'UPSTREAM_AI_ERROR',
    status === 429
      ? 'The managed AI provider is temporarily rate-limited. Please retry shortly.'
      : 'The managed AI provider returned an error. Please try again.',
    'upstream_error',
    undefined,
    retryAfter ? { 'Retry-After': retryAfter } : undefined,
  );
}

async function fetchOpenRouterCompletion(params: {
  env: WorkerEnv;
  apiKey: string;
  userId: string;
  modelId: string;
  body: ChatCompletionRequestBody;
  signal: AbortSignal;
}): Promise<Response | null> {
  const { env, apiKey, userId, modelId, body, signal } = params;
  const forwardBody: Record<string, unknown> = {
    ...body,
    model: modelId,
    user: (await sha256Hex(userId)).slice(0, 24),
  };
  // OpenRouter 2026 returns `usage.cost` automatically; strip deprecated flags if client sent them.
  delete forwardBody.usage;
  delete forwardBody.stream_options;

  const baseUrl = (env.OPENROUTER_BASE_URL?.trim() || DEFAULT_OPENROUTER_BASE_URL).replace(
    /\/+$/,
    '',
  );
  try {
    return await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': OPENROUTER_REFERER,
        'X-OpenRouter-Title': OPENROUTER_TITLE,
      },
      body: JSON.stringify(forwardBody),
      signal,
    });
  } catch {
    return null;
  }
}

async function handleChatCompletions(
  request: Request,
  env: WorkerEnv,
  user: PublicUser,
  ctx: WorkerExecutionContext,
): Promise<Response> {
  const apiKey = env.OPENROUTER_API_KEY?.trim();
  if (!apiKey || !env.CREDIT_LEDGER) {
    return managedErrorResponse(
      503,
      'MANAGED_AI_UNAVAILABLE',
      'Salted Fish Managed AI is not currently configured.',
      'service_unavailable',
    );
  }

  const parsed = await parseJsonBody<ChatCompletionRequestBody>(request, MAX_CHAT_BODY_BYTES);
  if (!parsed.ok) return parsed.response;

  const requestedModel = typeof parsed.data.model === 'string' ? parsed.data.model.trim() : '';
  const modelSpec = getManagedModel(requestedModel);
  if (!modelSpec) {
    return managedErrorResponse(
      400,
      'MODEL_NOT_ALLOWED',
      `Model "${requestedModel || '(empty)'}" is not available on Salted Fish Managed AI.`,
      'invalid_request_error',
      { model: requestedModel },
    );
  }

  const costMultiplier = resolveCostMultiplier(env);
  const holdId = crypto.randomUUID();
  const ledger = env.CREDIT_LEDGER.getByName(user.id);
  const reserveError = await reserveChatHold({
    ledger,
    holdId,
    modelSpec,
    body: parsed.data,
    costMultiplier,
  });
  if (reserveError) return reserveError;

  const abortController = new AbortController();
  const upstream = await fetchOpenRouterCompletion({
    env,
    apiKey,
    userId: user.id,
    modelId: modelSpec.id,
    body: parsed.data,
    signal: abortController.signal,
  });
  if (!upstream) {
    ctx.waitUntil(
      ledger.settleHold({ holdId, actualMicro: 0, metadata: { reason: 'upstream_network_error' } }),
    );
    return managedErrorResponse(
      502,
      'UPSTREAM_AI_ERROR',
      'Could not reach the managed AI provider.',
      'upstream_error',
    );
  }

  if (!upstream.ok) {
    return buildUpstreamErrorResponse(upstream, ledger, holdId, ctx);
  }

  const headerGenId = upstream.headers.get('x-generation-id')?.trim() || null;
  if (headerGenId) {
    ctx.waitUntil(ledger.attachGenerationId(holdId, headerGenId));
  }

  if (parsed.data.stream === true && upstream.body !== null) {
    return handleStreamingResponse({
      upstream,
      ledger,
      holdId,
      headerGenId,
      costMultiplier,
      abortController,
      ctx,
    });
  }

  return handleNonStreamingResponse({
    upstream,
    ledger,
    holdId,
    headerGenId,
    costMultiplier,
    ctx,
  });
}

export async function handleManagedAiRoute(
  request: Request,
  url: URL,
  env: WorkerEnv,
  user: PublicUser,
  ctx: WorkerExecutionContext,
): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === '/api/managed-ai/v1/models' && method === 'GET') {
    return jsonResponse({ object: 'list', data: listManagedModels() });
  }
  if (path === '/api/managed-ai/v1/chat/completions' && method === 'POST') {
    return handleChatCompletions(request, env, user, ctx);
  }
  return null;
}

export async function handleBillingRoute(
  request: Request,
  url: URL,
  env: WorkerEnv,
  user: PublicUser,
): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === '/api/billing/balance' && method === 'GET') {
    const [wallet, userRow, referralCode] = await Promise.all([
      env.CREDIT_LEDGER
        ? env.CREDIT_LEDGER.getByName(user.id).getBalance()
        : Promise.resolve(emptyWalletSnapshot()),
      env.DB.prepare('SELECT trial_claimed_at FROM users WHERE id = ?')
        .bind(user.id)
        .first<{ trial_claimed_at: number | null }>(),
      ensureUserReferralCode(env.DB, user.id),
    ]);
    return jsonResponse({
      ...wallet,
      trialClaimedAt:
        userRow?.trial_claimed_at === null || userRow?.trial_claimed_at === undefined
          ? null
          : Number(userRow.trial_claimed_at),
      referralCode,
    });
  }

  if (path === '/api/billing/ledger' && method === 'GET') {
    if (!env.CREDIT_LEDGER) {
      return errorResponse(503, 'BILLING_UNAVAILABLE', 'Credit ledger is not configured.');
    }
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50));
    const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
    const result = await env.CREDIT_LEDGER.getByName(user.id).listEntries(limit, offset);
    return jsonResponse(result);
  }

  return null;
}
