import { defineConfig } from 'vitest/config';
export default defineConfig({
  cacheDir: '/tmp/sapiens-integration-vite',
  test: {
    include: ['tests/integration/**/*.test.ts'],
    environment: 'node',
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 15000,
    hookTimeout: 30000,
  },
});
