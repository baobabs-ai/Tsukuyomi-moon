import { describe, expect, it, mock, beforeEach } from 'bun:test';
import './setup';
import { aiModelService } from '../services/ai-model-service';
import { getDB } from '../utils/indexed-db';
import { createDefaultManagedAIModel } from '../services/ai/core/managed-ai';
import type { AIModel } from '../services/ai/types/ai-model';

describe('AIModelService', () => {
  beforeEach(async () => {
    await aiModelService.clearModels();
  });

  it('should get all models', async () => {
    const models = await aiModelService.getAllModels();
    expect(models).toEqual([]);
  });

  it('should get a model by id', async () => {
    await aiModelService.clearModels();
    const mockModel = { id: '1', name: 'Test Model' };

    await aiModelService.saveModel(mockModel as AIModel);

    const model = await aiModelService.getModel('1');
    expect(model).toEqual(mockModel as unknown as AIModel);
  });

  it('migrates saved managed IDs without altering custom names, task configuration or BYOK', async () => {
    const managed = createDefaultManagedAIModel({
      id: 'old',
      name: 'My editor',
      modelId: 'google/gemini-2.5-pro',
    });
    const byok = {
      ...managed,
      id: 'own',
      apiKey: 'local-test',
      baseUrl: 'https://openrouter.ai/api/v1',
    };
    const db = await getDB();
    await db.put('ai-models', managed);
    await db.put('ai-models', byok);
    expect(await aiModelService.getModel(managed.id)).toEqual({
      ...managed,
      model: 'google/gemini-4-hydrogen',
    });
    expect(await aiModelService.getAllModels()).toContainEqual(byok);
    expect(await db.get('ai-models', managed.id)).toEqual({
      ...managed,
      model: 'google/gemini-4-hydrogen',
    });
    expect(await db.get('ai-models', byok.id)).toEqual(byok);

    const oldDeepSeekManaged = createDefaultManagedAIModel({
      id: 'old-ds',
      name: 'DeepSeek V3',
      modelId: 'deepseek/deepseek-chat-v3-0324',
    });
    const oldDeepSeekByok = {
      ...oldDeepSeekManaged,
      id: 'own-ds',
      apiKey: 'local-ds-key',
      baseUrl: 'https://openrouter.ai/api/v1',
    };
    await db.put('ai-models', oldDeepSeekManaged);
    await db.put('ai-models', oldDeepSeekByok);
    expect(await aiModelService.getModel(oldDeepSeekManaged.id)).toEqual({
      ...oldDeepSeekManaged,
      model: 'deepseek/deepseek-v4.1-flash',
    });
    expect(await aiModelService.getModel(oldDeepSeekByok.id)).toEqual(oldDeepSeekByok);
  });

  it('should save a model', async () => {
    await aiModelService.clearModels();
    const model = { id: '1', name: 'Test Model' } as AIModel;
    await aiModelService.saveModel(model);
    const saved = await aiModelService.getModel('1');
    expect(saved).toEqual(model);
  });

  it('should bulk save models', async () => {
    await aiModelService.clearModels();
    const models = [
      { id: '1', name: 'Model 1' },
      { id: '2', name: 'Model 2' },
    ] as AIModel[];

    await aiModelService.bulkSaveModels(models);
    const saved = await aiModelService.getAllModels();
    expect(saved).toHaveLength(2);
  });

  it('should delete a model', async () => {
    await aiModelService.clearModels();
    await aiModelService.saveModel({ id: '1', name: 'Test Model' } as AIModel);
    await aiModelService.deleteModel('1');
    const model = await aiModelService.getModel('1');
    expect(model).toBeUndefined();
  });

  it('should clear all models', async () => {
    await aiModelService.saveModel({ id: '1', name: 'Test Model' } as AIModel);
    await aiModelService.clearModels();
    const models = await aiModelService.getAllModels();
    expect(models).toHaveLength(0);
  });
});
