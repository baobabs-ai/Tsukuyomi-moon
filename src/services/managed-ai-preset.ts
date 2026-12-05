import type { AIModel } from 'src/services/ai/types/ai-model';
import { createDefaultManagedAIModel } from 'src/services/ai/core/managed-ai';

export interface ManagedSeedTargetStore {
  isLoaded: boolean;
  models: readonly AIModel[];
  loadModels(): Promise<void>;
  addModel(model: AIModel): Promise<void>;
}

/**
 * Zero-config onboarding helper: when a signed-in user has positive managed credits (starter or
 * paid) and has ZERO AI models configured yet, auto-seed a single default "Salted Fish Fast
 * (Managed)" preset. Existing BYOK setups (models.length > 0) are never modified.
 */
export async function ensureDefaultManagedModelSeeded(
  aiModelsStore: ManagedSeedTargetStore,
  availableMicro: number,
): Promise<boolean> {
  if (availableMicro <= 0) return false;
  if (!aiModelsStore.isLoaded) {
    await aiModelsStore.loadModels();
  }
  if (aiModelsStore.models.length > 0) return false;
  await aiModelsStore.addModel(createDefaultManagedAIModel());
  return true;
}
