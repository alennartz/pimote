<script lang="ts">
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import Check from '@lucide/svelte/icons/check';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Loader2 from '@lucide/svelte/icons/loader-2';
  import { untrack } from 'svelte';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuGroupHeading,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
  } from '#lib/components/ui/dropdown-menu/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { fuzzyFilter } from '#lib/fuzzy.js';
  import HarnessIcon from './HarnessIcon.svelte';
  import type { HarnessModelInfo, SessionHarnessDescriptor } from '@pimote/shared';

  export interface UnifiedModelSelection {
    harnessId: string;
    harnessLabel: string;
    provider: string;
    modelId: string;
    name: string;
  }

  interface FlatModelItem {
    key: string;
    harnessId: string;
    harnessLabel: string;
    harnessIcon?: string;
    provider: string;
    id: string;
    name: string;
    heading: string;
    isActiveHarness: boolean;
  }

  interface ModelGroup {
    key: string;
    heading: string;
    harnessId: string;
    harnessIcon?: string;
    isActiveHarness: boolean;
    items: Array<FlatModelItem>;
  }

  let {
    harnesses,
    liveModels,
    activeHarnessId,
    selectedHarnessId,
    selectedProvider,
    selectedModelId,
    selectedLabel,
    variant = 'inline',
    showSwitchCue = false,
    allowAutomatic = false,
    loading = false,
    disabled = false,
    title,
    error,
    ariaLabel,
    onOpen,
    onSelect,
  }: {
    harnesses: ReadonlyArray<SessionHarnessDescriptor>;
    liveModels?: ReadonlyArray<HarnessModelInfo>;
    activeHarnessId?: string;
    selectedHarnessId?: string;
    selectedProvider?: string;
    selectedModelId?: string;
    selectedLabel?: string;
    variant?: 'inline' | 'pane' | 'field';
    showSwitchCue?: boolean;
    allowAutomatic?: boolean;
    loading?: boolean;
    disabled?: boolean;
    title?: string;
    error?: string;
    ariaLabel?: string;
    onOpen?: () => void;
    onSelect: (selection: UnifiedModelSelection | null) => void;
  } = $props();

  let open = $state(false);
  let filterQuery = $state('');
  let searchInput: HTMLInputElement | null = $state(null);
  let contentElement: HTMLDivElement | null = $state(null);

  function formatGroupHeading(harness: SessionHarnessDescriptor, provider: string): string {
    const trimmed = provider.trim();
    if (!trimmed || trimmed.toLowerCase() === harness.label.toLowerCase() || trimmed.toLowerCase() === harness.id.toLowerCase()) {
      return harness.label;
    }
    return `${harness.label} · ${trimmed}`;
  }

  const orderedHarnesses = $derived.by(() => {
    if (!activeHarnessId) return harnesses;
    const active = harnesses.find((harness) => harness.id === activeHarnessId);
    if (!active) return harnesses;
    return [active, ...harnesses.filter((harness) => harness.id !== activeHarnessId)];
  });

  const allItems = $derived.by(() => {
    const items: Array<FlatModelItem> = [];
    for (const harness of orderedHarnesses) {
      const isActiveHarness = activeHarnessId !== undefined && harness.id === activeHarnessId;
      const models = isActiveHarness && liveModels !== undefined && (liveModels.length > 0 || !harness.models?.length) ? liveModels : (harness.models ?? []);
      const seen = new SvelteSet<string>();
      for (const model of models) {
        const dedupeKey = `${model.provider}\0${model.id}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        items.push({
          key: `${harness.id}\0${dedupeKey}`,
          harnessId: harness.id,
          harnessLabel: harness.label,
          harnessIcon: harness.icon,
          provider: model.provider,
          id: model.id,
          name: model.name,
          heading: formatGroupHeading(harness, model.provider),
          isActiveHarness,
        });
      }
    }
    return items;
  });

  const filteredItems = $derived(fuzzyFilter(allItems, filterQuery, (item) => `${item.harnessLabel} ${item.provider} ${item.name} ${item.id}`));

  const grouped = $derived.by(() => {
    const groups = new SvelteMap<string, ModelGroup>();
    for (const item of filteredItems) {
      const groupKey = `${item.harnessId}\0${item.heading}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          key: groupKey,
          heading: item.heading,
          harnessId: item.harnessId,
          harnessIcon: item.harnessIcon,
          isActiveHarness: item.isActiveHarness,
          items: [],
        };
        groups.set(groupKey, group);
      }
      group.items.push(item);
    }
    return [...groups.values()];
  });

  const showAutomatic = $derived(allowAutomatic && (!filterQuery.trim() || fuzzyFilter(['Automatic'], filterQuery, (label) => label).length > 0));
  const isAutomaticSelected = $derived(allowAutomatic && !selectedHarnessId && !selectedModelId);

  const triggerHarnessId = $derived(isAutomaticSelected ? undefined : (selectedHarnessId ?? activeHarnessId));
  const triggerHarness = $derived(triggerHarnessId ? harnesses.find((harness) => harness.id === triggerHarnessId) : undefined);

  const matchedItem = $derived.by(() => {
    if (!selectedModelId) return undefined;
    const exact = allItems.find(
      (item) => (!selectedHarnessId || item.harnessId === selectedHarnessId) && item.id === selectedModelId && (!selectedProvider || item.provider === selectedProvider),
    );
    if (exact) return exact;
    return allItems.find((item) => (!selectedHarnessId || item.harnessId === selectedHarnessId) && item.id === selectedModelId);
  });

  const triggerValue = $derived.by(() => {
    if (selectedLabel) return selectedLabel;
    if (isAutomaticSelected) return 'Automatic';
    const modelDisplay = matchedItem?.name ?? selectedModelId;
    if (variant === 'field') {
      const harnessDisplay = triggerHarness?.label ?? selectedHarnessId;
      if (harnessDisplay && modelDisplay) return `${harnessDisplay} · ${modelDisplay}`;
      if (modelDisplay) return modelDisplay;
      if (harnessDisplay) return harnessDisplay;
      return allowAutomatic ? 'Automatic' : 'Select model';
    }
    return modelDisplay ?? (allowAutomatic ? 'Automatic' : 'No model');
  });

  const computedTitle = $derived.by(() => {
    if (title) return title;
    if (isAutomaticSelected) return 'Automatic';
    const harnessDisplay = triggerHarness?.label ?? triggerHarnessId;
    const modelDisplay = matchedItem ? `${matchedItem.provider}/${matchedItem.name}` : selectedModelId;
    if (harnessDisplay && modelDisplay) return `${harnessDisplay} · ${modelDisplay}`;
    return modelDisplay ?? harnessDisplay ?? 'No model selected';
  });

  $effect(() => {
    if (!open) return;
    filterQuery = '';
    untrack(() => onOpen?.());
  });

  function handleOpenAutoFocus(event: Event) {
    event.preventDefault();
    requestAnimationFrame(() => {
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 768px)').matches) {
        searchInput?.focus();
      } else {
        contentElement?.focus();
      }
    });
  }

  function handleSearchKeydown(event: KeyboardEvent) {
    if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'Tab', 'Escape', 'Enter'].includes(event.key)) return;
    event.stopPropagation();
  }

  function isSelected(item: FlatModelItem): boolean {
    if (!selectedModelId) return false;
    if (selectedHarnessId && item.harnessId !== selectedHarnessId) return false;
    if (item.id !== selectedModelId) return false;
    if (selectedProvider && item.provider && item.provider !== selectedProvider) return false;
    return true;
  }

  function selectAutomatic() {
    if (disabled) return;
    onSelect(null);
    open = false;
  }

  function selectItem(item: FlatModelItem) {
    if (disabled) return;
    onSelect({
      harnessId: item.harnessId,
      harnessLabel: item.harnessLabel,
      provider: item.provider,
      modelId: item.id,
      name: item.name,
    });
    open = false;
  }
</script>

<DropdownMenu bind:open>
  <div class="relative min-w-0 {variant === 'field' ? 'w-full' : ''}">
    {#if variant === 'pane'}
      <DropdownMenuTrigger
        class="group focus-visible:ring-ring w-full min-w-0 cursor-pointer space-y-1 rounded-md text-left outline-none focus-visible:ring-2 disabled:opacity-50"
        {disabled}
        title={computedTitle}
        aria-label={ariaLabel}
      >
        <span class="text-muted-foreground block text-xs">Model</span>
        <span class="bg-secondary group-hover:bg-accent border-border flex min-h-11 items-center justify-between gap-1.5 rounded-lg border px-2 text-[13px] md:min-h-9">
          <span class="flex min-w-0 items-center gap-1.5">
            {#if triggerHarnessId}
              <HarnessIcon harnessId={triggerHarnessId} icon={triggerHarness?.icon} />
            {/if}
            <span class="truncate">{triggerValue}</span>
          </span>
          <ChevronDown class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
        </span>
      </DropdownMenuTrigger>
    {:else if variant === 'field'}
      <DropdownMenuTrigger
        type="button"
        class="border-input bg-background hover:bg-accent/50 focus-visible:ring-ring flex h-9 w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 text-left text-sm outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50 max-md:h-11"
        {disabled}
        title={computedTitle}
        aria-label={ariaLabel ?? 'Model'}
      >
        <span class="flex min-w-0 items-center gap-1.5">
          {#if triggerHarnessId}
            <HarnessIcon harnessId={triggerHarnessId} icon={triggerHarness?.icon} />
          {/if}
          <span class="truncate {isAutomaticSelected ? 'text-muted-foreground' : ''}">{triggerValue}</span>
        </span>
        <ChevronDown class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      </DropdownMenuTrigger>
    {:else}
      <DropdownMenuTrigger
        class="text-muted-foreground hover:text-foreground hover:bg-accent flex h-8 w-full max-w-56 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs disabled:opacity-50"
        {disabled}
        title={computedTitle}
        aria-label={ariaLabel}
      >
        {#if triggerHarnessId}
          <HarnessIcon harnessId={triggerHarnessId} icon={triggerHarness?.icon} />
        {/if}
        <span class="truncate">{triggerValue}</span>
        <ChevronDown class="size-3.5 shrink-0" aria-hidden="true" />
      </DropdownMenuTrigger>
    {/if}

    {#if error}
      <p
        role="alert"
        class="text-destructive text-xs wrap-anywhere {variant === 'inline'
          ? 'bg-popover border-border absolute bottom-full left-0 z-10 mb-1 w-max max-w-64 rounded-md border px-2 py-1 shadow-md'
          : 'mt-1'}"
      >
        {error}
      </p>
    {/if}
  </div>

  <DropdownMenuContent
    side={variant === 'inline' ? 'top' : 'bottom'}
    bind:ref={contentElement}
    align="start"
    onOpenAutoFocus={handleOpenAutoFocus}
    class="max-h-72 w-max max-w-[min(28rem,calc(100vw-1rem))] min-w-56 overflow-y-auto"
  >
    <DropdownMenuLabel>Models</DropdownMenuLabel>
    <div class="px-1 pb-1">
      <Input bind:ref={searchInput} bind:value={filterQuery} aria-label="Filter models" placeholder="Filter models…" class="h-8 text-sm" onkeydown={handleSearchKeydown} />
    </div>
    <DropdownMenuSeparator />

    {#if showAutomatic}
      <DropdownMenuItem {disabled} onSelect={selectAutomatic} class="flex items-center justify-between gap-2">
        <span class="min-w-0 break-words">Automatic</span>
        {#if isAutomaticSelected}
          <Check class="text-primary size-3.5 shrink-0" />
        {/if}
      </DropdownMenuItem>
    {/if}

    {#if loading && allItems.length === 0}
      <div class="flex items-center justify-center py-4">
        <Loader2 class="text-muted-foreground size-4 animate-spin" />
      </div>
    {:else if allItems.length === 0 && !showAutomatic}
      <div class="text-muted-foreground px-2 py-4 text-center text-xs">No models available</div>
    {:else if grouped.length === 0 && !showAutomatic}
      <div class="text-muted-foreground px-2 py-4 text-center text-xs">No matching models</div>
    {:else}
      {#each grouped as group, i (group.key)}
        {#if i > 0 || showAutomatic}
          <DropdownMenuSeparator />
        {/if}
        <DropdownMenuGroup>
          <DropdownMenuGroupHeading class="flex items-center justify-between gap-3 text-xs">
            <span class="inline-flex min-w-0 items-center gap-1.5">
              <HarnessIcon harnessId={group.harnessId} icon={group.harnessIcon} />
              <span class="truncate">{group.heading}</span>
            </span>
            {#if showSwitchCue && activeHarnessId && !group.isActiveHarness}
              <span class="text-muted-foreground shrink-0 text-[11px] font-normal">switches harness</span>
            {/if}
          </DropdownMenuGroupHeading>
          {#each group.items as item (item.key)}
            {@const selected = isSelected(item)}
            <DropdownMenuItem {disabled} onSelect={() => selectItem(item)} class="flex items-center justify-between gap-2">
              <span class="min-w-0 break-words">{item.name}</span>
              {#if selected}
                <Check class="text-primary size-3.5 shrink-0" />
              {:else if showSwitchCue && activeHarnessId && !item.isActiveHarness}
                <ArrowRight class="text-muted-foreground size-3.5 shrink-0" />
              {/if}
            </DropdownMenuItem>
          {/each}
        </DropdownMenuGroup>
      {/each}
    {/if}
  </DropdownMenuContent>
</DropdownMenu>
