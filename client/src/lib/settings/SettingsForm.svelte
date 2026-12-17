<script lang="ts">
  import Search from '@lucide/svelte/icons/search';
  import SearchX from '@lucide/svelte/icons/search-x';
  import Braces from '@lucide/svelte/icons/braces';
  import { Button } from '#lib/components/ui/button/index.js';
  import type { ThemeStore } from '#lib/stores/theme-store.svelte.js';
  import type { SettingsModel } from '#lib/stores/global-settings.svelte.js';
  import type { readSettings, SettingValue } from './document.js';
  import Choice from './Choice.svelte';
  import SettingsGroup from './SettingsGroup.svelte';
  import SettingRow from './SettingRow.svelte';

  let {
    sections,
    label,
    themeStore,
    models,
    edit,
    showJson,
  }: {
    sections: ReturnType<typeof readSettings>['sections'];
    label: string;
    themeStore: ThemeStore | null;
    models: SettingsModel[];
    edit: (key: string, value: SettingValue, provider?: string) => void;
    showJson: () => void;
  } = $props();

  const themes = $derived(
    themeStore?.catalog?.themes.map((theme) => ({
      value: theme.id,
      label: theme.name,
      swatch: `linear-gradient(135deg, ${theme.ui.background} 54%, ${theme.ui.primary} 54%)`,
    })) ?? [
      { value: 'pimote/dark', label: 'Pimote Dark' },
      { value: 'pimote/light', label: 'Pimote Light' },
    ],
  );
  const provider = $derived(sections.flatMap((section) => section.settings).find(({ field }) => field.key === 'defaultProvider')?.value);
  const filters = $derived([{ value: 'all', label: 'All sections' }, ...sections.map(({ title }) => ({ value: title, label: title }))]);
  let category = $state('all');
  let query = $state('');
  let results = $state<HTMLDivElement>();
  const words = $derived(query.toLowerCase().trim().split(/\s+/));
  const visible = $derived(
    sections
      .filter(({ title }) => category === 'all' || category === title)
      .map((section) => ({
        ...section,
        settings: section.settings.filter(({ field }) => {
          const text = `${section.title} ${field.key} ${field.label} ${field.hint}`.toLowerCase();
          return words.every((word) => text.includes(word));
        }),
      }))
      .filter((section) => section.settings.length),
  );
</script>

<div class="filters">
  <label class="border-input bg-background focus-within:ring-ring flex min-w-0 flex-1 items-center gap-2 rounded-lg border px-3 focus-within:ring-2">
    <Search class="text-muted-foreground size-4 shrink-0" />
    <input
      type="search"
      aria-label={`Search ${label} settings`}
      placeholder="Search settings"
      autocomplete="off"
      spellcheck={false}
      bind:value={query}
      oninput={() => {
        if (results) results.scrollTop = 0;
      }}
      class="h-full min-w-0 flex-1 bg-transparent text-sm outline-none max-md:text-base"
    />
  </label>
  <div class="w-[min(40%,12rem)]">
    <Choice
      label="Filter by section"
      value={category}
      options={filters}
      change={(value) => {
        category = String(value);
        if (results) results.scrollTop = 0;
      }}
    />
  </div>
</div>
<div class="settings-list" bind:this={results}>
  {#each visible as section (section.title)}
    <SettingsGroup title={section.title} icon={section.icon}>
      {#each section.settings as setting (setting.field.key)}
        <SettingRow {setting} {themes} {models} provider={typeof provider === 'string' ? provider : undefined} {edit} {showJson} />
      {/each}
    </SettingsGroup>
  {:else}
    <div class="flex flex-col items-center gap-3 py-10 text-center">
      <SearchX class="text-muted-foreground size-6" />
      <p class="font-medium">No matching settings</p>
      <Button
        variant="outline"
        onclick={() => {
          category = 'all';
          query = '';
        }}
      >
        Clear filters
      </Button>
    </div>
  {/each}
  <button type="button" class="text-muted-foreground hover:text-foreground mx-auto flex min-h-11 cursor-pointer items-center justify-center gap-2 text-xs" onclick={showJson}>
    <Braces class="size-4" /> Edit advanced settings in JSON
  </button>
</div>

<style>
  .filters {
    display: flex;
    flex: none;
    gap: 10px;
    padding: 0 var(--settings-pad) 17px;
    border-bottom: 1px solid var(--border);
  }
  @media (width < 768px) {
    .filters {
      padding-bottom: 12px;
      gap: 8px;
    }
  }
</style>
