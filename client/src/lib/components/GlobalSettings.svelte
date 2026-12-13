<script lang="ts">
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { globalSettingsStore } from '#lib/stores/global-settings.svelte.js';
  import { themeRuntime } from '#lib/stores/theme-store-runtime.svelte.js';

  let dialog = $state<typeof import('./GlobalSettingsDialog.svelte') | null>(null);

  $effect(() => {
    if (!globalSettingsStore.open || dialog) return;
    void import('./GlobalSettingsDialog.svelte')
      .then((mod) => (dialog = mod))
      .catch((error: unknown) => {
        console.error('Failed to load GlobalSettingsDialog:', error);
        globalSettingsStore.close();
      });
  });
</script>

{#if dialog}
  <dialog.default store={globalSettingsStore} viewport={isMobileViewport() ? 'mobile' : 'desktop'} themeStore={themeRuntime.store} />
{/if}
