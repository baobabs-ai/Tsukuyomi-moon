export default {
  settings: {
    tabs: {
      general: '通用设置',
      models: 'AI 模型',
      proxies: '代理设置',
      sites: '网站映射',
      apiKeys: 'API Keys',
      sync: '云端同步与存储',
      embedding: '本地嵌入',
      scraper: '爬虫设置',
      importExport: '导入/导出',
      about: '关于',
    },
    deskPet: {
      title: '咸鱼桌宠',
      show: '显示咸鱼桌宠',
      showHint: '仅桌面端。收起任务中心或助手面板时，右下角的咸鱼助手会转述翻译与助手的进度。',
      saveFailed: '无法保存桌宠设置',
    },
    taskQueue: {
      title: '任务队列',
      maxConcurrent: '最大同时进行任务',
      maxConcurrentHint: '所有书籍共用的上限（1–5）。调高后排队中的章节任务会立即开始；调低不会中断正在运行的任务。',
      saveFailed: '无法保存任务队列设置',
    },
    general: {
      title: '通用设置',
      language: '界面语言',
      languageHint: '语言偏好会同步到其他设备；已有书籍的目标语言保持不变。',
      saveFailed: '无法保存界面语言',
      translationMode: '翻译模式',
      translationModeHint:
        '快速模式跳过多轮规划与复核阶段，显著加快章节翻译速度，同时仍会自动套用已有术语、角色和记忆（只读）。深度模式启用完整的规划、自动维护术语/角色与复核流程。',
      translationModeFast: '快速直译（推荐）',
      translationModeDeep: '深度模式（规划与自动维护术语）',
      translationModeSaveFailed: '无法保存翻译模式设置',
      zhCN: '简体中文',
      zhTW: '繁體中文',
      enUS: 'English',
    },
  },
};
