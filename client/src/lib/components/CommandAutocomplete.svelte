<script lang="ts">
  import type { LauncherSessionHit, CommandInfo, AutocompleteResponseItem, PimoteSessionSurfaceCommand } from '@pimote/shared';
  import { getAbortSignal } from 'svelte';
  import FileText from '@lucide/svelte/icons/file-text';
  import Folder from '@lucide/svelte/icons/folder';
  import Slash from '@lucide/svelte/icons/slash';
  import { createWsLauncherTransport } from '#lib/launcher/search-client.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { shortSessionId } from '#lib/session-summary.js';
  import { sessionReference } from '#lib/session-reference.js';
  import { fuzzyFilter } from '#lib/fuzzy.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';

  interface Props {
    items: CommandInfo[];
    query: string;
    visible: boolean;
    mode: 'command' | 'args' | 'fileRefs' | 'sessions';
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

  let matches = $state<LauncherSessionHit[]>([]);
  let searchingSessions = $state(false);
  $effect(() => {
    matches = [];
    const search = mode === 'sessions' && visible;
    searchingSessions = search;
    if (!search) return;
    const term = query;
    const signal = getAbortSignal();
    const timer = setTimeout(async () => {
      try {
        const result = await createWsLauncherTransport().search({ scope: 'sessions', query: term, limit: 10 });
        if (!signal.aborted) matches = result.sessions;
      } catch {
        // Open sessions remain searchable offline.
      } finally {
        if (!signal.aborted) searchingSessions = false;
      }
    }, 120);
    return () => clearTimeout(timer);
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
    if (mode === 'sessions') {
      if (!visible) return [];
      const path = sessionRegistry.sessions[sessionId]?.workspacePath;
      const recent = new Map(rotation.snapshot.rows.map((row) => [row.sessionId, row.since]));
      const active = sessionRegistry.activeSessions
        .filter((s) => s.sessionId !== sessionId)
        .map((s) => ({
          id: s.sessionId,
          name: s.sessionName?.trim() || 'Session ' + shortSessionId(s.sessionId),
          workspace: s.workspaceName,
          local: s.workspacePath === path,
          since: recent.get(s.sessionId) ?? 0,
        }));
      const closed = matches
        .filter((s) => !s.archived && !s.taskArchived && s.sessionId !== sessionId && !sessionRegistry.isActiveSession(s.sessionId))
        .map((s) => ({
          id: s.sessionId,
          name: s.name?.trim() || 'Session ' + shortSessionId(s.sessionId),
          workspace: s.workspaceName,
          local: s.workspacePath === path,
          since: s.modified,
        }));
      // Late search results must not move the open session under the cursor.
      const ranked = (sessions: typeof active) =>
        fuzzyFilter(
          sessions.sort((a, b) => Number(b.local) - Number(a.local) || b.since - a.since),
          query,
          (s) => s.name,
        );
      return [...ranked(active), ...ranked(closed)].slice(0, 10).map((s) => ({
        name: '#' + s.name,
        value: sessionReference(s.name, s.id),
        description: s.workspace + ' · ' + shortSessionId(s.id),
      }));
    }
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
    if (mode === 'sessions') {
      query;
      visible;
    } else {
      displayItems;
    }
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
    if (!item) return mode === 'sessions' && searchingSessions;
    onselect(item);
    return true;
  }

  export function dismiss(): boolean {
    const wasVisible = visible && (mode === 'sessions' || displayItems.length > 0);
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
{:else if visible && mode === 'sessions' && !displayItems.length}
  <div role="status" class="bg-popover text-muted-foreground border-border absolute right-0 bottom-full left-0 z-50 mb-1 rounded-lg border px-3 py-2 text-sm shadow-md">
    {searchingSessions ? 'Searching sessions…' : 'No matching sessions'}
  </div>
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
        <span class="font-medium {mode === 'command' ? 'min-w-0 wrap-anywhere' : 'max-w-2/3 truncate'}">{item.name}</span>
        {#if item.description}
          <span class="text-muted-foreground min-w-0 flex-1 truncate text-xs">{item.description}</span>
        {/if}
      </button>
    {/each}
  </div>
{/if}
