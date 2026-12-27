// Mutation tests (P8-05, ISS-141): the code that keeps the agent inside its limits is broken in small
// ways, and the tests must notice. Nightly only; by hand: `npm run mutation`.
export default {
  testRunner: 'vitest',
  // Only tests that import these files directly: Stryker works on a copy, and `@oneagento/*` still points at the original.
  vitest: { configFile: 'vitest.mutation.config.ts' },
  mutate: [
    'packages/tools-core/src/jail.ts',
    'packages/tools-core/src/shell-parse.ts',
    'packages/tools-core/src/egress.ts',
    'packages/engine/src/pipeline.ts',
    'packages/contracts/src/principal.ts',
  ],
  // Texts for people are not what this is about.
  mutator: { excludedMutations: ['StringLiteral'] },
  coverageAnalysis: 'perTest',
  incremental: true,
  incrementalFile: 'reports/mutation/incremental.json',
  ignorePatterns: ['.claude', 'docs', 'reports', 'coverage', '.env'],
  reporters: ['clear-text', 'progress-append-only', 'json'],
  clearTextReporter: { allowColor: false, logTests: false },
  // Measured 2026-12-25: 81 % (pipeline 92, jail 86, principal 79, egress 79, shell-parse 76). A ratchet:
  // raise it as tests grow. Many survivors change nothing that can be seen, so 100 is not the aim.
  thresholds: { high: 90, low: 80, break: 78 },
  timeoutMS: 20_000,
  concurrency: 4,
};
