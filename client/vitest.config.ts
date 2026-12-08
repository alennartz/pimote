import { defineConfig } from 'vitest/config';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import path from 'node:path';

export default defineConfig({
  plugins: [svelte()],
  test: {
    include: ['src/**/*.test.ts'],
  },
  resolve: {
    // Svelte's client runtime is required for mounted component-boundary tests.
    conditions: ['browser'],
    alias: {
      $lib: path.resolve(__dirname, 'src/lib'),
      '@pimote/shared': path.resolve(__dirname, '../shared/dist/index.js'),
      '$app/environment': path.resolve(__dirname, 'src/test/mocks/app-environment.ts'),
      '$app/paths': path.resolve(__dirname, 'src/test/mocks/app-paths.ts'),
    },
  },
});
