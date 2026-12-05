import { translateText } from 'src/i18n/translate';
import { APP_LOCALES, type AppLocale } from 'src/models/locale';
import type { TaskQueueItemError } from 'src/models/task-queue';
import { getErrorMessage } from 'src/utils/error-message';
import { LocalizedError, localizedErrorCode } from 'src/utils/localized-error';
import { formatTaskDuration } from 'src/utils/time-utils';

interface TaskErrorPresentation {
  summary: string;
  detail?: string;
}

/** IndexedDB 中保存可翻译的错误键，显示语言由查看任务的标签页决定。 */
export function serializeTaskError(error: unknown): TaskQueueItemError {
  const record = {
    code: localizedErrorCode(error, 'UNKNOWN'),
    message: getErrorMessage(error, ''),
  };
  if (error instanceof LocalizedError) {
    return { ...record, messageKey: error.messageKey, values: { ...error.values } };
  }
  return record;
}

// 早期版本及其他 AI 活动可能只保存了显示字符串。
const missingKeyMessages = new Set(
  APP_LOCALES.map((locale) => translateText(locale, 'settingsUi.models.errors.apiKeyRequired')),
);

function retryDuration(message: string, locale: AppLocale): string | undefined {
  const match = /\bretry in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?=[.\s]|$)/i.exec(
    message,
  );
  if (!match || !match.slice(1).some(Boolean)) return;
  const seconds = Math.ceil(
    Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0),
  );
  if (!Number.isSafeInteger(seconds) || seconds < 1) return;
  if (seconds < 3600) return formatTaskDuration(0, seconds * 1000, undefined, locale);
  const minutes = Math.ceil(seconds / 60);
  return translateText(locale, 'taskQueueUi.errors.hoursMinutes', {
    hours: Math.floor(minutes / 60),
    minutes: minutes % 60,
  });
}

function geminiQuotaSummary(message: string, locale: AppLocale): string {
  const limit = /\blimit:\s*(\d+)\b/i.exec(message)?.[1];
  const period = /requests per (minute|day)\b/i.exec(message)?.[1]?.toLowerCase();
  const summary =
    limit && period
      ? translateText(
          locale,
          period === 'day' ? 'taskQueueUi.errors.geminiDay' : 'taskQueueUi.errors.geminiMinute',
          { limit },
        )
      : translateText(locale, 'taskQueueUi.errors.geminiQuota');
  const duration = retryDuration(message, locale);
  return duration
    ? translateText(locale, 'taskQueueUi.errors.retryAfter', { summary, duration })
    : summary;
}

/** 只处理已知的本地消息或 Gemini 配额诊断；详情沿用 SDK 已脱敏的原文。 */
export function presentTaskError(
  error: TaskQueueItemError | string,
  locale: AppLocale,
): TaskErrorPresentation {
  const message = (typeof error === 'string' ? error : error.message).trim();
  const record = typeof error === 'string' ? undefined : error;
  if (
    record?.code === 'AI_API_KEY_REQUIRED' ||
    record?.code === 'API_KEY_REQUIRED' ||
    missingKeyMessages.has(message)
  ) {
    return { summary: translateText(locale, 'taskQueueUi.errors.missingKey') };
  }
  if (record?.messageKey)
    return { summary: translateText(locale, record.messageKey, record.values) };
  if (/quota exceeded for metric:\s*generativelanguage\.googleapis\.com\//i.test(message)) {
    return { summary: geminiQuotaSummary(message, locale), detail: message };
  }
  if (message.length > 240 || message.includes('\n')) {
    return { summary: translateText(locale, 'taskQueueUi.errors.longError'), detail: message };
  }
  return { summary: message || translateText(locale, 'appUi.taskToast.unknownError') };
}
