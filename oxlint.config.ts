import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [
    ...cloudflare.ignorePatterns,
    '**/dist/**',
    '**/build/**',
    '**/.svelte-kit/**',
    '**/coverage/**',
    '**/patches/**',
    // Svelte components stay with eslint-plugin-svelte.
    '**/*.svelte',
    '.pi/**',
  ],
  options: {
    ...cloudflare.options,
    reportUnusedDisableDirectives: 'off',
  },
  overrides: [
    // These tests exercise DOM class identity in JSDOM; runtime code uses structural checks.
    {
      files: ['client/**/*.test.ts', 'client/src/test/**/*.ts', 'server/**/*.test.ts'],
      rules: {
        '@nkzw/no-instanceof': 'off',
      },
    },
    // Test fixtures use partial SDK objects; runtime sources must prove their assertions.
    {
      files: ['**/*.{test,spec,integration,e2e}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}', '**/__tests__/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}', 'client/src/test/**/*.ts'],
      rules: {
        'typescript/no-unsafe-type-assertion': 'off',
      },
    },
    // These tests exercise namespaced APIs or Vitest's module-namespace typing.
    {
      files: [
        'client/src/lib/smd-renderer.test.ts',
        'client/src/lib/smd-underscore-fix.test.ts',
        'server/src/manager/extension.test.ts',
        'server/src/session-manager-real-bindings.test.ts',
        'server/src/voice/session-binding.test.ts',
        'server/src/ws-folder-commands.test.ts',
        'server/src/manager/spill.test.ts',
        'server/src/index.test.ts',
      ],
      rules: {
        'import/no-namespace': 'off',
      },
    },
    // Svelte 5 runes in .svelte.ts modules look like plain TS to oxlint.
    {
      files: ['**/*.svelte.ts', '**/*.svelte.js'],
      globals: {
        $state: 'readonly',
        $derived: 'readonly',
        $effect: 'readonly',
        $props: 'readonly',
        $bindable: 'readonly',
        $inspect: 'readonly',
      },
    },
  ],
  rules: {
    // Pending: violations exist in the codebase. Re-enable each as its
    // violations are fixed or the rule is rejected with a written reason.
    // Console remains the current logging surface. A logging framework is a
    // separate future change; do not alter runtime output in this migration.
    'no-console': 'off',
    'quality/no-chained-type-assertions': 'off',
    // Extension and provider results are intentionally opaque pending a shared payload contract.
    'quality/no-unsafe-dictionary-type': 'off',
    'typescript/no-misused-promises': 'off',
    'typescript/no-unsafe-argument': 'off',
    'typescript/no-unsafe-assignment': 'off',
    'typescript/no-unsafe-call': 'off',
    'typescript/no-unsafe-member-access': 'off',
    'typescript/no-unsafe-return': 'off',
    'unicorn/consistent-function-scoping': 'off',
    // Rejected: its autofix rewrites arr[arr.length - 1] to arr.at(-1), which
    // widens the type to T | undefined and breaks code relying on indexed
    // access being defined. Re-enable only with explicit narrowing at each site.
    'unicorn/prefer-at': 'off',
    // Rejected: its autofix rewrites anonymous function expressions into
    // arrows. Arrows are not constructible, so vitest class mocks written as
    // vi.fn(function () { ... }) break at new-time under this rule.
    'prefer-arrow-callback': 'off',
    'unicorn/prefer-top-level-await': 'off',
  },
});
