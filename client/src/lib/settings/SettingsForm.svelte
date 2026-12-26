<script lang="ts">
  import { untrack } from 'svelte';
  import { applyEdits, findNodeAtLocation, getNodeValue, modify, parseTree } from 'jsonc-parser';
  import Braces from '@lucide/svelte/icons/braces';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Search from '@lucide/svelte/icons/search';
  import type { DefaultModelConfig } from '@pimote/shared';
  import { Button } from '#lib/components/ui/button/index.js';
  import UnifiedModelPicker, { type UnifiedModelSelection } from '#lib/components/UnifiedModelPicker.svelte';
  import { isObject } from '#lib/wire-guards.js';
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
  const priority = ['Sessions', 'Model & thinking', 'Workspaces', 'General'];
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

  function readDefaultModel(file: GlobalSettingsDraft, key: string): { value: DefaultModelConfig | undefined; unsupported: boolean } {
    const source = !file.exists && !file.dirty ? '{}' : file.draft;
    const root = parseTree(source);
    if (!root || root.type !== 'object') {
      return { value: undefined, unsupported: false };
    }
    let node = root;
    for (const segment of key.split('.')) {
      if (node.type !== 'object') {
        return { value: undefined, unsupported: true };
      }
      const child = findNodeAtLocation(node, [segment]);
      if (!child) {
        return { value: undefined, unsupported: false };
      }
      node = child;
    }
    const raw = getNodeValue(node);
    if (
      isObject(raw) &&
      'harnessId' in raw &&
      typeof raw.harnessId === 'string' &&
      raw.harnessId.trim().length > 0 &&
      'modelId' in raw &&
      typeof raw.modelId === 'string' &&
      raw.modelId.trim().length > 0
    ) {
      const rawProvider = 'provider' in raw ? raw.provider : undefined;
      if (rawProvider !== undefined && typeof rawProvider !== 'string') {
        return { value: undefined, unsupported: true };
      }
      const value: DefaultModelConfig = {
        harnessId: raw.harnessId,
        modelId: raw.modelId,
        ...(typeof rawProvider === 'string' && rawProvider.length > 0 ? { provider: rawProvider } : {}),
      };
      return { value, unsupported: false };
    }
    return { value: undefined, unsupported: true };
  }

  function editDefaultModel(file: GlobalSettingsDraft, key: string, selection: UnifiedModelSelection | null) {
    const source = file.draft || '{}\n';
    const path = key.split('.');
    const nextValue: DefaultModelConfig | undefined = selection
      ? {
          harnessId: selection.harnessId,
          ...(selection.provider ? { provider: selection.provider } : {}),
          modelId: selection.modelId,
        }
      : undefined;
    if (nextValue === undefined) {
      const root = parseTree(source);
      if (!root || !findNodeAtLocation(root, path)) {
        return;
      }
    }
    const indent = /\n([ \t]+)"/.exec(source)?.[1] ?? '  ';
    const formattingOptions = { insertSpaces: !indent.includes('\t'), tabSize: indent.length, eol: source.includes('\r\n') ? '\r\n' : '\n' };
    const next = applyEdits(source, modify(source, path, nextValue, { formattingOptions }));
    store.edit(file.path, next);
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
          {#if setting.field.type === 'harnessModel'}
            {@const current = readDefaultModel(file, setting.field.key)}
            <div class="harness-row">
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="font-medium" title={setting.field.key}>{setting.field.label}</span>
                  {#if current.value !== undefined}
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      class="text-muted-foreground hover:text-foreground -my-1 max-md:size-8"
                      aria-label={`Reset ${setting.field.label} to default`}
                      title="Reset to default"
                      onclick={() => editDefaultModel(file, setting.field.key, null)}
                    >
                      <RotateCcw class="size-3.5" />
                    </Button>
                  {/if}
                </div>
                <p class="harness-hint">{setting.field.hint}</p>
              </div>
              <div class="harness-control min-w-0">
                {#if current.unsupported}
                  <Button variant="outline" onclick={() => (json = true)}><Braces />Edit in JSON</Button>
                {:else}
                  <UnifiedModelPicker
                    harnesses={store.harnesses}
                    selectedHarnessId={current.value?.harnessId}
                    selectedProvider={current.value?.provider}
                    selectedModelId={current.value?.modelId}
                    variant="field"
                    allowAutomatic={true}
                    showSwitchCue={false}
                    ariaLabel={setting.field.label}
                    onSelect={(selection) => editDefaultModel(file, setting.field.key, selection)}
                  />
                {/if}
              </div>
            </div>
          {:else}
            <SettingRow
              {setting}
              themes={themeStore?.catalog?.themes ?? []}
              models={store.models}
              provider={typeof provider === 'string' ? provider : undefined}
              edit={(key, value, provider) => edit(file, key, value, provider)}
              showJson={() => (json = true)}
            />
          {/if}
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

<style>
  .harness-row {
    display: grid;
    align-items: center;
    grid-template-columns: minmax(0, 1fr) clamp(13rem, 39%, 20rem);
    gap: 10px 24px;
    padding: 16px 0;
    font-size: 0.875rem;
  }
  .harness-hint {
    margin-top: 3px;
    color: var(--settings-quiet);
    font-size: 0.79rem;
    line-height: 1.45;
  }
  .harness-control {
    display: flex;
    align-items: center;
    justify-content: flex-end;
  }
  @container (width < 560px) {
    .harness-row {
      grid-template-columns: minmax(0, 1fr);
      gap: 9px;
    }
  }
</style>
