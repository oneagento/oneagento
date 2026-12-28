import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', 'plugins/web/app/**', 'plugins/web/pages/**', '**/node_modules/**', 'coverage/**', '.claude/**', '.stryker-tmp/**', 'reports/**', 'site/.vitepress/cache/**', 'site/.vitepress/.temp/**'] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    files: ['packages/**/*.ts', 'plugins/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-restricted-imports': ['error', { patterns: [{ group: ['@oneagento/*/src/*'], message: 'Import the package entry point, not its internals.' }] }],
    },
  },
  {
    // Library code (spec 17 ISS-094, ISS-107). A size budget: no source file over 1,000 lines
    // (near it today: cli/src/main.ts, migrate/src/importer.ts, llm/src/gateway.ts, engine/src/hub.ts;
    // split them before adding to them). Output goes through the logger or the CLI's `Io`, never
    // the console. A promise is awaited, returned, or explicitly `void`ed: a forgotten one loses
    // its error (needs type information, so it is limited to source files).
    files: ['packages/*/src/**/*.ts', 'plugins/*/src/**/*.ts'],
    ignores: ['packages/client/src/schema.ts'], // generated from docs/openapi.yaml
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      'max-lines': ['error', { max: 1000 }],
      'no-console': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },
  {
    files: ['tools/**/*.mjs', 'packages/*/bin/*.mjs', '*.js'],
    languageOptions: { globals: { process: 'readonly', console: 'readonly' } },
  },
);
