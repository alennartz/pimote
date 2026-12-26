<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Check from '@lucide/svelte/icons/check';
  import { SvelteSet } from 'svelte/reactivity';
  import * as Menu from '#lib/components/ui/dropdown-menu/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import type { SettingsModel } from '#lib/stores/global-settings.svelte.js';
  import { fuzzyFilter } from '#lib/fuzzy.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';

  let {
    label,
    value,
    placeholder,
    type,
    provider,
    models,
    change,
  }: {
    label: string;
    value: string;
    placeholder?: string;
    type: 'provider' | 'model' | 'modelRef';
    provider?: string;
    models: SettingsModel[];
    change: (value: string, provider?: string) => void;
  } = $props();

  let query = $state('');
  let search = $state<HTMLInputElement | null>(null);
  const piModels = $derived.by(() => {
    const seen = new SvelteSet<string>();
    const list: Array<SettingsModel> = [];
    for (const model of models) {
      if (model.harnessId && model.harnessId !== 'pi') continue;
      const key = `${model.provider}\0${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(model);
    }
    return list;
  });
  const options = $derived.by(() => {
    if (type === 'provider') return [...new Set(piModels.map((model) => model.provider))].map((name) => ({ name, id: name, provider: '' }));
    return type === 'model' && provider ? piModels.filter((model) => model.provider === provider) : piModels;
  });
  const filtered = $derived(fuzzyFilter(options, query, (model) => `${model.provider}/${model.id} ${model.name}`));
</script>

<div class="relative min-w-0 flex-1">
  <Input
    aria-label={label}
    {value}
    {placeholder}
    class="bg-background h-9 pr-9 max-md:h-11"
    autocomplete="off"
    spellcheck={false}
    oninput={(event) => change(event.currentTarget.value)}
  />
  {#if options.length}
    <Menu.Root onOpenChange={() => (query = '')}>
      <Menu.Trigger
        type="button"
        aria-label={`Choose ${label.toLowerCase()}`}
        class="text-muted-foreground hover:bg-surface-hover focus-visible:ring-ring absolute inset-y-px right-px flex w-9 cursor-pointer items-center justify-center rounded-r-lg outline-none focus-visible:ring-2 max-md:w-11"
      >
        <ChevronDown class="size-4" />
      </Menu.Trigger>
      <Menu.Content
        align="end"
        class="max-h-[min(22rem,55dvh,var(--bits-dropdown-menu-content-available-height))] w-[min(22rem,calc(100vw-2rem))] overscroll-contain"
        onOpenAutoFocus={(event) => {
          if (isMobileViewport()) return;
          event.preventDefault();
          requestAnimationFrame(() => search?.focus());
        }}
      >
        {#if type !== 'provider' || options.length > 8}
          <div class="bg-popover sticky top-0 z-10 p-1">
            <Input
              bind:ref={search}
              bind:value={query}
              aria-label="Filter choices"
              placeholder="Filter…"
              onkeydown={(event) => {
                if (!['ArrowDown', 'ArrowUp', 'Tab', 'Escape', 'Enter'].includes(event.key)) event.stopPropagation();
              }}
            />
          </div>
        {/if}
        {#each filtered as model (`${model.provider}/${model.id}`)}
          {@const id = type === 'modelRef' ? `${model.provider}/${model.id}` : model.id}
          <Menu.Item class="min-h-9 cursor-pointer gap-2 px-2.5 py-1.5" onclick={() => change(id, type === 'model' ? model.provider : undefined)}>
            <span class="min-w-0 flex-1 break-words">
              {model.name}
              {#if model.provider}<span class="text-muted-foreground block text-xs">{model.provider}/{model.id}</span>{/if}
            </span>
            {#if value === id}<Check class="text-primary size-4" />{/if}
          </Menu.Item>
        {:else}
          <p class="text-muted-foreground p-3 text-sm">No matches</p>
        {/each}
      </Menu.Content>
    </Menu.Root>
  {/if}
</div>
