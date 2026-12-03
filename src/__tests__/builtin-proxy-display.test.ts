import { describe, expect, it } from 'vitest';
import './setup';
import { DEFAULT_CORS_PROXY_FOR_AI, DEFAULT_PROXY_LIST, displayProxy } from '../constants/proxy';

describe('默认代理列表与显示投影', () => {
  it('默认不内置第三方代理，避免用户 API Key 经外部代理转发', () => {
    expect(DEFAULT_PROXY_LIST).toEqual([]);
    expect(DEFAULT_CORS_PROXY_FOR_AI).toBe('');
  });

  it('自定义代理保持原文返回', () => {
    const custom = { id: 'custom-1', name: '自建', url: 'https://x/?{url}' };
    expect(displayProxy(custom, 'en-US')).toBe(custom);
  });
});
