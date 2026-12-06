import { sha256Hex } from './crypto';
import { parseJsonBody, readBodyBytesCapped } from './http';
import { managedErrorResponse, runInManagedQueue, type ManagedCompletion } from './managed-admission';
import {
  computeBilledMicro,
  estimateChatBudget,
  getManagedModel,
  resolveCostMultiplier,
} from './managed-models';
import type {
  CreditLedgerRpc,
  ManagedModelDto,
  PublicUser,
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

function buildUsageMetadata(
  state: StreamAccountingState & { costUsd: number },
): Record<string, unknown> {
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
    await ledger.settleHold({
      holdId,
      actualMicro: 0,
      metadata: { reason: 'non_stream_no_usage' },
    });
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
}): ManagedCompletion {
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

  const pipePromise = upstream
    .body!.pipeTo(transform.writable, { signal: abortController.signal })
    .catch(() => {
      abortController.abort();
      if (!settledOrScheduled) {
        settledOrScheduled = true;
        if (state.costUsd !== null) {
          return ledger.settleHold({
            holdId,
            actualMicro: computeBilledMicro(state.costUsd, costMultiplier),
            metadata: buildUsageMetadata({ ...state, costUsd: state.costUsd }),
          });
        }
        if (!state.generationId) {
          return ledger.settleHold({
            holdId,
            actualMicro: 0,
            metadata: { reason: 'client_disconnect_unattached' },
          });
        }
      }
      return undefined;
    });
  const response = new Response(transform.readable, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(headerGenId ? { 'X-Generation-Id': headerGenId } : {}),
    },
  });
  return { response, finished: pipePromise };
}

async function reserveChatHold(params: {
  ledger: CreditLedgerRpc;
  holdId: string;
  modelSpec: ManagedModelDto;
  body: ChatCompletionRequestBody;
  costMultiplier: number;
}): Promise<Response | number> {
  const { ledger, holdId, modelSpec, body, costMultiplier } = params;
  const budget = estimateChatBudget(
    modelSpec,
    body.messages,
    [body.max_completion_tokens, body.max_tokens],
    costMultiplier,
  );
  if (!budget)
    return managedErrorResponse(
      400,
      'REQUEST_TOO_LARGE',
      'Shorten this request to fit the managed AI request limit.',
      'invalid_request_error',
    );
  const reservation = await ledger.reserveHold({
    holdId,
    estimatedMicro: budget.estimatedMicro,
    minimumMicro: budget.minimumMicro,
    model: modelSpec.id,
    starterEligible: modelSpec.starterEligible,
  });
  if (reservation.ok) return budget.outputTokensFor(reservation.reservedMicro);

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

async function logOpenRouterError(upstream: Response, model: string): Promise<void> {
  const body = await readBodyBytesCapped(upstream, 16_384);
  let code: unknown;
  let param: unknown;
  let provider: unknown;
  let limitSource: unknown;
  let reason: unknown;
  if (body.ok) {
    try {
      const error = JSON.parse(new TextDecoder().decode(body.bytes))?.error;
      code = error?.code;
      param = error?.param;
      provider = error?.metadata?.provider_name;
      limitSource = error?.metadata?.limit_source;
      reason = error?.metadata?.reason;
    } catch {
      /* Some providers return plain text. */
    }
  }
  // Upstream messages and metadata may echo prompts or provider credentials.
  const requestId = upstream.headers.get('x-request-id') ?? upstream.headers.get('cf-ray');
  const safeCode =
    typeof code === 'number' ||
    (typeof code === 'string' &&
      ['invalid_request_error', 'rate_limit_exceeded', 'model_not_found'].includes(code));
  const safeParam =
    typeof param === 'string' &&
    [
      'reasoning_effort',
      'max_tokens',
      'max_completion_tokens',
      ...ALLOWED_CHAT_FORWARD_KEYS,
    ].includes(param);
  const safeProvider =
    typeof provider === 'string' &&
    [
      'Google',
      'Google AI Studio',
      'Google Vertex',
      'Anthropic',
      'OpenAI',
      'Azure',
      'DeepInfra',
      'Fireworks',
      'Together',
      'SiliconFlow',
    ].includes(provider);
  const safeLimitSource =
    typeof limitSource === 'string' &&
    ['openrouter_credits', 'openrouter_key_limit', 'openrouter_in_flight_budget'].includes(
      limitSource,
    );
  const safeReason =
    typeof reason === 'string' &&
    [
      'in_flight_budget_exhausted',
      'weight_exceeds_budget',
      'no_endpoints_found',
      'insufficient_credits',
    ].includes(reason);
  console.error('[managed-ai] OpenRouter request failed', {
    model,
    status: upstream.status,
    code: safeCode ? code : undefined,
    param: safeParam ? param : undefined,
    provider: safeProvider ? provider : undefined,
    limitSource: safeLimitSource ? limitSource : undefined,
    reason: safeReason ? reason : undefined,
    requestId: requestId && /^[a-z0-9_-]{1,100}$/i.test(requestId) ? requestId : undefined,
  });
}

function buildUpstreamErrorResponse(
  upstream: Response,
  model: string,
  ledger: CreditLedgerRpc,
  holdId: string,
  ctx: WorkerExecutionContext,
): Response {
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
  ctx.waitUntil(logOpenRouterError(upstream, model));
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

/**
 * Explicit allowlist of standard Chat Completions parameters forwarded to OpenRouter.
 * Blocks allowlist-bypass and cost-amplification fields (`models`, `plugins`, `preset`,
 * `route`, `provider`, `transforms`, `n > 1`, `web_search_options`, deprecated `usage`/`stream_options`).
 */
const ALLOWED_CHAT_FORWARD_KEYS = [
  'messages',
  'stream',
  'temperature',
  'top_p',
  'stop',
  'presence_penalty',
  'frequency_penalty',
  'seed',
  'response_format',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
] as const;

const ALLOWED_REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high']);

function buildSanitizedOpenRouterBody(
  body: ChatCompletionRequestBody,
  model: ManagedModelDto,
  outputTokens: number,
  userAttribution: string,
): Record<string, unknown> {
  const forwardBody: Record<string, unknown> = {
    model: model.id,
    provider: {
      max_price: {
        prompt: String(model.maxInputMicroPerM / 1_000_000),
        completion: String(model.maxOutputMicroPerM / 1_000_000),
      },
    },
    [body.max_completion_tokens != null ? 'max_completion_tokens' : 'max_tokens']: outputTokens,
    user: userAttribution,
  };
  for (const key of ALLOWED_CHAT_FORWARD_KEYS) {
    if (body[key] !== undefined) {
      forwardBody[key] = body[key];
    }
  }
  const reasoningEffort = body.reasoning_effort;
  if (
    model.supportsReasoning &&
    typeof reasoningEffort === 'string' &&
    ALLOWED_REASONING_EFFORTS.has(reasoningEffort)
  ) {
    forwardBody.reasoning_effort = reasoningEffort;
  }
  return forwardBody;
}

async function fetchOpenRouterCompletion(params: {
  env: WorkerEnv;
  apiKey: string;
  userId: string;
  model: ManagedModelDto;
  outputTokens: number;
  body: ChatCompletionRequestBody;
  signal: AbortSignal;
}): Promise<Response | null> {
  const { env, apiKey, userId, model, outputTokens, body, signal } = params;
  const userAttribution = (await sha256Hex(userId)).slice(0, 24);
  const forwardBody = buildSanitizedOpenRouterBody(body, model, outputTokens, userAttribution);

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
  if (!apiKey || !env.CREDIT_LEDGER || !env.MANAGED_QUEUE) {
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

  const holdId = crypto.randomUUID();
  const ledger = env.CREDIT_LEDGER.getByName(user.id);
  const body = parsed.data;
  return runInManagedQueue(
    {
      queue: env.MANAGED_QUEUE.getByName('openrouter'),
      reader: user.id,
      ticket: holdId,
      model: modelSpec.id,
      signal: request.signal,
      ctx,
    },
    (abortController) =>
      forwardManagedChat({
        env,
        apiKey,
        userId: user.id,
        ledger,
        holdId,
        modelSpec,
        body,
        abortController,
        ctx,
      }),
  );
}

async function forwardManagedChat(params: {
  env: WorkerEnv;
  apiKey: string;
  userId: string;
  ledger: CreditLedgerRpc;
  holdId: string;
  modelSpec: ManagedModelDto;
  body: ChatCompletionRequestBody;
  abortController: AbortController;
  ctx: WorkerExecutionContext;
}): Promise<ManagedCompletion> {
  const { env, apiKey, userId, ledger, holdId, modelSpec, body, abortController, ctx } = params;
  const costMultiplier = resolveCostMultiplier(env);
  const outputTokens = await reserveChatHold({
    ledger,
    holdId,
    modelSpec,
    body,
    costMultiplier,
  });
  if (typeof outputTokens !== 'number') return { response: outputTokens };
  if (abortController.signal.aborted) {
    await ledger.settleHold({
      holdId,
      actualMicro: 0,
      metadata: { reason: 'cancelled_before_send', openrouterCostUsd: 0 },
    });
    return { response: new Response(null, { status: 499 }) };
  }

  const upstream = await fetchOpenRouterCompletion({
    env,
    apiKey,
    userId,
    model: modelSpec,
    outputTokens,
    body,
    signal: abortController.signal,
  });
  if (!upstream) {
    ctx.waitUntil(
      ledger.settleHold({ holdId, actualMicro: 0, metadata: { reason: 'upstream_network_error' } }),
    );
    return {
      response: managedErrorResponse(
        502,
        'UPSTREAM_AI_ERROR',
        'Could not reach the managed AI provider.',
        'upstream_error',
      ),
    };
  }

  if (!upstream.ok) {
    return { response: buildUpstreamErrorResponse(upstream, modelSpec.id, ledger, holdId, ctx) };
  }

  const headerGenId = upstream.headers.get('x-generation-id')?.trim() || null;
  if (headerGenId) {
    ctx.waitUntil(ledger.attachGenerationId(holdId, headerGenId));
  }

  if (body.stream === true && upstream.body !== null) {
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

  return {
    response: await handleNonStreamingResponse({
      upstream,
      ledger,
      holdId,
      headerGenId,
      costMultiplier,
      ctx,
    }),
  };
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

  if (path === '/api/managed-ai/v1/chat/completions' && method === 'POST') {
    return handleChatCompletions(request, env, user, ctx);
  }
  return null;
}
