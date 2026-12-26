import { defineConfig } from 'vitest/config';

// The tests Stryker runs (stryker.config.mjs).
export default defineConfig({
  test: {
    include: ['packages/tools-core/test/*.test.ts', 'packages/contracts/test/*.test.ts', 'packages/engine/test/{loop,hub,golden-turn,restart,pipeline}.test.ts'],
    environment: 'node',
    restoreMocks: true,
  },
});
