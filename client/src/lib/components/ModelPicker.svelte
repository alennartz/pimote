<script lang="ts">
  import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuGroupHeading,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
    DropdownMenuLabel,
  } from '#lib/components/ui/dropdown-menu/index.js';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Check from '@lucide/svelte/icons/check';
  import { SvelteMap } from 'svelte/reactivity';
  import Loader2 from '@lucide/svelte/icons/loader-2';
  import { getAbortSignal, untrack } from 'svelte';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { fuzzyFilter } from '#lib/fuzzy.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { supportsPiControls } from '#lib/session-harness.js';
  import type { SessionState } from '@pimote/shared';

  type AvailableModel = NonNullable<SessionState['model']>;

  let { variant = 'inline' }: { variant?: 'inline' | 'pane' } = $props();

  let models: AvailableModel[] = $state([]);
  let loading = $state(false);
  let open = $state(false);
  let filterQuery = $state('');
  let changeError = $state<string>();
  let searchInput: HTMLInputElement | null = $state(null);
  let contentElement: HTMLDivElement | null = $state(null);

  let filteredModels = $derived(fuzzyFilter(models, filterQuery, (model) => `${model.provider}/${model.name} ${model.id}`));
  let conversation = $derived(sessionRegistry.viewedConversation);
  let activeModel = $derived(conversation?.model);
  const external = $derived(!supportsPiControls(conversation));
  const streamingLock = $derived(external && conversation?.isStreaming === true);
  const modelTitle = $derived(streamingLock ? 'Cannot change models while streaming' : activeModel ? `${activeModel.provider}/${activeModel.name}` : 'No model selected');

  // Group filtered models by provider.
  let grouped = $derived.by(() => {
    const map = new SvelteMap<string, AvailableModel[]>();
    for (const m of filteredModels) {
      const list = map.get(m.provider) ?? [];
      list.push(m);
      map.set(m.provider, list);
    }
    return map;
  });

  $effect(() => {
    if (!open) return;
    const sessionId = conversation?.sessionId;
    if (!sessionId) return;
    filterQuery = '';
    const signal = getAbortSignal();
    untrack(() => fetchModels(sessionId, signal));
  });

  function handleOpenAutoFocus(event: Event) {
    event.preventDefault();
    requestAnimationFrame(() => {
      if (typeof window !== 'undefined' && window.matchMedia('(min-width: 768px)').matches) {
        searchInput?.focus();
      } else {
        contentElement?.focus();
      }
    });
  }

  function handleSearchKeydown(event: KeyboardEvent) {
    // Keep editing keys in the search field. Navigation/selection keys bubble
    // to the dropdown menu so its built-in roving focus and Enter selection work.
    if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'Tab', 'Escape', 'Enter'].includes(event.key)) return;
    event.stopPropagation();
  }

  async function fetchModels(sessionId: string, signal: AbortSignal) {
    loading = true;
    try {
      for (const catalog of ['snapshot', 'refresh'] as const) {
        const res = await sessionRegistry.sendSurfaceCommand(sessionId, { type: 'get_available_models', catalog });
        if (signal.aborted) return;
        const list = res.success && (res.data as { models?: unknown } | undefined)?.models;
        if (Array.isArray(list)) models = list;
      }
    } catch {
      // Keep the last usable list if the refresh fails.
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  async function selectModel(model: AvailableModel) {
    const sessionId = conversation?.sessionId;
    if (!sessionId || streamingLock) return;
    const usePiControls = !external;
    try {
      const response = await sessionRegistry.sendSurfaceCommand(sessionId, {
        type: 'set_model',
        provider: model.provider,
        modelId: model.id,
      });
      if (usePiControls && response.success) await sessionRegistry.sendSurfaceCommand(sessionId, { type: 'get_session_meta' });
      if (!usePiControls && !response.success) changeError = response.error || 'Could not change model';
    } catch (error) {
      if (usePiControls) throw error;
      changeError = (error instanceof Error && error.message) || 'Could not change model';
    }
    open = false;
  }

  function isSelected(model: AvailableModel): boolean {
    return activeModel?.provider === model.provider && activeModel?.id === model.id;
  }
</script>

<DropdownMenu bind:open>
  {#if variant === 'pane'}
    <DropdownMenuTrigger
      class="group focus-visible:ring-ring min-w-0 cursor-pointer space-y-1 rounded-md text-left outline-none focus-visible:ring-2"
      title={activeModel ? `${activeModel.provider}/${activeModel.name}` : 'No model selected'}
    >
      <span class="text-muted-foreground block text-xs">Model</span>
      <span class="bg-secondary group-hover:bg-accent border-border flex min-h-11 items-center justify-between gap-1 rounded-lg border px-2 text-[13px] md:min-h-9">
        <span class="truncate">{activeModel?.name ?? 'No model'}</span>
        <ChevronDown class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      </span>
    </DropdownMenuTrigger>
  {:else}
    <DropdownMenuTrigger
      class="text-muted-foreground hover:text-foreground hover:bg-accent flex h-8 max-w-56 min-w-0 items-center gap-1 rounded-md px-2 text-xs"
      title={activeModel ? `${activeModel.provider}/${activeModel.name}` : 'No model selected'}
    >
      <span class="truncate">{activeModel?.name ?? 'No model'}</span>
      <ChevronDown class="size-3.5 shrink-0" aria-hidden="true" />
    </DropdownMenuTrigger>
  {/if}
  <DropdownMenuContent
    side={variant === 'pane' ? 'bottom' : 'top'}
    bind:ref={contentElement}
    align="start"
    onOpenAutoFocus={handleOpenAutoFocus}
    class="max-h-72 w-max max-w-[min(28rem,calc(100vw-1rem))] min-w-52 overflow-y-auto"
  >
    <DropdownMenuLabel>Models</DropdownMenuLabel>
    <div class="px-1 pb-1">
      <Input bind:ref={searchInput} bind:value={filterQuery} aria-label="Filter models" placeholder="Filter models…" class="h-8 text-sm" onkeydown={handleSearchKeydown} />
    </div>
    <DropdownMenuSeparator />
    {#if loading && models.length === 0}
      <div class="flex items-center justify-center py-4">
        <Loader2 class="text-muted-foreground size-4 animate-spin" />
      </div>
    {:else if models.length === 0}
      <div class="text-muted-foreground px-2 py-4 text-center text-xs">No models available</div>
    {:else if filteredModels.length === 0}
      <div class="text-muted-foreground px-2 py-4 text-center text-xs">No matching models</div>
    {:else}
      {#each [...grouped.entries()] as [provider, providerModels], i (provider)}
        {#if i > 0}
          <DropdownMenuSeparator />
        {/if}
        <DropdownMenuGroup>
          <DropdownMenuGroupHeading>{provider}</DropdownMenuGroupHeading>
          {#each providerModels as model (model.id)}
            <DropdownMenuItem disabled={streamingLock} onSelect={() => void selectModel(model)} class="flex items-center justify-between gap-2">
              <span class="min-w-0 break-words">{model.name}</span>
              {#if isSelected(model)}
                <Check class="text-primary size-3.5 shrink-0" />
              {/if}
            </DropdownMenuItem>
          {/each}
        </DropdownMenuGroup>
      {/each}
    {/if}
  </DropdownMenuContent>
</DropdownMenu>
