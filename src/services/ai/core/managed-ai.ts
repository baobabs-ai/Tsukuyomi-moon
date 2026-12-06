import { currentManagedModelId, DEFAULT_MANAGED_MODEL_ID } from '../../../../shared/managed-models';
import { v4 as uuidv4 } from 'uuid';
import type { AIModel } from 'src/services/ai/types/ai-model';

export const MANAGED_AI_BASE_URL = '/api/managed-ai/v1';
export const DEFAULT_MANAGED_MAX_OUTPUT_TOKENS = 8192;
const MANAGED_AI_PATH_PREFIX = '/api/managed-ai/';

function resolveCurrentOrigin(): string {
  return typeof window === 'undefined' ? 'http://localhost:9000' : window.location.origin;
}

/**
 * Returns true when `baseUrl` points to Salted Fish's same-origin Managed AI proxy
 * (`/api/managed-ai/v1`, either relative or matching `window.location.origin`).
 * Cross-origin URLs are always rejected so session cookies and keyless auth are never sent
 * to third-party origins.
 */
export function isManagedAiBaseUrl(baseUrl?: string | null): boolean {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return false;
  if (trimmed === '/api/managed-ai' || trimmed.startsWith(MANAGED_AI_PATH_PREFIX)) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin !== resolveCurrentOrigin()) return false;
    return (
      parsed.pathname === '/api/managed-ai' || parsed.pathname.startsWith(MANAGED_AI_PATH_PREFIX)
    );
  } catch {
    return false;
  }
}

export function migrateManagedPreset(model: AIModel): AIModel {
  if (!isManagedAiBaseUrl(model.baseUrl)) return model;
  const current = currentManagedModelId(model.model);
  return current === model.model ? model : { ...model, model: current };
}

export function createDefaultManagedAIModel(
  options: {
    id?: string;
    name?: string;
    modelId?: string;
    maxInputTokens?: number;
    maxOutputTokens?: number;
    setAsDefault?: boolean;
  } = {},
): AIModel {
  const enabledDefault = options.setAsDefault !== false;
  return {
    id: options.id ?? uuidv4(),
    name: options.name ?? 'Salted Fish Fast (Managed)',
    provider: 'openai',
    model: options.modelId ?? DEFAULT_MANAGED_MODEL_ID,
    temperature: 0.7,
    temperatureEnabled: true,
    thinkingLevel: 'low',
    maxInputTokens: options.maxInputTokens ?? 1_000_000,
    maxOutputTokens: options.maxOutputTokens ?? DEFAULT_MANAGED_MAX_OUTPUT_TOKENS,
    apiKey: '',
    baseUrl: MANAGED_AI_BASE_URL,
    enabled: true,
    useCorsProxy: false,
    customHeaders: {},
    isDefault: {
      translation: { enabled: enabledDefault, temperature: 0.7 },
      proofreading: { enabled: enabledDefault, temperature: 0.7 },
      termsTranslation: { enabled: enabledDefault, temperature: 0.7 },
      assistant: { enabled: enabledDefault, temperature: 0.7 },
    },
    lastEdited: new Date(),
  };
}
