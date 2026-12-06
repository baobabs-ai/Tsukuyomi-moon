import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import './setup';
import {
  BillingService,
  estimateChaptersFromMicro,
  formatCredits,
  microToCredits,
  type WalletSnapshot,
} from 'src/services/billing-service';
import { useCreditsStore } from 'src/stores/credits';
import { useAIModelsStore } from 'src/stores/ai-models';
import { ensureDefaultManagedModelSeeded } from 'src/services/managed-ai-preset';
import { MANAGED_AI_BASE_URL } from 'src/services/ai/core/managed-ai';

const sampleWallet: WalletSnapshot = {
  subBalanceMicro: 6_000_000,
  subExpiresAt: 1_800_000_000_000,
  topupBalanceMicro: 3_200_000,
  starterBalanceMicro: 100_000,
  activeHoldsMicro: 50_000,
  availableForStandardMicro: 9_150_000,
  availableForStarterModelsMicro: 9_250_000,
  frozen: false,
  trialClaimedAt: 1_700_000_000_000,
  referralCode: 'FISH42',
};

describe('BillingService, useCreditsStore & managed preset auto-seeding', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('formats microcredits into integer credits and chapter estimates accurately', () => {
    expect(microToCredits(0)).toBe(0);
    expect(microToCredits(-5000)).toBe(0);
    expect(microToCredits(100_000)).toBe(100);
    expect(microToCredits(6_000_000)).toBe(6000);
    expect(formatCredits(100_000)).toBe('100');
    expect(estimateChaptersFromMicro(100_000)).toBe(6);
    expect(estimateChaptersFromMicro(0)).toBe(0);
  });

  it('fetches wallet balance, ledger, and managed models from Worker APIs with credentials', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleWallet), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            entries: [
              {
                txId: 'starter:u1',
                kind: 'starter_grant',
                starterDeltaMicro: 100_000,
                subDeltaMicro: 0,
                topupDeltaMicro: 0,
                totalDeltaMicro: 100_000,
                metadata: {},
                createdAt: 1_700_000_000_000,
              },
            ],
            total: 1,
            limit: 20,
            offset: 0,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            object: 'list',
            data: [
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
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const balance = await BillingService.getBalance();
    expect(balance).toEqual(sampleWallet);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('/api/billing/balance');
    expect(fetchSpy.mock.calls[0]?.[1]?.credentials).toBe('include');

    const ledger = await BillingService.getLedger(20, 0);
    expect(ledger.total).toBe(1);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe('/api/billing/ledger?limit=20&offset=0');

    const models = await BillingService.getManagedModels();
    expect(models).toHaveLength(1);
    expect(models[0]?.id).toBe('google/gemini-2.5-flash');
  });

  it('tracks wallet buckets, billing error dialog state, and resets cleanly in useCreditsStore', async () => {
    vi.spyOn(BillingService, 'getBalance').mockResolvedValue(sampleWallet);
    const creditsStore = useCreditsStore();

    await creditsStore.refreshBalance();
    expect(creditsStore.loaded).toBe(true);
    expect(creditsStore.totalAvailableCredits).toBe(9250);
    expect(creditsStore.monthlyCredits).toBe(6000);
    expect(creditsStore.topupCredits).toBe(3200);
    expect(creditsStore.starterCredits).toBe(100);
    expect(creditsStore.estimatedChaptersRemaining).toBe(Math.floor(9250 / 15));
    expect(creditsStore.hasStarterOnlyCredits).toBe(false);

    creditsStore.handleBillingError({
      code: 'AI_INSUFFICIENT_CREDITS',
      message: 'Need paid credits for Claude',
      model: 'anthropic/claude-sonnet-4',
      starterEligible: false,
      requiredMicro: 50_000,
      balance: {
        ...sampleWallet,
        subBalanceMicro: 0,
        topupBalanceMicro: 0,
        availableForStandardMicro: 0,
        availableForStarterModelsMicro: 100_000,
      },
    });
    expect(creditsStore.insufficientCreditsDialogVisible).toBe(true);
    expect(creditsStore.hasStarterOnlyCredits).toBe(true);
    expect(creditsStore.insufficientCreditsContext?.model).toBe('anthropic/claude-sonnet-4');

    creditsStore.reset();
    expect(creditsStore.wallet).toBeNull();
    expect(creditsStore.loaded).toBe(false);
    expect(creditsStore.insufficientCreditsDialogVisible).toBe(false);
  });

  it('auto-seeds default managed model only when signed-in user has credits and zero existing models', async () => {
    const aiModelsStore = useAIModelsStore();
    await aiModelsStore.loadModels();
    expect(aiModelsStore.models).toHaveLength(0);

    // 0 credits -> do not seed
    expect(await ensureDefaultManagedModelSeeded(aiModelsStore, 0)).toBe(false);
    expect(aiModelsStore.models).toHaveLength(0);

    // Positive credits + 0 models -> seeds 1 managed Fast preset
    expect(await ensureDefaultManagedModelSeeded(aiModelsStore, 100_000)).toBe(true);
    expect(aiModelsStore.models).toHaveLength(1);
    expect(aiModelsStore.models[0]?.baseUrl).toBe(MANAGED_AI_BASE_URL);
    expect(aiModelsStore.models[0]?.model).toBe('google/gemini-3.6-flash');
    expect(aiModelsStore.models[0]?.apiKey).toBe('');

    // Already has a model -> never seeds again or touches existing BYOK models
    expect(await ensureDefaultManagedModelSeeded(aiModelsStore, 100_000)).toBe(false);
    expect(aiModelsStore.models).toHaveLength(1);
  });
});
