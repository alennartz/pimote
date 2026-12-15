<script lang="ts">
  import type { CommandInfo, AutocompleteResponseItem, PimoteSessionSurfaceCommand } from '@pimote/shared';
  import { getAbortSignal } from 'svelte';
  import FileText from '@lucide/svelte/icons/file-text';
  import Folder from '@lucide/svelte/icons/folder';
  import Slash from '@lucide/svelte/icons/slash';
  import { fuzzyFilter } from '#lib/fuzzy.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';

  interface Props {
    items: CommandInfo[];
    query: string;
    visible: boolean;
    mode: 'command' | 'args' | 'fileRefs';
    sessionId: string;
    commandName: string;
    onselect: (item: { name: string; value?: string; label?: string; description?: string }) => void;
    ondismiss?: () => void;
    pickerId?: string;
  }

  let { items, query, visible, mode, sessionId, commandName, onselect, ondismiss, pickerId }: Props = $props();

  let filteredCommands = $derived.by(() => {
    if (mode !== 'command') return [];
    if (pickerId) return fuzzyFilter(items, query, (item) => `${item.name} ${item.description ?? ''}`);
    return fuzzyFilter(items, query, (item) => item.name).slice(0, 10);
  });

  let serverItems: AutocompleteResponseItem[] = $state([]);
  let loading = $state(false);

  $effect(() => {
    if ((mode !== 'args' && mode !== 'fileRefs') || !visible) return;
    const currentMode = mode;
    const currentQuery = query;
    const currentCommandName = commandName;
    const currentSessionId = sessionId;

    const signal = getAbortSignal();
    if (pickerId) serverItems = [];
    loading = true;
    const timer = setTimeout(async () => {
      try {
        const command: PimoteSessionSurfaceCommand | null =
          currentMode === 'fileRefs'
            ? { type: 'complete_file_refs', prefix: currentQuery }
            : currentCommandName
              ? { type: 'complete_args', commandName: currentCommandName, prefix: currentQuery }
              : null;
        if (!command) {
          serverItems = [];
          return;
        }
        const res = await sessionRegistry.sendSurfaceCommand(currentSessionId, command);
        if (signal.aborted) return;
        if (res.success && res.data) {
          const result = (res.data as { items: AutocompleteResponseItem[] | null }).items;
          serverItems = result ?? [];
        } else {
          serverItems = [];
        }
      } catch {
        if (!signal.aborted) serverItems = [];
      } finally {
        if (!signal.aborted) loading = false;
      }
    }, 200);

    return () => clearTimeout(timer);
  });

  let displayItems = $derived.by(() => {
    if (mode === 'command') {
      return filteredCommands.map((c) => ({
        name: c.name,
        value: undefined,
        description: c.description,
      }));
    }
    return serverItems.map((a) => ({
      name: a.label,
      value: a.value,
      description: a.description,
    }));
  });

  let highlightIndex = $state(0);
  $effect(() => {
    displayItems;
    highlightIndex = 0;
  });

  let listEl: HTMLDivElement | undefined = $state();
  $effect(() => {
    if (!listEl) return;
    const idx = highlightIndex;
    const el = listEl.children[idx] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  });

  export function moveUp(): boolean {
    if (displayItems.length === 0) return false;
    highlightIndex = highlightIndex <= 0 ? displayItems.length - 1 : highlightIndex - 1;
    return true;
  }

  export function moveDown(): boolean {
    if (displayItems.length === 0) return false;
    highlightIndex = highlightIndex >= displayItems.length - 1 ? 0 : highlightIndex + 1;
    return true;
  }

  export function accept(): boolean {
    const item = displayItems[highlightIndex];
    if (!item) return false;
    onselect(item);
    return true;
  }

  export function dismiss(): boolean {
    const wasVisible = visible && displayItems.length > 0;
    ondismiss?.();
    return wasVisible;
  }

  export function activeOptionId() {
    return displayItems.length ? `${pickerId}-${highlightIndex}` : undefined;
  }
</script>

{#if pickerId}
  <div
    bind:this={listEl}
    id={pickerId}
    role="listbox"
    aria-label={mode === 'command' ? 'Commands' : 'Workspace files'}
    class="max-h-[min(312px,38vh)] min-h-0 overflow-y-auto overscroll-contain"
  >
    {#each displayItems as item, i (item.name + '-' + i)}
      {@const path = item.value?.replace(/^@"?|"$/g, '') ?? ''}
      {@const directory = path.endsWith('/')}
      {@const split = path.lastIndexOf('/', path.length - (directory ? 2 : 1)) + 1}
      {@const Icon = mode === 'command' ? Slash : directory ? Folder : FileText}
      <button
        type="button"
        role="option"
        tabindex="-1"
        id="{pickerId}-{i}"
        aria-selected={i === highlightIndex}
        class="aria-selected:bg-muted flex w-full cursor-pointer items-center gap-[11px] rounded-lg p-2.5 text-left"
        onpointermove={() => (highlightIndex = i)}
        onpointerdown={(event) => event.preventDefault()}
        onclick={() => onselect(item)}
      >
        <Icon class="text-primary size-[17px] shrink-0" />
        <span class="min-w-0">
          <span class="block truncate">{mode === 'command' ? `/${item.name}` : path.slice(split)}</span>
          <small class="text-foreground/70 block truncate text-xs">{mode === 'command' ? item.description : path.slice(0, split) || 'Workspace root'}</small>
        </span>
      </button>
    {/each}
  </div>
  {#if !displayItems.length}
    <p role="status" class="text-foreground/80 px-2.5 py-4">{loading && mode === 'fileRefs' ? 'Searching…' : 'No matches'}</p>
  {/if}
{:else if visible && displayItems.length > 0}
  <div
    class="bg-popover text-popover-foreground border-border absolute right-0 bottom-full left-0 z-50 mb-1 max-h-64 overflow-y-auto rounded-lg border shadow-md md:max-h-[min(16rem,var(--completion-space,16rem))]"
    bind:this={listEl}
  >
    {#each displayItems as item, i (item.name + '-' + i)}
      <button
        class="flex w-full items-baseline gap-2 px-3 py-2 text-left text-sm transition-colors {i === highlightIndex ? 'bg-accent' : 'hover:bg-accent/50'}"
        onpointerdown={(e) => e.preventDefault()}
        onclick={() => {
          highlightIndex = i;
          accept();
        }}
      >
        <span class="shrink-0 font-medium">{item.name}</span>
        {#if item.description}
          <span class="text-muted-foreground truncate text-xs">{item.description}</span>
        {/if}
      </button>
    {/each}
  </div>
{/if}
