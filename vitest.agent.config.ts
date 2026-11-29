import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

// Agent tests against the real model through LiveKit Inference: need .env, the network, and a little credit.
export default defineConfig({
  test: {
    include: ['apps/intake/test/intake.test.ts'],
    env: loadEnv('test', process.cwd(), ''),
    testTimeout: 60_000,
    fileParallelism: false,
  },
});
