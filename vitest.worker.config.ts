// fallow-ignore-file unused-file
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: './wrangler.jsonc',
      },
      miniflare: {
        bindings: {
          OPENROUTER_API_KEY: 'sk-or-test-key',
          OPENROUTER_BASE_URL: 'https://openrouter.test/api/v1',
        },
      },
    }),
  ],
  test: {
    include: ['worker/**/*.do.test.ts'],
  },
});
