import type { AIModel } from 'src/services/ai/types/ai-model';
import { DEFAULT_MANAGED_MAX_OUTPUT_TOKENS, isManagedAiBaseUrl } from '../core/managed-ai';
import { normalizeModelId, positiveLimit } from './catalog-types';
import type { CatalogEntry, LimitsCatalog } from './catalog-types';

export type ModelIdentity = Pick<AIModel, 'provider' | 'model'> &
  Partial<Pick<AIModel, 'baseUrl' | 'maxOutputTokens'>>;
type ModelLimitsInput = ModelIdentity &
  Pick<AIModel, 'maxInputTokens' | 'maxOutputTokens'> &
  Partial<Pick<AIModel, 'limitsSource'>>;
export interface EffectiveModelLimits {
  contextWindow?: number | undefined;
  maxOutput?: number | undefined;
  source: 'manual' | 'catalog' | 'probe' | 'stored';
}

let catalogPromise: Promise<LimitsCatalog> | undefined;
function loadCatalog(): Promise<LimitsCatalog> {
  return (catalogPromise ??= import('./catalog.json').then(
    ({ default: catalog }) => catalog as unknown as LimitsCatalog,
  ));
}

function providerFor(model: ModelIdentity): string | undefined {
  if (model.provider === 'gemini') return 'google';
  if (model.provider === 'anthropic') return 'anthropic';
  let hostname: string;
  try {
    hostname = new URL(model.baseUrl || 'https://api.openai.com').hostname;
  } catch {
    return undefined;
  }
  const providers: Record<string, string> = {
    'api.openai.com': 'openai',
    'api.deepseek.com': 'deepseek',
    'api.moonshot.ai': 'moonshotai',
    'api.moonshot.cn': 'moonshotai-cn',
    'openrouter.ai': 'openrouter',
    'api.openrouter.ai': 'openrouter',
    'generativelanguage.googleapis.com': 'google',
    'api.anthropic.com': 'anthropic',
  };
  return providers[hostname];
}

function matchingEntries(
  models: Readonly<Record<string, CatalogEntry>>,
  id: string,
): CatalogEntry[] {
  const exact = Object.entries(models).filter(([name]) => name.toLowerCase() === id.toLowerCase());
  return (
    exact.length
      ? exact
      : Object.entries(models).filter(([name]) => normalizeModelId(name) === normalizeModelId(id))
  )
    .map(([, entry]) => entry)
    .filter((entry) => positiveLimit(entry[0]) !== undefined);
}

// 托管账本按请求的输出上限预留余额。模型目录中的能力上限不能提高自动请求预算。
function automaticOutputLimit(model: ModelIdentity, maxOutput?: number): number | undefined {
  if (!isManagedAiBaseUrl(model.baseUrl)) return maxOutput;
  return Math.min(
    DEFAULT_MANAGED_MAX_OUTPUT_TOKENS,
    positiveLimit(model.maxOutputTokens) ?? Infinity,
    maxOutput ?? Infinity,
  );
}

export async function lookupModelLimits(
  model: ModelIdentity,
  catalog?: LimitsCatalog,
): Promise<Omit<EffectiveModelLimits, 'source'> | undefined> {
  const source = catalog ?? (await loadCatalog());
  const provider = providerFor(model);
  const scoped = provider ? matchingEntries(source[provider] ?? {}, model.model) : [];
  const entries = scoped.length
    ? scoped
    : Object.values(source).flatMap((models) => matchingEntries(models, model.model));
  if (!entries.length) return undefined;
  const contextWindow = Math.min(
    ...entries.map(([context, , input]) => Math.min(context, positiveLimit(input) ?? context)),
  );
  const outputs = entries
    .map(([, output]) => positiveLimit(output))
    .filter((value): value is number => value !== undefined);
  const maxOutput = automaticOutputLimit(model, outputs.length ? Math.min(...outputs) : undefined);
  return { contextWindow, ...(maxOutput ? { maxOutput } : {}) };
}

const NON_CHAT_CATALOG_MODEL_RE =
  /(?:^~|embedding|whisper|tts|image|imagen|veo|sora|dall-e|audio|realtime|transcribe|moderation|computer-use|deep-research|search-preview|codex-mini|babbage|davinci|omni-moderation)/i;

/**
 * 列出指定提供商与基础地址对应的打包目录文本/对话模型 ID，供 BYOK 配置在未填写密钥前下拉预览。
 */
export async function listCatalogModelsForProvider(
  provider: AIModel['provider'],
  baseUrl?: string | null,
  catalog?: LimitsCatalog,
): Promise<string[]> {
  const source = catalog ?? (await loadCatalog());
  const providerKey = providerFor({ provider, model: '', ...(baseUrl ? { baseUrl } : {}) });
  if (!providerKey) return [];
  const models = source[providerKey];
  if (!models) return [];
  return Object.entries(models)
    .filter(
      ([id, entry]) =>
        !NON_CHAT_CATALOG_MODEL_RE.test(id) &&
        positiveLimit(entry[0]) !== undefined &&
        positiveLimit(entry[1]) !== undefined,
    )
    .map(([id]) => id)
    .sort((a, b) => a.localeCompare(b));
}

export async function resolveModelLimits(
  model: ModelLimitsInput,
  catalog?: LimitsCatalog,
): Promise<EffectiveModelLimits> {
  if (model.limitsSource !== 'manual') {
    const found = await lookupModelLimits(model, catalog);
    if (found) return { ...found, source: 'catalog' };
  }
  const contextWindow = positiveLimit(model.maxInputTokens);
  const storedOutput = positiveLimit(model.maxOutputTokens);
  const maxOutput =
    model.limitsSource === 'manual' ? storedOutput : automaticOutputLimit(model, storedOutput);
  return {
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxOutput ? { maxOutput } : {}),
    source: model.limitsSource ?? 'stored',
  };
}
