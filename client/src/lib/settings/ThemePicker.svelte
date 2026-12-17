<script lang="ts">
  import type { ResolvedTheme } from '@pimote/shared';
  import Check from '@lucide/svelte/icons/check';
  import ThemePreview from './ThemePreview.svelte';

  let {
    themes,
    selected,
    label,
    defaultThemeId,
    change,
  }: {
    themes: ResolvedTheme[];
    selected: string | null;
    label: string;
    defaultThemeId?: string;
    change: (id: string | null) => void;
  } = $props();

  const serverDefault = $derived(themes.find((theme) => theme.id === defaultThemeId) ?? themes.find((theme) => theme.id === 'pimote/light') ?? themes[0]);
</script>

{#snippet card(theme: ResolvedTheme, id: string | null, name: string)}
  <button
    type="button"
    aria-pressed={selected === id}
    aria-label={name}
    class="border-border bg-card hover:bg-surface-hover aria-pressed:border-ring aria-pressed:ring-ring flex min-w-0 cursor-pointer flex-col rounded-xl border p-1.5 text-left disabled:cursor-default disabled:opacity-60 aria-pressed:ring-1"
    onclick={() => change(id)}
  >
    <ThemePreview {theme} />
    <span class="flex min-h-9 w-full items-center justify-between gap-1 px-1 pt-1 text-xs font-medium">
      <span class="min-w-0 break-words">
        {name}{#if id === null}<span class="text-muted-foreground block font-normal">{theme.name}</span>{/if}
      </span>
      {#if selected === id}<Check class="size-4 shrink-0" />{/if}
    </span>
  </button>
{/snippet}

<div class="theme-grid" role="group" aria-label={label}>
  {#if defaultThemeId && serverDefault}
    {@render card(serverDefault, null, 'Follow server default')}
  {/if}
  {#each themes as theme (theme.id)}
    {@render card(theme, theme.id, theme.name)}
  {/each}
  {#if selected && !themes.some((theme) => theme.id === selected)}
    <span class="text-muted-foreground col-span-full text-xs break-words">Unavailable theme: {selected}</span>
  {/if}
</div>

<style>
  .theme-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 8.5rem), 1fr));
    gap: 10px;
    width: 100%;
  }
</style>
