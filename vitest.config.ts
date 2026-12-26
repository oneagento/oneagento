import { configDefaults, defineConfig } from 'vitest/config';

// Tests that open real WebRTC connections (libdatachannel) run in a second, separate step: on macOS
// its ICE does not complete while every core is busy, which the main run's one-process-per-file
// parallelism causes (#64). `npm test` runs both steps.
const NATIVE = ['packages/cli/test/webrtc-native.test.ts', 'plugins/network-webrtc/test/datachannel.test.ts'];
const native = process.env.AGENTO_TEST_NATIVE === '1';

export default defineConfig({
  test: {
    include: native ? NATIVE : ['packages/*/test/**/*.test.ts', 'plugins/*/test/**/*.test.ts'],
    exclude: native ? configDefaults.exclude : [...configDefaults.exclude, ...NATIVE],
    environment: 'node',
    // No pop-ups on the screen of whoever runs the tests.
    env: { AGENTO_NO_DESKTOP_ALERTS: '1' },
    restoreMocks: true,
    globalSetup: ['tools/test/temp-folder.ts', 'tools/test/postgres-teardown.ts'],
    // `npm run coverage` (CI "gates" job). The thresholds are a ratchet at the measured level
    // (spec 17 ISS-142): raise them as coverage grows, never lower them.
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts', 'plugins/*/src/**/*.ts'],
      reporter: ['text-summary', 'json-summary'],
      // Measured 2026-12-24: statements 85.5, branches 72.6, functions 86.2, lines 90.1.
      thresholds: { statements: 85, branches: 72, functions: 85, lines: 89 },
    },
  },
});
