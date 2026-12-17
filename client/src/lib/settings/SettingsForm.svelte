<script lang="ts">
  import { untrack } from 'svelte';
  import Braces from '@lucide/svelte/icons/braces';
  import Search from '@lucide/svelte/icons/search';
  import { Button } from '#lib/components/ui/button/index.js';
  import type { ThemeStore } from '#lib/stores/theme-store.svelte.js';
  import type { GlobalSettingsDraft, GlobalSettingsStore } from '#lib/stores/global-settings.svelte.js';
  import { type configurationDocuments, matchesField, matchesConfiguration, setSetting, type SettingValue } from './document.js';
  import SettingsGroup from './SettingsGroup.svelte';
  import SettingRow from './SettingRow.svelte';
  import SettingsSource from './SettingsSource.svelte';

  let {
    documents,
    store,
    themeStore,
    mobile,
    query = $bindable(),
  }: {
    documents: ReturnType<typeof configurationDocuments>;
    store: GlobalSettingsStore;
    themeStore: ThemeStore | null;
    mobile: boolean;
    query: string;
  } = $props();

  let json = $state(untrack(() => documents.some((doc) => doc.error)));
  let list = $state<HTMLDivElement>();
  const filter = $derived(mobile || matchesConfiguration(query) ? query : '');
  const provider = $derived(
    documents
      .flatMap((doc) => doc.sections)
      .flatMap((section) => section.settings)
      .find(({ field }) => field.key === 'defaultProvider')?.value,
  );
  const priority = ['Model & thinking', 'Workspaces', 'General'];
  function rank(title: string) {
    const index = priority.indexOf(title);
    return index < 0 ? priority.length : index;
  }
  const visible = $derived(
    documents
      .flatMap(({ file, sections }) =>
        sections.map((section) => ({
          ...section,
          file,
          settings: section.settings.filter(({ field }) => matchesField(filter, section.title, field)),
        })),
      )
      .filter((section) => section.settings.length)
      .sort((a, b) => rank(a.title) - rank(b.title)),
  );

  $effect(() => {
    void filter;
    void json;
    if (list) list.scrollTop = 0;
  });

  function edit(file: GlobalSettingsDraft, key: string, value: SettingValue, selectedProvider?: string) {
    const next = setSetting(file.draft, key, value);
    store.edit(file.path, selectedProvider ? setSetting(next, 'defaultProvider', selectedProvider) : next);
  }
</script>

{#if json}
  <div class="border-b px-(--settings-pad) py-1">
    <Button variant="ghost" class="max-md:min-h-11" onclick={() => (json = false)}>Return to form</Button>
  </div>
{:else if mobile}
  <label
    class="border-input bg-background text-muted-foreground focus-within:ring-ring mx-(--settings-pad) my-2 flex min-h-11 shrink-0 items-center gap-2 rounded-xl border px-3 focus-within:ring-2"
  >
    <Search class="size-4 shrink-0" />
    <input
      class="text-foreground min-w-0 flex-1 text-base outline-none"
      type="search"
      aria-label="Search configuration"
      placeholder="Search configuration"
      autocomplete="off"
      bind:value={query}
    />
  </label>
{/if}

<div class="settings-list" bind:this={list}>
  {#each documents as { file, error } (file.path)}
    {#if json}
      <div class="my-3 flex flex-col gap-2">
        <h3 class="text-sm font-semibold break-all">{file.path}</h3>
        {#if error}<p role="alert" class="text-destructive text-xs">{error}</p>{/if}
        <div class="bg-background flex h-[42dvh] min-h-52 flex-col overflow-hidden rounded-lg border">
          <SettingsSource {file} {store} {mobile} />
        </div>
      </div>
    {:else if error}
      <p class="text-destructive mt-4 text-sm" role="alert">{file.label}: {error}</p>
      <Button variant="outline" onclick={() => (json = true)}>Edit in JSON</Button>
    {/if}
  {/each}
  {#if !json}
    {#each visible as { title, icon, settings, file } (title)}
      <SettingsGroup {title} {icon}>
        {#each settings as setting (setting.field.key)}
          <SettingRow
            {setting}
            themes={themeStore?.catalog?.themes ?? []}
            models={store.models}
            provider={typeof provider === 'string' ? provider : undefined}
            edit={(key, value, provider) => edit(file, key, value, provider)}
            showJson={() => (json = true)}
          />
        {/each}
      </SettingsGroup>
    {:else}
      {#if filter}
        <div class="flex flex-col items-center gap-3 py-10 text-center">
          <p>No matching settings</p>
          <Button variant="outline" onclick={() => (query = '')}>Clear search</Button>
        </div>
      {/if}
    {/each}
    <button
      type="button"
      class="text-muted-foreground hover:text-foreground mx-auto flex min-h-11 cursor-pointer items-center justify-center gap-2 text-xs"
      onclick={() => (json = true)}
    >
      <Braces class="size-4" /> Edit advanced settings in JSON
    </button>
  {/if}
</div>
