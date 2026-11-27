import { defineConfig } from 'vitest/config';

// Fast, deterministic tests. Tests that call a real model run with `pnpm test:agent`.
export default defineConfig({
  test: {
    include: ['packages/**/*.test.ts', 'apps/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'apps/intake/test/**'],
    testTimeout: 20_000,
    fileParallelism: false,
  },
});
