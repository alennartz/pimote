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
    // Test fixtures assert shaped inputs and partial SDK objects.
    {
      files: [
        '**/*.{test,spec,integration,e2e}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
        '**/__tests__/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
        'client/src/test/**/*.ts',
        'shared/test/**/*.ts',
      ],
      rules: {
        'quality/no-chained-type-assertions': 'off',
        'quality/no-unsafe-dictionary-type': 'off',
        'typescript/no-unsafe-assignment': 'off',
        'typescript/no-unsafe-call': 'off',
        'typescript/no-unsafe-member-access': 'off',
        'typescript/no-unsafe-return': 'off',
        'typescript/no-unsafe-type-assertion': 'off',
        'typescript/no-misused-promises': 'off',
        // Tests keep helpers near the cases that use them.
        'unicorn/consistent-function-scoping': 'off',
        // Vitest uses constructible function expressions in mock implementations.
        'prefer-arrow-callback': 'off',
      },
    },
    // These tests exercise namespaced APIs or Vitest's module-namespace typing.
    {
      files: [
        'client/src/lib/smd-renderer.test.ts',
        'client/src/lib/smd-underscore-fix.test.ts',
        'server/src/manager/extension.test.ts',
        'server/src/conversation-manager-real-bindings.test.ts',
        'server/src/voice/conversation-binding.test.ts',
        'server/src/ws-workspace-commands.test.ts',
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
    // Console remains the current logging surface. A logging framework is a
    // separate future change; do not alter runtime output in this migration.
    'no-console': 'off',
  },
});
