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
    // nkzw and cloudflare enable some rules via overrides, which win over
    // root rules. Hold the off state with an override of our own.
    {
      files: ['**/*.{ts,tsx,mts,cts}', '**/*.{js,jsx,mjs,cjs}'],
      rules: {
        '@typescript-eslint/no-floating-promises': 'off',
        'typescript/no-floating-promises': 'off',
        'typescript/only-throw-error': 'off',
      },
    },
    // These tests exercise a namespaced API and spy on a live ESM module.
    {
      files: ['client/src/lib/smd-renderer.test.ts', 'client/src/lib/smd-underscore-fix.test.ts', 'server/src/manager/extension.test.ts'],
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
    '@nkzw/no-instanceof': 'off',
    // Console remains the current logging surface. A logging framework is a
    // separate future change; do not alter runtime output in this migration.
    'no-console': 'off',
    'no-promise-executor-return': 'off',
    'oxc/no-accumulating-spread': 'off',
    'quality/no-array-filter-map': 'off',
    'quality/no-chained-type-assertions': 'off',
    'quality/no-conditional-empty-object-spread': 'off',
    'quality/no-known-value-widening': 'off',
    'quality/no-reflect-apply': 'off',
    'quality/no-reflect-get': 'off',
    'quality/no-unknown-returns': 'off',
    'quality/no-unsafe-dictionary-type': 'off',
    'typescript/await-thenable': 'off',
    'typescript/consistent-type-imports': 'off',
    'typescript/no-floating-promises': 'off',
    'typescript/no-misused-promises': 'off',
    'typescript/no-misused-spread': 'off',
    'typescript/no-non-null-assertion': 'off',
    'typescript/no-unnecessary-type-assertion': 'off',
    'typescript/no-unsafe-argument': 'off',
    'typescript/no-unsafe-assignment': 'off',
    'typescript/no-unsafe-call': 'off',
    'typescript/no-unsafe-member-access': 'off',
    'typescript/no-unsafe-return': 'off',
    'typescript/no-unsafe-type-assertion': 'off',
    'typescript/only-throw-error': 'off',
    'typescript/require-array-sort-compare': 'off',
    'typescript/return-await': 'off',
    'typescript/switch-exhaustiveness-check': 'off',
    'typescript/unbound-method': 'off',
    'typescript/use-unknown-in-catch-callback-variable': 'off',
    'unicorn/consistent-function-scoping': 'off',
    'unicorn/no-useless-spread': 'off',
    // Rejected: its autofix rewrites arr[arr.length - 1] to arr.at(-1), which
    // widens the type to T | undefined and breaks code relying on indexed
    // access being defined. Re-enable only with explicit narrowing at each site.
    'unicorn/prefer-at': 'off',
    // Rejected: its autofix rewrites anonymous function expressions into
    // arrows. Arrows are not constructible, so vitest class mocks written as
    // vi.fn(function () { ... }) break at new-time under this rule.
    'prefer-arrow-callback': 'off',
    'unicorn/prefer-array-index-of': 'off',
    'unicorn/prefer-native-coercion-functions': 'off',
    'unicorn/prefer-top-level-await': 'off',
  },
});
