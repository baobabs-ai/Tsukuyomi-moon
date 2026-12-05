import { describe, it, expect } from 'vitest';
import {
  getAssistantSystemPrompt,
  getStructuredSummaryPrompt,
} from 'src/services/ai/tasks/prompts/assistant';

const EMPTY_CONTEXT = {
  currentBookId: null,
  currentChapterId: null,
  selectedParagraphId: null,
};

describe('咸鱼美人鱼助手', () => {
  it('中文对话使用咸鱼美人鱼的身份', () => {
    const prompt = getAssistantSystemPrompt('', [], EMPTY_CONTEXT);
    expect(prompt).toContain('咸鱼美人鱼');
    expect(prompt).toContain('Salted Fish Mermaid');
    expect(prompt).not.toMatch(/月詠|Tsukuyomi|猫耳|喵/);
  });
});

describe('核心约束（防数据污染）', () => {
  it('包含核心约束节标题', () => {
    const prompt = getAssistantSystemPrompt('', [], EMPTY_CONTEXT);
    expect(prompt).toContain('## 核心约束');
  });

  it('明确「写入数据库的译文必须是纯净中文译文」', () => {
    const prompt = getAssistantSystemPrompt('', [], EMPTY_CONTEXT);
    expect(prompt).toContain('译文');
    expect(prompt).toContain('纯净');
  });

  it('明令禁止角色口吻字样混入译文', () => {
    const prompt = getAssistantSystemPrompt('', [], EMPTY_CONTEXT);
    expect(prompt).toContain('不得加入角色口吻');
  });

  it('核心约束在身份段之后，借助"最近优先"压尾强化', () => {
    const prompt = getAssistantSystemPrompt('', [], EMPTY_CONTEXT);
    const idIdx = prompt.indexOf('## 身份');
    const constraintIdx = prompt.indexOf('## 核心约束');
    expect(idIdx).toBeGreaterThanOrEqual(0);
    expect(constraintIdx).toBeGreaterThan(idIdx);
  });
});

describe('上下文与拼接', () => {
  it('当 todosPrompt 为空字符串时仍能正确生成', () => {
    const prompt = getAssistantSystemPrompt('', [], EMPTY_CONTEXT);
    expect(prompt.length).toBeGreaterThan(0);
    expect(prompt).toContain('使用简体中文');
  });

  it('todosPrompt 内容会被嵌入提示词', () => {
    const prompt = getAssistantSystemPrompt('TODO_MARKER_XYZ', [], EMPTY_CONTEXT);
    expect(prompt).toContain('TODO_MARKER_XYZ');
  });

  it('提供书籍 / 章节 / 段落上下文时会注入「当前上下文」段', () => {
    const prompt = getAssistantSystemPrompt('', [], {
      currentBookId: 'book-1',
      currentChapterId: 'chap-2',
      selectedParagraphId: 'para-3',
    });
    expect(prompt).toContain('## 当前上下文');
    expect(prompt).toContain('book-1');
    expect(prompt).toContain('chap-2');
    expect(prompt).toContain('para-3');
  });
});

describe('内部任务保持中性', () => {
  it('getStructuredSummaryPrompt 输出不含美人鱼人格元素', () => {
    const newSummary = getStructuredSummaryPrompt('', '对话内容...', 'zh-CN');
    const updatedSummary = getStructuredSummaryPrompt('【已有摘要】xxx', '新增...', 'zh-CN');
    for (const out of [newSummary, updatedSummary]) {
      expect(out).not.toContain('咸鱼美人鱼');
    }
  });
});
