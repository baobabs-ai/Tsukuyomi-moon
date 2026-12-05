import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { captureExecutionLanguages } from 'src/services/ai/tasks/utils/execution-languages';
import { TranslationService } from 'src/services/ai/tasks/translation-service';
import { executeToolCallLoop } from 'src/services/ai/tasks/utils/task-runner';
import { isGeminiFlashModel } from 'src/services/ai/core/model-config';
import { AIServiceFactory } from 'src/services/ai';
import { ToolRegistry } from 'src/services/ai/tools/tool-registry';
import type { AIModel } from 'src/services/ai/types/ai-model';
import type {
  AITool,
  TextGenerationRequest,
  TextGenerationResult,
  TextGenerationStreamCallback,
} from 'src/services/ai/types/ai-service';
import type { Paragraph } from 'src/models/novel';
import * as TaskRunner from 'src/services/ai/tasks/utils/task-runner';
import * as BooksStore from 'src/stores/books';

function makeModel(overrides: Partial<AIModel> = {}): AIModel {
  return {
    id: 'model-flash',
    name: 'Gemini Flash',
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    thinkingLevel: 'provider-default',
    enabled: true,
    apiKey: 'test-key',
    baseUrl: '',
    temperature: 0.7,
    maxInputTokens: 1000000,
    maxOutputTokens: 8192,
    isDefault: {
      translation: { enabled: true, temperature: 0.7 },
      proofreading: { enabled: false, temperature: 0.7 },
      termsTranslation: { enabled: false, temperature: 0.7 },
      assistant: { enabled: false, temperature: 0.7 },
    },
    lastEdited: new Date(),
    ...overrides,
  };
}

function makeParagraphs(): Paragraph[] {
  return [
    {
      id: 'p1',
      text: '横浜の馬車道で鳴海圭一が待っていた。',
      translations: [],
      selectedTranslationId: '',
    },
    { id: 'p2', text: 'アイスクリンの香りが漂う。', translations: [], selectedTranslationId: '' },
  ];
}

function makeAIStore() {
  return {
    activeTasks: [] as Array<{ id: string; chapterId?: string }>,
    addTask: vi.fn((_task?: unknown) => Promise.resolve('task-fast-1')),
    updateTask: vi.fn((_id: string, _patch?: Record<string, unknown>) => Promise.resolve()),
    appendThinkingMessage: vi.fn((_id: string, _message: string) => Promise.resolve()),
    appendOutputContent: vi.fn((_id: string, _chunk: string) => Promise.resolve()),
    removeTask: vi.fn((_id: string) => Promise.resolve()),
  };
}

describe('isGeminiFlashModel', () => {
  test('matches Gemini Flash identifiers across Gemini and OpenRouter-style IDs', () => {
    expect(isGeminiFlashModel('gemini', 'gemini-2.5-flash')).toBe(true);
    expect(isGeminiFlashModel('gemini', 'gemini-3-flash-preview')).toBe(true);
    expect(isGeminiFlashModel('openai', 'google/gemini-2.5-flash')).toBe(true);
    expect(isGeminiFlashModel('gemini', 'gemini-2.5-pro')).toBe(false);
    expect(isGeminiFlashModel('openai', 'gpt-4.1-mini')).toBe(false);
  });
});

describe('Fast / Direct Translation Mode', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('completes in a single turn with only add_translation_batch and skips planning/review', async () => {
    const store = makeAIStore();
    const paragraphs = makeParagraphs();
    let capturedTools: AITool[] = [];
    let turnCount = 0;

    vi.spyOn(AIServiceFactory, 'getService').mockReturnValue({
      generateText: vi.fn(
        (_config: unknown, request: TextGenerationRequest): Promise<TextGenerationResult> => {
          turnCount++;
          capturedTools = request.tools ?? [];
          return Promise.resolve({
            text: '',
            toolCalls: [
              {
                id: 'call-1',
                type: 'function',
                function: {
                  name: 'add_translation_batch',
                  arguments: JSON.stringify({
                    paragraphs: [
                      {
                        paragraph_id: 'p1',
                        translated_text: 'Keiichi Narumi waited on Bashamichi in Yokohama.',
                      },
                      {
                        paragraph_id: 'p2',
                        translated_text: 'The scent of aisukurin drifted through the air.',
                      },
                    ],
                  }),
                },
              },
            ],
          });
        },
      ),
    } as never);

    vi.spyOn(ToolRegistry, 'handleToolCall').mockResolvedValue({
      tool_call_id: 'call-1',
      role: 'tool',
      name: 'add_translation_batch',
      content: JSON.stringify({
        success: true,
        accepted_paragraphs: [
          {
            paragraph_id: 'p1',
            translated_text: 'Keiichi Narumi waited on Bashamichi in Yokohama.',
          },
          {
            paragraph_id: 'p2',
            translated_text: 'The scent of aisukurin drifted through the air.',
          },
        ],
      }),
    });

    const result = await TranslationService.translate(paragraphs, makeModel(), {
      languages: captureExecutionLanguages('en-US', 'en-US'),
      aiProcessingStore: store as never,
      bookId: 'book-1',
      workflowMode: 'fast',
    });

    expect(turnCount).toBe(1);
    expect(capturedTools.map((t) => t.function.name)).toEqual(['add_translation_batch']);
    expect(result.paragraphTranslations).toEqual([
      { id: 'p1', translation: 'Keiichi Narumi waited on Bashamichi in Yokohama.' },
      { id: 'p2', translation: 'The scent of aisukurin drifted through the air.' },
    ]);

    const statusUpdates = store.updateTask.mock.calls
      .map((call) => (call[1] as { workflowStatus?: string } | undefined)?.workflowStatus)
      .filter(Boolean);
    expect(statusUpdates).not.toContain('planning');
    expect(statusUpdates).toContain('working');
    expect(statusUpdates).toContain('end');
  });

  test('injects read-only matched terms/characters in Fast Mode and clamps Gemini Flash default thinkingLevel to low', async () => {
    const store = makeAIStore();
    const paragraphs = makeParagraphs();
    let capturedConfig: { thinkingLevel?: string | undefined } | undefined;
    let capturedHistory: Array<{ role: string; content?: string | null }> = [];

    vi.spyOn(BooksStore, 'useBooksStore').mockReturnValue({
      getBookById: () => ({
        id: 'book-1',
        title: '黒船シェフの遺言状',
        volumes: [],
        terminologies: [
          {
            id: 'term-1',
            name: '馬車道',
            translation: { id: 't1', translation: 'Bashamichi', aiModelId: 'm1' },
            translationsByLanguage: {
              'en-US': {
                value: { id: 't1', translation: 'Bashamichi', aiModelId: 'm1' },
                revision: { counter: 1, actorId: 'a' },
                updatedAt: 1,
              },
            },
          },
        ],
        characterSettings: [
          {
            id: 'char-1',
            name: '鳴海圭一',
            translation: { id: 'c1', translation: 'Keiichi Narumi', aiModelId: 'm1' },
            translationsByLanguage: {
              'en-US': {
                value: { id: 'c1', translation: 'Keiichi Narumi', aiModelId: 'm1' },
                revision: { counter: 1, actorId: 'a' },
                updatedAt: 1,
              },
            },
          },
        ],
      }),
    } as never);

    vi.spyOn(AIServiceFactory, 'getService').mockReturnValue({
      generateText: vi.fn(() => Promise.resolve({ text: '' })),
    } as never);

    vi.spyOn(TaskRunner, 'executeToolCallLoop').mockImplementation((cfg) => {
      capturedConfig = cfg.aiServiceConfig;
      capturedHistory = cfg.history;
      return Promise.resolve({
        responseText: '',
        status: 'end',
        paragraphs: new Map([
          ['p1', 'T1'],
          ['p2', 'T2'],
        ]),
      });
    });

    await TranslationService.translate(
      paragraphs,
      makeModel({ thinkingLevel: 'provider-default' }),
      {
        languages: captureExecutionLanguages('en-US', 'en-US'),
        aiProcessingStore: store as never,
        bookId: 'book-1',
        workflowMode: 'fast',
      },
    );

    expect(capturedConfig?.thinkingLevel).toBe('low');
    const userMsg = capturedHistory.find((m) => m.role === 'user')?.content ?? '';
    expect(userMsg).toContain('Bashamichi');
    expect(userMsg).toContain('Keiichi Narumi');
    expect(userMsg).not.toContain('当前为 planning 阶段');
  });

  test('respects explicit thinkingLevel on Gemini Flash and leaves Deep Mode toolset intact', async () => {
    const store = makeAIStore();
    const paragraphs = makeParagraphs();
    let fastThinking: string | undefined;
    let deepToolNames: string[] = [];

    vi.spyOn(AIServiceFactory, 'getService').mockReturnValue({
      generateText: vi.fn(() => Promise.resolve({ text: '' })),
    } as never);

    const loopSpy = vi.spyOn(TaskRunner, 'executeToolCallLoop').mockImplementation((cfg) => {
      if (cfg.fastMode) {
        fastThinking = cfg.aiServiceConfig.thinkingLevel;
      } else {
        deepToolNames = cfg.tools.map((t) => t.function.name);
      }
      return Promise.resolve({
        responseText: '',
        status: 'end',
        paragraphs: new Map([
          ['p1', 'T1'],
          ['p2', 'T2'],
        ]),
      });
    });

    await TranslationService.translate(paragraphs, makeModel({ thinkingLevel: 'none' }), {
      languages: captureExecutionLanguages('en-US', 'en-US'),
      aiProcessingStore: store as never,
      bookId: 'book-1',
      workflowMode: 'fast',
    });
    expect(fastThinking).toBe('none');

    await TranslationService.translate(
      paragraphs,
      makeModel({ thinkingLevel: 'provider-default' }),
      {
        languages: captureExecutionLanguages('en-US', 'en-US'),
        aiProcessingStore: store as never,
        bookId: 'book-1',
        workflowMode: 'deep',
      },
    );
    expect(loopSpy).toHaveBeenCalledTimes(2);
    expect(deepToolNames).toContain('update_task_status');
    expect(deepToolNames).toContain('add_translation_batch');
    expect(deepToolNames.length).toBeGreaterThan(2);
  });

  test('retries missing paragraph IDs in Fast Mode and finishes once all are received', async () => {
    const store = makeAIStore();
    let turn = 0;

    vi.spyOn(ToolRegistry, 'handleToolCall').mockImplementation((toolCall) => {
      const parsed = JSON.parse(toolCall.function.arguments || '{}') as {
        paragraphs: Array<{ paragraph_id: string; translated_text: string }>;
      };
      return Promise.resolve({
        tool_call_id: toolCall.id,
        role: 'tool',
        name: 'add_translation_batch',
        content: JSON.stringify({
          success: true,
          accepted_paragraphs: parsed.paragraphs,
        }),
      });
    });

    const result = await executeToolCallLoop({
      languages: captureExecutionLanguages('en-US', 'en-US'),
      history: [
        { role: 'system', content: 'fast system' },
        { role: 'user', content: 'translate p1 and p2' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'add_translation_batch',
            description: 'submit batch',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      generateText: vi.fn((): Promise<TextGenerationResult> => {
        turn++;
        if (turn === 1) {
          return Promise.resolve({
            text: '',
            toolCalls: [
              {
                id: 'c1',
                type: 'function',
                function: {
                  name: 'add_translation_batch',
                  arguments: JSON.stringify({
                    paragraphs: [{ paragraph_id: 'p1', translated_text: 'First' }],
                  }),
                },
              },
            ],
          });
        }
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: 'c2',
              type: 'function',
              function: {
                name: 'add_translation_batch',
                arguments: JSON.stringify({
                  paragraphs: [{ paragraph_id: 'p2', translated_text: 'Second' }],
                }),
              },
            },
          ],
        });
      }),
      aiServiceConfig: { apiKey: 'k', baseUrl: '', model: 'gemini-2.5-flash' },
      taskType: 'translation',
      chunkText: '[1] [ID: p1] A\n\n[2] [ID: p2] B',
      paragraphIds: ['p1', 'p2'],
      bookId: 'book-1',
      handleAction: vi.fn(),
      onToast: undefined,
      taskId: 'task-fast-2',
      aiProcessingStore: store as never,
      logLabel: 'TestFast',
      fastMode: true,
    });

    expect(turn).toBe(2);
    expect(result.status).toBe('end');
    expect(result.paragraphs.get('p1')).toBe('First');
    expect(result.paragraphs.get('p2')).toBe('Second');
  });

  test('appends streamed reasoning content once instead of duplicating it at turn end', async () => {
    const store = makeAIStore();
    vi.spyOn(ToolRegistry, 'handleToolCall').mockResolvedValue({
      tool_call_id: 'c1',
      role: 'tool',
      name: 'add_translation_batch',
      content: JSON.stringify({
        success: true,
        accepted_paragraphs: [{ paragraph_id: 'p1', translated_text: 'Done' }],
      }),
    });

    // Case 1: provider streams reasoning chunks AND also returns reasoningContent in final result
    await executeToolCallLoop({
      languages: captureExecutionLanguages('en-US', 'en-US'),
      history: [{ role: 'user', content: 'translate' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'add_translation_batch',
            description: 'submit',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      generateText: vi.fn(
        async (
          _cfg: unknown,
          _req: TextGenerationRequest,
          onChunk: TextGenerationStreamCallback,
        ): Promise<TextGenerationResult> => {
          await onChunk({ text: '', reasoningContent: '**Initiating Translation**', done: false });
          return {
            text: '',
            reasoningContent: '**Initiating Translation**',
            toolCalls: [
              {
                id: 'c1',
                type: 'function',
                function: {
                  name: 'add_translation_batch',
                  arguments: JSON.stringify({
                    paragraphs: [{ paragraph_id: 'p1', translated_text: 'Done' }],
                  }),
                },
              },
            ],
          };
        },
      ),
      aiServiceConfig: { apiKey: 'k', baseUrl: '', model: 'gemini-2.5-flash' },
      taskType: 'translation',
      chunkText: '[1] [ID: p1] A',
      paragraphIds: ['p1'],
      bookId: 'book-1',
      handleAction: vi.fn(),
      onToast: undefined,
      taskId: 'task-dedup-1',
      aiProcessingStore: store as never,
      logLabel: 'TestDedup',
      fastMode: true,
    });

    const streamedReasoningWrites = store.appendThinkingMessage.mock.calls
      .map((call) => String(call[1]))
      .filter((msg) => msg.includes('**Initiating Translation**'));
    expect(streamedReasoningWrites).toHaveLength(1);

    // Case 2: non-streaming provider returns reasoningContent only on final result -> still appended once
    store.appendThinkingMessage.mockClear();
    await executeToolCallLoop({
      languages: captureExecutionLanguages('en-US', 'en-US'),
      history: [{ role: 'user', content: 'translate' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'add_translation_batch',
            description: 'submit',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      generateText: vi.fn((): Promise<TextGenerationResult> =>
        Promise.resolve({
          text: '',
          reasoningContent: '**Non-streamed Reasoning**',
          toolCalls: [
            {
              id: 'c1',
              type: 'function',
              function: {
                name: 'add_translation_batch',
                arguments: JSON.stringify({
                  paragraphs: [{ paragraph_id: 'p1', translated_text: 'Done' }],
                }),
              },
            },
          ],
        }),
      ),
      aiServiceConfig: { apiKey: 'k', baseUrl: '', model: 'gemini-2.5-flash' },
      taskType: 'translation',
      chunkText: '[1] [ID: p1] A',
      paragraphIds: ['p1'],
      bookId: 'book-1',
      handleAction: vi.fn(),
      onToast: undefined,
      taskId: 'task-dedup-2',
      aiProcessingStore: store as never,
      logLabel: 'TestDedup',
      fastMode: true,
    });

    const finalOnlyWrites = store.appendThinkingMessage.mock.calls
      .map((call) => String(call[1]))
      .filter((msg) => msg.includes('**Non-streamed Reasoning**'));
    expect(finalOnlyWrites).toHaveLength(1);
  });

  test('does not drop chapter title translation on chunk 0 in Fast Mode when paragraphs submit first', async () => {
    const store = makeAIStore();
    const onTitleExtracted = vi.fn();
    let turn = 0;

    vi.spyOn(ToolRegistry, 'handleToolCall').mockImplementation((toolCall) => {
      if (toolCall.function.name === 'add_translation_batch') {
        return Promise.resolve({
          tool_call_id: toolCall.id,
          role: 'tool',
          name: 'add_translation_batch',
          content: JSON.stringify({
            success: true,
            accepted_paragraphs: [
              { paragraph_id: 'p1', translated_text: 'Paragraph 1 translated.' },
            ],
          }),
        });
      }
      return Promise.resolve({
        tool_call_id: toolCall.id,
        role: 'tool',
        name: 'update_chapter_title',
        content: JSON.stringify({
          success: true,
          new_title_translation: 'Chapter 1: Dawn',
        }),
      });
    });

    const result = await executeToolCallLoop({
      languages: captureExecutionLanguages('en-US', 'en-US'),
      history: [
        { role: 'system', content: 'fast system' },
        { role: 'user', content: 'translate chapter' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'add_translation_batch',
            description: 'submit batch',
            parameters: { type: 'object', properties: {} },
          },
        },
        {
          type: 'function',
          function: {
            name: 'update_chapter_title',
            description: 'update title',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      generateText: vi.fn((): Promise<TextGenerationResult> => {
        turn++;
        if (turn === 1) {
          return Promise.resolve({
            text: '',
            toolCalls: [
              {
                id: 'c1',
                type: 'function',
                function: {
                  name: 'add_translation_batch',
                  arguments: JSON.stringify({
                    paragraphs: [
                      { paragraph_id: 'p1', translated_text: 'Paragraph 1 translated.' },
                    ],
                  }),
                },
              },
            ],
          });
        }
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: 'c2',
              type: 'function',
              function: {
                name: 'update_chapter_title',
                arguments: JSON.stringify({
                  chapter_id: 'ch-1',
                  title_translation: 'Chapter 1: Dawn',
                }),
              },
            },
          ],
        });
      }),
      aiServiceConfig: { apiKey: 'k', baseUrl: '', model: 'gemini-2.5-flash' },
      taskType: 'translation',
      chunkText: '[1] [ID: p1] 第一章',
      paragraphIds: ['p1'],
      bookId: 'book-1',
      chunkIndex: 0,
      chapterTitle: '第一章 黎明',
      onTitleExtracted,
      handleAction: vi.fn(),
      onToast: undefined,
      taskId: 'task-fast-title-1',
      aiProcessingStore: store as never,
      logLabel: 'TestFastTitle',
      fastMode: true,
    });

    expect(turn).toBe(2);
    expect(result.status).toBe('end');
    expect(result.paragraphs.get('p1')).toBe('Paragraph 1 translated.');
    expect(result.titleTranslation).toBe('Chapter 1: Dawn');
    expect(onTitleExtracted).toHaveBeenCalledWith('Chapter 1: Dawn');
  });

  test('terminates cleanly without infinite loop in Fast Mode if model ignores chapter title reminder', async () => {
    const store = makeAIStore();
    let turn = 0;

    vi.spyOn(ToolRegistry, 'handleToolCall').mockResolvedValue({
      tool_call_id: 'c1',
      role: 'tool',
      name: 'add_translation_batch',
      content: JSON.stringify({
        success: true,
        accepted_paragraphs: [{ paragraph_id: 'p1', translated_text: 'Paragraph 1 translated.' }],
      }),
    });

    const result = await executeToolCallLoop({
      languages: captureExecutionLanguages('en-US', 'en-US'),
      history: [{ role: 'user', content: 'translate' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'add_translation_batch',
            description: 'submit batch',
            parameters: { type: 'object', properties: {} },
          },
        },
        {
          type: 'function',
          function: {
            name: 'update_chapter_title',
            description: 'update title',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      generateText: vi.fn((): Promise<TextGenerationResult> => {
        turn++;
        if (turn === 1) {
          return Promise.resolve({
            text: '',
            toolCalls: [
              {
                id: 'c1',
                type: 'function',
                function: {
                  name: 'add_translation_batch',
                  arguments: JSON.stringify({
                    paragraphs: [
                      { paragraph_id: 'p1', translated_text: 'Paragraph 1 translated.' },
                    ],
                  }),
                },
              },
            ],
          });
        }
        return Promise.resolve({ text: 'Done!' });
      }),
      aiServiceConfig: { apiKey: 'k', baseUrl: '', model: 'gemini-2.5-flash' },
      taskType: 'translation',
      chunkText: '[1] [ID: p1] 第一章',
      paragraphIds: ['p1'],
      bookId: 'book-1',
      chunkIndex: 0,
      chapterTitle: '第一章 黎明',
      handleAction: vi.fn(),
      onToast: undefined,
      taskId: 'task-fast-title-2',
      aiProcessingStore: store as never,
      logLabel: 'TestFastTitleBound',
      fastMode: true,
      maxTurns: 10,
    });

    expect(turn).toBe(2);
    expect(result.status).toBe('end');
    expect(result.paragraphs.get('p1')).toBe('Paragraph 1 translated.');
  });
});
