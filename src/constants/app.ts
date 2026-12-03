/**
 * 应用常量
 * 统一管理应用名称、版本等信息
 */

/**
 * 应用名称常量
 */
export const APP_NAME = {
  /** 英文短名称 */
  en: 'Salted Fish',
  /** 中文名称 */
  zh: '咸鱼翻译',
  /** 完整英文名称 */
  fullEn: 'Salted Fish Translator',
  /** 完整中文名称 */
  fullZh: '咸鱼翻译器',
  /** 完整名称 */
  full: 'Salted Fish Translator',
  /** 显示名称（用于 UI） */
  display: 'Salted Fish Translator',
  /** 描述 */
  description: {
    en: 'AI Novel Translator',
    zh: 'AI 小说翻译器',
  },
} as const;

/**
 * 应用信息
 */
const APP_INFO = {
  name: APP_NAME,
  description: {
    en: 'AI Novel Translator',
    zh: 'AI 小说翻译器',
  },
} as const;

