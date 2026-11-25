import svelte from 'eslint-plugin-svelte';
import ts from 'typescript-eslint';
import globals from 'globals';

export default ts.config(
  // Global ignores
  {
    ignores: ['**/dist/', '**/build/', '**/.svelte-kit/', '**/node_modules/'],
  },

  // Svelte recommended rules
  ...svelte.configs['flat/recommended'],

  // ── Svelte files ─────────────────────────────────────────────────────────────
  // TS/JS outside Svelte is owned by oxlint (see oxlint.config.ts).
  {
    files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
      parserOptions: {
        parser: ts.parser,
      },
    },
    plugins: {
      '@typescript-eslint': ts.plugin,
    },
    rules: {
      // Svelte 5 runes are module-level side effects — this rule doesn't understand them
      'svelte/no-unused-svelte-ignore': 'warn',

      // $state, $derived, etc. look like unused vars to the TS rule
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: String.raw`^(_|\$)`,
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-empty-object-type': 'error',

      // $effect blocks often read reactive deps as bare expressions to track them
      '@typescript-eslint/no-unused-expressions': 'off',
      'no-unused-expressions': 'off',
    },
  },
);
