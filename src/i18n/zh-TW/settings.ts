export default {
  settings: {
    tabs: {
      general: '一般設定',
      models: 'AI 模型',
      proxies: '代理設定',
      sites: '網站對應',
      apiKeys: 'API Keys',
      sync: '雲端同步與儲存',
      embedding: '本機嵌入',
      scraper: '爬蟲設定',
      importExport: '匯入/匯出',
      about: '關於',
    },
    deskPet: {
      title: '鹹魚桌寵',
      show: '顯示鹹魚桌寵',
      showHint: '僅桌面端。收合任務中心或助手面板時，右下角的鹹魚助手會轉述翻譯與助手的進度。',
      saveFailed: '無法儲存桌寵設定',
    },
    taskQueue: {
      title: '任務佇列',
      maxConcurrent: '最大同時進行任務',
      maxConcurrentHint: '所有書籍共用的上限（1–5）。調高後排隊中的章節任務會立即開始；調低不會中斷正在執行的任務。',
      saveFailed: '無法儲存任務佇列設定',
    },
    general: {
      title: '一般設定',
      language: '介面語言',
      languageHint: '語言偏好會同步至其他裝置；既有書籍的目標語言保持不變。',
      saveFailed: '無法儲存介面語言',
      translationMode: '翻譯模式',
      translationModeHint:
        '快速模式跳過多輪規劃與覆核階段，顯著加快章節翻譯速度，同時仍會自動套用既有術語、角色與記憶（唯讀）。深度模式啟用完整的規劃、自動維護術語/角色與覆核流程。',
      translationModeFast: '快速直譯（推薦）',
      translationModeDeep: '深度模式（規劃與自動維護術語）',
      translationModeSaveFailed: '無法儲存翻譯模式設定',
      zhCN: '简体中文',
      zhTW: '繁體中文',
      enUS: 'English',
    },
  },
};
