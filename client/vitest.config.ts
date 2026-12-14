import { defineConfig } from 'vitest/config';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import path from 'node:path';

export default defineConfig({
  plugins: [svelte({ configFile: false, dynamicCompileOptions: ({ filename }) => (filename.includes('node_modules') ? undefined : { runes: true }) })],
  test: {
    include: ['src/**/*.test.ts'],
    setupFiles: ['src/test/setup-dom.ts'],
  },
  resolve: {
    // Svelte's client runtime is required for mounted component-boundary tests.
    conditions: ['browser'],
    alias: {
      '@pimote/shared': path.resolve(__dirname, '../shared/dist/index.js'),
      '$app/env': path.resolve(__dirname, 'src/test/mocks/app-environment.ts'),
      '$app/navigation': path.resolve(__dirname, 'src/test/mocks/app-navigation.ts'),
      '$app/state': path.resolve(__dirname, 'src/test/mocks/app-state.ts'),
      '$app/paths': path.resolve(__dirname, 'src/test/mocks/app-paths.ts'),
    },
  },
});
