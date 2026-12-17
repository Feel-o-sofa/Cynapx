import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    root: '.',
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    globalSetup: ['tests/setup/global-home.ts'],
    setupFiles: ['tests/setup/isolate-home.ts'],
    testTimeout: 30000,
    benchmark: {
      include: ['tests/benchmarks/**/*.bench.ts'],
      reporters: ['verbose'],
    },
  },
});
