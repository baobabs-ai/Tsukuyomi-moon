import { defineConfig, type Plugin } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';

export default defineConfig({
  // 项目主构建用的是 rolldown-vite，@vitejs/plugin-vue 的类型跟着 rolldown 走，
  // 而 vitest 内置的是 rollup 版 vite —— 运行时兼容，仅类型不一致，故显式收敛
  plugins: [tsconfigPaths(), vue() as unknown as Plugin],
  resolve: {
    alias: [
      { find: 'bun:test', replacement: path.resolve(__dirname, 'src/__tests__/bun-test-shim.ts') },
      // 只替换 `#q-app` 本身；`#q-app/electron/main` 等子路径不走这个桩
      {
        find: /^#q-app$/,
        replacement: path.resolve(__dirname, 'src/__tests__/quasar-wrappers-stub.ts'),
      },
      // 主进程用的路径辅助函数：tsconfig 里只映射到类型声明，这里指向真正的实现，
      // 覆盖率收集转换 src-electron/electron-main.ts 时才解析得到
      {
        find: /^#q-app\/electron\/main$/,
        replacement: path.resolve(
          __dirname,
          'node_modules/@quasar/app-vite/exports/electron/main-runtime.js',
        ),
      },
      {
        find: 'cloudflare:workers',
        replacement: path.resolve(__dirname, 'worker/__tests__/cloudflare-workers-stub.ts'),
      },
    ],
  },
  test: {
    environment: 'jsdom',
    environmentOptions: {
      jsdom: {
        url: 'http://localhost/',
      },
    },
    setupFiles: ['src/__tests__/vitest-setup.ts'],
    include: ['src/**/*.test.ts', 'worker/**/*.test.ts'],
    exclude: ['node_modules/**', 'worker/**/*.do.test.ts'],
    globals: false,
    coverage: {
      provider: 'istanbul',
      reporter: ['json', 'text-summary'],
      reportsDirectory: 'coverage',
      // Electron 主进程与 Cloudflare Worker 的代码也有测试：收集覆盖率供质量检查使用
      include: ['src/**/*.ts', 'src-electron/**/*.ts', 'worker/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'src/__tests__/**',
        'worker/**/*.test.ts',
        'worker/__tests__/**',
        'src/auto-*.d.ts',
        'src/**/*.d.ts',
      ],
    },
  },
});
