import './setup';
import { describe, expect, it } from 'vitest';
import {
  presentTaskError,
  serializeTaskError,
} from '../services/chapter-task/task-error-presentation';
import { LocalizedError } from '../utils/localized-error';
import { taskErrorToast } from '../composables/main-layout/task-status-toasts';
import type { AIProcessingTask } from '../stores/ai-processing';

const quota = (period: string, limit: number, delay: string) =>
  'You exceeded your current quota, please check your plan and billing details. ' +
  'For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. ' +
  '* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, ' +
  `limit: ${limit}, model: gemini-3.6-flash, description: Generate content requests per ${period} ` +
  `limit exceeded on Free Tier. Please retry in ${delay}.`;

describe('任务历史的错误说明', () => {
  it('旧队列、纯文字活动和新队列都使用当前界面语言', () => {
    const error = new LocalizedError(
      'AI_API_KEY_REQUIRED',
      'settingsUi.models.errors.apiKeyRequired',
    );
    const saved = JSON.parse(JSON.stringify(serializeTaskError(error)));
    for (const record of [
      saved,
      { code: error.code, message: 'API Key 不能为空' },
      'API Key 不能為空',
    ]) {
      expect(presentTaskError(record, 'en-US')).toEqual({
        summary: 'Add an API key for this model in AI Models, then retry.',
      });
      expect(presentTaskError(record, 'zh-TW').summary).toContain('金鑰');
    }
  });

  it('序列化保留错误键与插值，之后可切换语言', () => {
    const error = new LocalizedError(
      'UNSUPPORTED',
      'settingsUi.models.errors.unsupportedProvider',
      { provider: 'Example' },
    );
    expect(presentTaskError(serializeTaskError(error), 'en-US').summary).toBe(
      error.messageFor('en-US'),
    );
  });

  it.each([
    [
      'minute',
      5,
      '10.317128471s',
      'Gemini reached its limit of 5 requests per minute. Retry after 11s.',
    ],
    [
      'day',
      20,
      '13h14m58.273050128s',
      'Gemini reached its limit of 20 requests per day. Retry after 13h 15m.',
    ],
  ] as const)('Gemini 的 %s 限额使用简短说明，保留原始诊断', (period, limit, delay, expected) => {
    const message = quota(period, limit, delay);
    expect(presentTaskError({ code: 'UNKNOWN', message }, 'en-US')).toEqual({
      summary: expected,
      detail: message,
    });
    const task = {
      type: 'termsTranslation',
      status: 'error',
      modelName: 'Gemini',
      message,
    } as AIProcessingTask;
    expect(taskErrorToast(task, 'en-US').detail).toContain(expected);
    expect(taskErrorToast(task, 'en-US').detail).not.toContain('googleapis.com');
    expect(presentTaskError(message, 'zh-CN').summary).toContain('达到');
  });

  it('缺少重试间隔时不猜测，其他错误保持原意', () => {
    const message = quota('day', 20, 'later');
    expect(presentTaskError(message, 'en-US').summary).toBe(
      'Gemini reached its limit of 20 requests per day.',
    );
    expect(presentTaskError('Network connection lost', 'en-US')).toEqual({
      summary: 'Network connection lost',
    });
    expect(presentTaskError('Cloud storage quota exceeded', 'en-US')).toEqual({
      summary: 'Cloud storage quota exceeded',
    });
  });
});
