import './setup';
import { describe, expect, it } from 'bun:test';
import { createDefaultManagedAIModel } from '../services/ai/core/managed-ai';
import { lookupModelLimits, resolveModelLimits } from '../services/ai/model-limits/resolve';

const catalog = {
  deepseek: { 'deepseek-v4-flash': [1_000_000, 64_000], shared: [128_000, 8192, 100_000] },
  openrouter: { shared: [64_000, 4096] },
  google: { 'gemini-test': [128_000, 8192] },
  anthropic: { shared: [1_000_000, 128_000] },
  other: { shared: [32_000, 2048], empty: [0, 1000] },
} as const;

describe('模型上限目录', () => {
  it.each([
    ['shared', 'https://api.deepseek.com/v1', 100_000, 8192],
    ['shared', 'https://openrouter.ai/api/v1', 64_000, 4096],
    ['shared', 'https://custom.test/v1', 32_000, 2048],
    ['Vendor/SHARED', 'https://custom.test/v1', 32_000, 2048],
    ['models/DEEPSEEK-V4-FLASH', '', 1_000_000, 64_000],
  ])(
    '查找 %s，优先匹配端点，跨提供商保守回退',
    async (model, baseUrl, contextWindow, maxOutput) => {
      expect(await lookupModelLimits({ model, baseUrl, provider: 'openai' }, catalog)).toEqual({
        contextWindow,
        maxOutput,
      });
    },
  );

  it.each([
    ['anthropic', ''],
    ['anthropic', 'https://api.anthropic.com/v1'],
    ['openai', 'https://api.anthropic.com/v1/'],
  ] as const)('%s 提供商连到 %s 时定位 anthropic 目录', async (provider, baseUrl) => {
    expect(await lookupModelLimits({ model: 'shared', provider, baseUrl }, catalog)).toEqual({
      contextWindow: 1_000_000,
      maxOutput: 128_000,
    });
  });

  it('Anthropic 打包目录覆盖 Claude 模型', async () => {
    const result = await lookupModelLimits({ provider: 'anthropic', model: 'claude-opus-4-7' });
    expect(result?.contextWindow).toBeGreaterThan(0);
  });

  it('Gemini 类型定位 google，未知或零窗口条目不算命中', async () => {
    expect(
      await lookupModelLimits({ model: 'models/gemini-test', provider: 'gemini' }, catalog),
    ).toEqual({ contextWindow: 128_000, maxOutput: 8192 });
    expect(
      await lookupModelLimits({ model: 'empty', provider: 'openai' }, catalog),
    ).toBeUndefined();
    expect(
      await lookupModelLimits({ model: 'missing', provider: 'openai' }, catalog),
    ).toBeUndefined();
  });

  it('未知输出上限不把已知输出上限覆盖为零', async () => {
    expect(
      await lookupModelLimits(
        { model: 'shared', provider: 'openai' },
        {
          a: { shared: [100, 0] },
          b: { shared: [200, 50] },
        },
      ),
    ).toEqual({ contextWindow: 100, maxOutput: 50 });
  });

  it('手动值始终优先，旧值与探测值可由目录覆盖，且不修改配置', async () => {
    const model = {
      model: 'shared',
      provider: 'openai' as const,
      baseUrl: 'https://api.deepseek.com',
      maxInputTokens: 500,
      maxOutputTokens: 100,
    };
    expect(await resolveModelLimits({ ...model, limitsSource: 'manual' }, catalog)).toEqual({
      contextWindow: 500,
      maxOutput: 100,
      source: 'manual',
    });
    expect(await resolveModelLimits({ ...model, limitsSource: 'probe' }, catalog)).toEqual({
      contextWindow: 100_000,
      maxOutput: 8192,
      source: 'catalog',
    });
    expect(await resolveModelLimits(model, catalog)).toEqual({
      contextWindow: 100_000,
      maxOutput: 8192,
      source: 'catalog',
    });
    expect(model.maxInputTokens).toBe(500);
  });

  it('托管模型的自动输出预算兼容已有配置、目录刷新及手动覆盖', async () => {
    const model = createDefaultManagedAIModel();
    const large = { openrouter: { [model.model]: [96_000, 50_000] as const } };
    const legacy = { ...model, limitsSource: 'catalog' as const, maxOutputTokens: 50_000 };
    expect(await lookupModelLimits(legacy, large)).toEqual({
      contextWindow: 96_000,
      maxOutput: 8192,
    });
    expect((await resolveModelLimits(legacy, {})).maxOutput).toBe(8192);
    expect((await resolveModelLimits({ ...model, maxOutputTokens: 2048 }, large)).maxOutput).toBe(
      2048,
    );
    expect(
      (await resolveModelLimits(model, { openrouter: { [model.model]: [96_000, 1024] } }))
        .maxOutput,
    ).toBe(1024);
    expect((await resolveModelLimits({ ...legacy, limitsSource: 'manual' }, large)).maxOutput).toBe(
      50_000,
    );
    expect(
      (await resolveModelLimits({ ...model, baseUrl: 'https://openrouter.ai/api/v1' }, large))
        .maxOutput,
    ).toBe(50_000);
  });

  it.each([undefined, 'catalog', 'probe', 'manual'] as const)(
    '目录未命中时使用存储值，来源=%s',
    async (limitsSource) => {
      expect(
        await resolveModelLimits(
          {
            model: 'custom',
            provider: 'openai',
            maxInputTokens: 4000,
            maxOutputTokens: 500,
            ...(limitsSource ? { limitsSource } : {}),
          },
          catalog,
        ),
      ).toEqual({ contextWindow: 4000, maxOutput: 500, source: limitsSource ?? 'stored' });
    },
  );

  it.each([0, -1, Number.NaN, Infinity])('无效或无限窗口 %s 返回未知', async (value) => {
    expect(
      await resolveModelLimits(
        {
          model: 'custom',
          provider: 'openai',
          maxInputTokens: value,
          maxOutputTokens: value,
          limitsSource: 'manual',
        },
        catalog,
      ),
    ).toEqual({ source: 'manual' });
  });

  it('打包目录离线可用', async () => {
    const result = await lookupModelLimits({
      provider: 'openai',
      model: 'deepseek-v4-flash',
      baseUrl: 'https://api.deepseek.com',
    });
    expect(result?.contextWindow).toBeGreaterThan(0);
  });
});

it('目录匹配识别思考等级后缀，但不改变实际模型标识', async () => {
  const model = {
    provider: 'openai' as const,
    model: 'vendor/gpt-6-sol(high)',
    baseUrl: 'https://custom.test',
  };
  expect(await lookupModelLimits(model, { openai: { 'gpt-6-sol': [128000, 8192] } })).toEqual({
    contextWindow: 128000,
    maxOutput: 8192,
  });
  expect(model.model).toBe('vendor/gpt-6-sol(high)');
});

describe('按提供商与端点列出打包目录候选模型', () => {
  it('返回各主流提供商的聊天模型，排除嵌入/图片/别名，未知自定义地址返回空列表', async () => {
    const { listCatalogModelsForProvider } = await import('../services/ai/model-limits/resolve');
    const openaiModels = await listCatalogModelsForProvider('openai', '');
    expect(openaiModels).toContain('gpt-4.1');
    expect(openaiModels).toContain('gpt-4.1-mini');
    expect(openaiModels.some((id) => id.includes('embedding') || id.includes('whisper'))).toBe(
      false,
    );

    const claudeModels = await listCatalogModelsForProvider('anthropic', '');
    expect(claudeModels).toContain('claude-sonnet-4-6');
    expect(claudeModels).toContain('claude-opus-4-6');

    const geminiModels = await listCatalogModelsForProvider('gemini', '');
    expect(geminiModels).toContain('gemini-2.5-flash');
    expect(geminiModels.some((id) => id.includes('tts') || id.includes('image'))).toBe(false);

    const openrouterModels = await listCatalogModelsForProvider(
      'openai',
      'https://openrouter.ai/api/v1',
    );
    expect(openrouterModels).toContain('anthropic/claude-sonnet-4.6');
    expect(openrouterModels.some((id) => id.startsWith('~'))).toBe(false);

    const deepseekModels = await listCatalogModelsForProvider(
      'openai',
      'https://api.deepseek.com/v1',
    );
    expect(deepseekModels).toContain('deepseek-v4-flash');

    const customModels = await listCatalogModelsForProvider('openai', 'https://fixture.test/v1');
    expect(customModels).toEqual([]);
  });
});
