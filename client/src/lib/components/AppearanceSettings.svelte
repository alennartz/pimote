<script lang="ts">
  import ThemePreview from '#lib/settings/ThemePreview.svelte';
  import type { ThemeStore } from '../stores/theme-store.svelte.js';

  interface Props {
    store: ThemeStore;
    viewport?: 'desktop' | 'mobile';
    embedded?: boolean;
  }

  let { store, viewport = 'desktop', embedded = false }: Props = $props();
  let themes = $derived(store.catalog?.themes ?? []);
  let defaultThemeId = $derived(store.catalog?.defaultThemeId ?? null);
  let defaultTheme = $derived(themes.find((theme) => theme.id === defaultThemeId) ?? themes.find((theme) => theme.id === 'pimote/light') ?? themes[0] ?? null);
  let activeTheme = $derived(store.activeTheme);
  let activeId = $derived(activeTheme?.id ?? null);
  let selectedId = $derived(store.effectiveSelectionId);
  let saveError = $state<string | null>(null);

  function isSelected(themeId: string): boolean {
    return selectedId === themeId;
  }

  function isDefaultSelected(): boolean {
    return selectedId === null;
  }

  function select(themeId: string | null): void {
    saveError = null;
    store.preview(themeId);
  }

  async function save(): Promise<void> {
    saveError = null;
    try {
      await store.save();
    } catch (error) {
      saveError = error instanceof Error ? error.message : String(error);
    }
  }

  function cancel(): void {
    saveError = null;
    store.cancel();
  }
</script>

<div class="flex min-h-0 flex-1 flex-col overflow-hidden" aria-label="Appearance" role="tabpanel">
  <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-6" class:embedded>
    <div>
      <h2 class="font-semibold">Color theme</h2>
      <p class="text-muted-foreground mt-1 text-[0.8rem]">Preview a theme for the interface and code editor. Save it for this profile on every device.</p>
    </div>

    {#if store.isPreviewing}
      <p class="border-primary/30 bg-primary/5 text-foreground flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm" role="status">
        <strong>Previewing {activeTheme?.name ?? activeId ?? 'theme'}</strong>
        <span class="text-muted-foreground">
          Unsaved choice. Other devices still use {store.selectedThemeId === null
            ? 'the server default'
            : (themes.find((theme) => theme.id === store.selectedThemeId)?.name ?? store.selectedThemeId)}.
        </span>
      </p>
    {:else}
      <p class="sr-only" role="status">Showing the saved theme.</p>
    {/if}

    {#if saveError}
      <p class="text-destructive text-sm" role="alert">{saveError}</p>
    {/if}

    <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" role="listbox" aria-label="Themes">
      <button
        type="button"
        role="option"
        aria-label="Follow server default"
        aria-selected={isDefaultSelected()}
        class="theme-card border-border bg-card hover:bg-surface-hover flex min-w-0 flex-col rounded-xl border p-3 text-left transition-colors {isDefaultSelected()
          ? 'ring-ring ring-2'
          : ''}"
        onclick={() => select(null)}
      >
        {#if defaultTheme}<ThemePreview theme={defaultTheme} />{/if}
        <span class="mt-2 flex items-start justify-between gap-2 font-medium">
          <span>Follow server default</span>
          <span class="text-muted-foreground text-xs">{defaultTheme?.name ?? 'Pimote Light'}</span>
        </span>
        <span class="text-muted-foreground mt-1 text-xs">Uses the server choice on every device.</span>
      </button>

      {#each themes as theme (theme.id)}
        <button
          type="button"
          role="option"
          aria-label={theme.name}
          aria-selected={isSelected(theme.id)}
          class="theme-card border-border bg-card hover:bg-surface-hover flex min-w-0 flex-col rounded-xl border p-3 text-left transition-colors {isSelected(theme.id)
            ? 'ring-ring ring-2'
            : ''}"
          onclick={() => select(theme.id)}
        >
          <ThemePreview {theme} />
          <span class="mt-2 flex items-start justify-between gap-2 font-medium">
            <span class="min-w-0 truncate">{theme.name}</span>
            {#if theme.id === defaultThemeId}<span class="text-muted-foreground shrink-0 text-xs">Server default</span>{/if}
          </span>
          <span class="text-muted-foreground mt-1 text-xs capitalize">{theme.colorScheme} · {theme.source}</span>
        </button>
      {/each}
    </div>
  </div>

  {#if !embedded}
    <div class="border-border flex shrink-0 items-center justify-end gap-2 border-t p-3 sm:p-4">
      <button type="button" class="border-border rounded-md border px-3 py-2 text-sm" aria-label={viewport === 'mobile' ? 'Close' : 'Cancel'} onclick={cancel}>
        {viewport === 'mobile' ? 'Close' : 'Cancel'}
      </button>
      <button
        type="button"
        class="bg-primary text-primary-foreground rounded-md px-3 py-2 text-sm"
        aria-label="Save theme"
        disabled={store.saveDisabled}
        onclick={() => void save()}
      >
        Save theme
      </button>
    </div>
  {/if}
</div>

<style>
  .embedded {
    background: var(--settings-well);
    padding-inline: var(--settings-pad);
  }
</style>
