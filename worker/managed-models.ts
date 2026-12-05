import type { ManagedModelDto, WorkerEnv } from './types';

const MICROCREDITS_PER_USD = 1_000_000;
const DEFAULT_COST_MULTIPLIER = 1.35;
const MIN_HOLD_MICRO = 1_000; // 1 credit minimum hold
const MAX_HOLD_MICRO = 5_000_000; // $5 single-request safety cap
export const MAX_ESTIMATED_OUTPUT_TOKENS = 32_768;

/**
 * Curated OpenRouter model catalog for Salted Fish Managed AI.
 * Only models listed here are accepted by `POST /api/managed-ai/v1/chat/completions`.
 */
const MANAGED_MODELS: readonly ManagedModelDto[] = [
  {
    id: 'google/gemini-2.5-flash',
    object: 'model',
    owned_by: 'google',
    name: 'Gemini 2.5 Flash',
    tier: 'starter',
    starterEligible: true,
    maxInputMicroPerM: 300_000,
    maxOutputMicroPerM: 2_500_000,
    defaultMaxTokens: 8192,
    recommendedFor: 'fast',
  },
  {
    id: 'deepseek/deepseek-chat-v3-0324',
    object: 'model',
    owned_by: 'deepseek',
    name: 'DeepSeek V3',
    tier: 'starter',
    starterEligible: true,
    maxInputMicroPerM: 300_000,
    maxOutputMicroPerM: 1_200_000,
    defaultMaxTokens: 8192,
    recommendedFor: 'fast',
  },
  {
    id: 'openai/gpt-4.1-mini',
    object: 'model',
    owned_by: 'openai',
    name: 'GPT-4.1 Mini',
    tier: 'starter',
    starterEligible: true,
    maxInputMicroPerM: 400_000,
    maxOutputMicroPerM: 1_600_000,
    defaultMaxTokens: 8192,
    recommendedFor: 'fast',
  },
  {
    id: 'google/gemini-2.5-pro',
    object: 'model',
    owned_by: 'google',
    name: 'Gemini 2.5 Pro',
    tier: 'standard',
    starterEligible: false,
    maxInputMicroPerM: 1_250_000,
    maxOutputMicroPerM: 10_000_000,
    defaultMaxTokens: 8192,
    recommendedFor: 'deep',
  },
  {
    id: 'openai/gpt-4.1',
    object: 'model',
    owned_by: 'openai',
    name: 'GPT-4.1',
    tier: 'standard',
    starterEligible: false,
    maxInputMicroPerM: 2_000_000,
    maxOutputMicroPerM: 8_000_000,
    defaultMaxTokens: 8192,
    recommendedFor: 'deep',
  },
  {
    id: 'anthropic/claude-sonnet-4',
    object: 'model',
    owned_by: 'anthropic',
    name: 'Claude Sonnet 4',
    tier: 'premium',
    starterEligible: false,
    maxInputMicroPerM: 3_000_000,
    maxOutputMicroPerM: 15_000_000,
    defaultMaxTokens: 8192,
    recommendedFor: 'deep',
  },
];

const MODELS_BY_ID = new Map(MANAGED_MODELS.map((model) => [model.id, model]));

export function listManagedModels(): ManagedModelDto[] {
  return [...MANAGED_MODELS];
}

export function getManagedModel(modelId: string): ManagedModelDto | null {
  return MODELS_BY_ID.get(modelId.trim()) ?? null;
}

export function resolveCostMultiplier(env: Pick<WorkerEnv, 'OPENROUTER_COST_MULTIPLIER'>): number {
  const parsed = Number(env.OPENROUTER_COST_MULTIPLIER);
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 10) return parsed;
  return DEFAULT_COST_MULTIPLIER;
}

/** Converts OpenRouter USD cost + platform multiplier to integer microcredits without float drift. */
export function computeBilledMicro(costUsd: number, costMultiplier: number): number {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return 0;
  return Math.max(0, Math.ceil(Number((costUsd * MICROCREDITS_PER_USD * costMultiplier).toFixed(6))));
}

function estimateContentChars(content: unknown): number {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') {
        total += part.text.length;
      } else {
        total += 256;
      }
    }
    return total;
  }
  return 0;
}

/**
 * Estimates conservative microcredit reservation for an OpenAI-compatible chat request.
 * CJK text averages ~1.3–1.8 chars/token, so we count `ceil(chars * 0.75)` input tokens.
 */
export function estimateHoldMicro(
  model: ManagedModelDto,
  messages: unknown,
  rawMaxTokens: unknown,
  costMultiplier: number,
): number {
  let inputChars = 0;
  let messageCount = 0;
  if (Array.isArray(messages)) {
    messageCount = messages.length;
    for (const msg of messages) {
      if (msg && typeof msg === 'object' && 'content' in msg) {
        inputChars += estimateContentChars((msg as { content?: unknown }).content);
      }
    }
  }
  const estimatedInputTokens = Math.ceil(inputChars * 0.75) + messageCount * 12 + 64;

  const requestedMax =
    typeof rawMaxTokens === 'number' && Number.isFinite(rawMaxTokens) && rawMaxTokens > 0
      ? Math.floor(rawMaxTokens)
      : model.defaultMaxTokens;
  const estimatedOutputTokens = Math.min(requestedMax, MAX_ESTIMATED_OUTPUT_TOKENS);

  const rawCostMicro =
    (estimatedInputTokens / 1_000_000) * model.maxInputMicroPerM +
    (estimatedOutputTokens / 1_000_000) * model.maxOutputMicroPerM;
  const billedMicro = Math.ceil(rawCostMicro * costMultiplier);
  return Math.min(MAX_HOLD_MICRO, Math.max(MIN_HOLD_MICRO, billedMicro));
}
