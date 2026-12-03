import type { AIModel } from '../types/ai-model';
import type { AIServiceConfig } from '../types/ai-service';

/** 判断模型是否为 Gemini Flash 系列（支持原生 Gemini 与 OpenRouter 等兼容接口）。 */
export function isGeminiFlashModel(
  provider: string | undefined,
  modelId: string | undefined,
): boolean {
  const id = (modelId ?? '').trim().toLowerCase();
  if (!id) return false;
  if (provider === 'gemini') return id.includes('flash');
  return id.includes('gemini') && id.includes('flash');
}

/** 各任务共用模型连接与思考设置；温度、输出预算和取消信号由任务补充。 */
export function buildModelServiceConfig(
  model: AIModel,
  overrides: Pick<
    AIServiceConfig,
    'temperature' | 'maxInputTokens' | 'maxOutputTokens' | 'signal'
  > = {},
): AIServiceConfig {
  return {
    apiKey: model.apiKey,
    baseUrl: model.baseUrl,
    model: model.model,
    temperature: model.temperature,
    thinkingLevel: model.thinkingLevel,
    useCorsProxy: model.useCorsProxy,
    ...(model.customHeaders ? { customHeaders: model.customHeaders } : {}),
    ...overrides,
    // 模型关闭温度时，任务覆盖的温度也一并丢弃
    ...(model.temperatureEnabled === false
      ? { temperature: undefined, temperatureEnabled: false }
      : {}),
  };
}
