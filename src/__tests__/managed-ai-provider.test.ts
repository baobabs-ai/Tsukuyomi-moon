import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isManagedAiBaseUrl,
  MANAGED_AI_BASE_URL,
  createDefaultManagedAIModel,
} from 'src/services/ai/core/managed-ai';
import { normalizeBaseUrl } from 'src/services/ai/providers/ai-sdk/messages';
import { createProxyFetch } from 'src/services/ai/providers/ai-sdk/request';
import { AiSdkAIService } from 'src/services/ai/providers/ai-sdk/service';
import { ConfigService } from 'src/services/ai/tasks/config-service';
import {
  onManagedAiBillingError,
  onManagedAiSettled,
  type ManagedAiBillingErrorPayload,
} from 'src/services/managed-ai-events';
import { restoreLocalModelCredentials, stripCloudCredentials } from 'src/utils/sync-strip';
import type { AppSettings } from 'src/models/settings';

describe('Managed AI provider wiring (keyless proxy, 402/403 non-retry, Cloud Sync)', () => {
  const unsubscribers: Array<() => void> = [];

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    while (unsubscribers.length > 0) {
      unsubscribers.pop()?.();
    }
    vi.restoreAllMocks();
  });

  it('recognizes relative and same-origin /api/managed-ai/v1 URLs and rejects cross-origin URLs', () => {
    expect(isManagedAiBaseUrl(MANAGED_AI_BASE_URL)).toBe(true);
    expect(isManagedAiBaseUrl('/api/managed-ai/v1/')).toBe(true);
    expect(isManagedAiBaseUrl(`${window.location.origin}/api/managed-ai/v1`)).toBe(true);
    expect(isManagedAiBaseUrl(`${window.location.origin}/api/managed-ai/v1/chat/completions`)).toBe(
      true,
    );
    expect(isManagedAiBaseUrl('https://evil.example.com/api/managed-ai/v1')).toBe(false);
    expect(isManagedAiBaseUrl('https://api.openai.com/v1')).toBe(false);
    expect(isManagedAiBaseUrl('/api/ai/api.openai.com/v1')).toBe(false);
    expect(isManagedAiBaseUrl('')).toBe(false);
    expect(isManagedAiBaseUrl(undefined)).toBe(false);
  });

  it('normalizes relative /api/managed-ai/v1 against window.location.origin', () => {
    expect(normalizeBaseUrl('/api/managed-ai/v1')).toBe(
      `${window.location.origin}/api/managed-ai/v1`,
    );
    expect(normalizeBaseUrl('/api/managed-ai/v1/')).toBe(
      `${window.location.origin}/api/managed-ai/v1`,
    );
  });

  it('allows keyless getAvailableModels on /api/managed-ai/v1 with same-origin credentials while rejecting keyless external endpoints', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'google/gemini-2.5-flash', object: 'model', owned_by: 'google' },
            { id: 'openai/gpt-4.1-mini', object: 'model', owned_by: 'openai' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const service = new AiSdkAIService('openai');
    const managedRes = await service.getAvailableModels({
      apiKey: '',
      baseUrl: MANAGED_AI_BASE_URL,
      useCorsProxy: false,
    });

    expect(managedRes.success).toBe(true);
    expect(managedRes.models?.map((m) => m.id)).toEqual([
      'google/gemini-2.5-flash',
      'openai/gpt-4.1-mini',
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [reqInput, reqInit] = fetchSpy.mock.calls[0]!;
    const reqUrl =
      typeof reqInput === 'string'
        ? reqInput
        : reqInput instanceof URL
          ? reqInput.toString()
          : reqInput.url;
    expect(reqUrl).toBe(`${window.location.origin}/api/managed-ai/v1/models`);
    expect(reqInit?.credentials).toBe('same-origin');
    const headers = reqInit?.headers as Record<string, string> | undefined;
    expect(headers?.Authorization).toBeUndefined();

    // External BYOK endpoint MUST still require API key
    const byokRes = await service.getAvailableModels({
      apiKey: '',
      baseUrl: 'https://api.openai.com/v1',
      useCorsProxy: false,
    });
    expect(byokRes.success).toBe(false);
  });

  it('handles HTTP 402 INSUFFICIENT_CREDITS without retrying and emits structured billing event', async () => {
    const wallet = {
      subBalanceMicro: 0,
      subExpiresAt: 0,
      topupBalanceMicro: 0,
      starterBalanceMicro: 100_000,
      activeHoldsMicro: 0,
      availableForStandardMicro: 0,
      availableForStarterModelsMicro: 100_000,
      frozen: false,
      trialClaimedAt: 1_700_000_000_000,
      referralCode: 'REF123',
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 'INSUFFICIENT_CREDITS',
          message: 'Insufficient credits for this model.',
          error: {
            code: 'INSUFFICIENT_CREDITS',
            message: 'Insufficient credits for this model.',
            type: 'billing_error',
          },
          model: 'anthropic/claude-sonnet-4',
          starterEligible: false,
          requiredMicro: 50_000,
          balance: wallet,
        }),
        { status: 402, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const receivedEvents: ManagedAiBillingErrorPayload[] = [];
    unsubscribers.push(onManagedAiBillingError((ev) => receivedEvents.push(ev)));

    const proxyFetch = createProxyFetch(false, undefined, []);
    let caught: unknown;
    try {
      await proxyFetch(`${window.location.origin}/api/managed-ai/v1/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({ model: 'anthropic/claude-sonnet-4' }),
      });
    } catch (error) {
      caught = error;
    }

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[1]?.credentials).toBe('same-origin');
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { code?: string }).code).toBe('AI_INSUFFICIENT_CREDITS');
    expect((caught as { isRetryable?: boolean }).isRetryable).toBe(false);
    expect(receivedEvents).toHaveLength(1);
    expect(receivedEvents[0]).toMatchObject({
      code: 'AI_INSUFFICIENT_CREDITS',
      model: 'anthropic/claude-sonnet-4',
      starterEligible: false,
      requiredMicro: 50_000,
      balance: wallet,
    });
  });

  it('handles HTTP 403 ACCOUNT_FROZEN without retrying and emits AI_ACCOUNT_FROZEN', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 'ACCOUNT_FROZEN',
          message: 'Account billing is frozen.',
          error: {
            code: 'ACCOUNT_FROZEN',
            message: 'Account billing is frozen.',
            type: 'billing_error',
          },
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const receivedEvents: ManagedAiBillingErrorPayload[] = [];
    unsubscribers.push(onManagedAiBillingError((ev) => receivedEvents.push(ev)));

    const proxyFetch = createProxyFetch(false, undefined, []);
    let caught: unknown;
    try {
      await proxyFetch(`${window.location.origin}/api/managed-ai/v1/chat/completions`, {
        method: 'POST',
      });
    } catch (error) {
      caught = error;
    }

    expect((caught as { code?: string }).code).toBe('AI_ACCOUNT_FROZEN');
    expect((caught as { isRetryable?: boolean }).isRetryable).toBe(false);
    expect(receivedEvents).toHaveLength(1);
    expect(receivedEvents[0]?.code).toBe('AI_ACCOUNT_FROZEN');
  });

  it('allows keyless ConfigService.testAvailability on managed models and emits settled event on success', async () => {
    const sseBody = [
      'data: {"id":"gen-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\n',
      'data: {"id":"gen-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":1,"total_tokens":6,"cost":0.00001}}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );

    let settledCount = 0;
    unsubscribers.push(
      onManagedAiSettled(() => {
        settledCount += 1;
      }),
    );

    const managedModel = createDefaultManagedAIModel({ id: 'managed-1' });
    const result = await ConfigService.testAvailability(managedModel, { uiLocale: 'en-US' });

    expect(result.success).toBe(true);
    expect(settledCount).toBe(1);
  });

  it('preserves keyless managed models cleanly across Cloud Sync strip and restore', () => {
    const managedModel = createDefaultManagedAIModel({ id: 'managed-sync-1' });
    const stripped = stripCloudCredentials({
      appSettings: {} as AppSettings,
      aiModels: [managedModel],
    });
    expect(stripped.aiModels).toHaveLength(1);
    expect(stripped.aiModels[0]?.baseUrl).toBe(MANAGED_AI_BASE_URL);
    expect(stripped.aiModels[0]?.apiKey).toBe('');

    const restored = restoreLocalModelCredentials(stripped.aiModels, [managedModel]);
    expect(restored).toHaveLength(1);
    expect(restored[0]?.baseUrl).toBe(MANAGED_AI_BASE_URL);
    expect(restored[0]?.apiKey).toBe('');
  });
});
