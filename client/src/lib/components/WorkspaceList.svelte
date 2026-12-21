<script lang="ts">
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { getAbortSignal, onMount, tick, untrack } from 'svelte';
  import { createVirtualizer, type SvelteVirtualizer } from '@tanstack/svelte-virtual';
  import { SvelteSet, SvelteMap } from 'svelte/reactivity';
  import type { WorkspaceInfo, SessionInfo } from '@pimote/shared';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openNewSession, sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { isSessionOpenCancelledResponse } from '#lib/session-open-response.js';
  import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';
  import { normalizeProps, useMachine } from '@zag-js/svelte';
  import * as tree from '@zag-js/tree-view';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import type { HomeTaskState } from '#lib/workspaces/HomeTasks.svelte';
  import { workspaceTree, foldersOf, type HomeNode } from '#lib/home/workspace-tree.js';
  import { launchWorkspace } from '#lib/launcher/rotation-launcher.js';
  import Star from '@lucide/svelte/icons/star';
  import type { HomeTarget } from '#lib/home/navigation.svelte.js';
  import ActionMenu, { type ActionItem } from '#lib/home/ActionMenu.svelte';
  import SessionItem from './SessionItem.svelte';
  import HubMembersDialog from './HubMembersDialog.svelte';
  import PrimaryWorkspaceHeader from './PrimaryWorkspaceHeader.svelte';
  import { workspaceIconKind } from './WorkspaceNatureIcon.svelte';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import Folder from '@lucide/svelte/icons/folder';
  import Layers from '@lucide/svelte/icons/layers';
  import ChevronsDownUp from '@lucide/svelte/icons/chevrons-down-up';
  import ChevronsUpDown from '@lucide/svelte/icons/chevrons-up-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Archive from '@lucide/svelte/icons/archive';
  import ArchiveRestore from '@lucide/svelte/icons/archive-restore';
  import Eye from '@lucide/svelte/icons/eye';
  import EyeOff from '@lucide/svelte/icons/eye-off';
  import FilePen from '@lucide/svelte/icons/file-pen';
  import Loader2 from '@lucide/svelte/icons/loader-2';
  import Network from '@lucide/svelte/icons/network';
  import Tag from '@lucide/svelte/icons/tag';
  import Undo2 from '@lucide/svelte/icons/undo-2';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';

  interface Props {
    search?: string;
    tasks?: HomeTaskState;
    expandedIds?: string[];
    scrollElement?: HTMLDivElement | null;
    target?: HomeTarget;
    onHandled?: () => void;
    onSearchState?: (state: { loading: boolean; count: number }) => void;
  }

  let { search = '', tasks, expandedIds = $bindable([]), scrollElement = null, target, onHandled, onSearchState }: Props = $props();

  const link =
    'text-primary hover:bg-accent inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[13px] font-medium whitespace-nowrap disabled:opacity-50 max-md:min-h-11';
  const query = $derived(search.trim());
  const searching = $derived(query.length > 0);
  const displayWorkspaces = $derived(workspaceStore.visibleWorkspaces);
  const tab = $derived(tasks?.tab ?? 'all');
  function expansion(): { choices: SvelteMap<string, boolean>; all?: boolean } {
    return { choices: new SvelteMap<string, boolean>() };
  }
  const browse = $state(expansion());
  const filtered = $state(expansion());
  const view = $derived(searching || tab !== 'all' ? filtered : browse);
  const model = $derived(workspaceTree(displayWorkspaces, tasks, searching, view.choices, view.all));
  const treeId = $props.id();
  const service = useMachine(tree.machine as tree.Machine<HomeNode>, () => ({
    id: treeId,
    ids: { node: (value) => treeId + '-' + encodeURIComponent(value) },
    ...model,
    onExpandedChange: ({ expandedValue }) => {
      const next = new Set(expandedValue);
      const before = new Set(model.expandedValue);
      for (const value of before) if (!next.has(value)) view.choices.set(value, false);
      for (const value of next) if (!before.has(value)) view.choices.set(value, true);
    },
    scrollToIndexFn: ({ index, getElement }) => {
      if (!getElement()) $virtualizer.scrollToIndex(index, { align: 'auto' });
    },
  }));
  const api = $derived(tree.connect(service, normalizeProps));
  const rows = $derived(api.getVisibleNodes());
  const treeProps = $derived(api.getTreeProps());
  const tabs = $derived([
    { key: 'all', label: 'All' },
    { key: 'active', label: 'Tasks', count: tasks?.counts.active },
    { key: 'ready', label: 'Cleanup', count: tasks?.counts.ready },
    ...(tab === 'archived' ? [{ key: 'archived' as const, label: 'Archived', count: tasks?.counts.archived }] : []),
  ] as const);
  let rowMenuPath = $state<string | null>(null);
  let openError = $state('');
  let directory = $state<HTMLElement>();
  let rowsEl = $state<HTMLDivElement>();
  let searchPending = $state(false);

  function displayName(workspace: WorkspaceInfo) {
    return workspace.persona?.name ?? workspace.name;
  }

  function toggle(value: string) {
    if (api.expandedValue.includes(value)) api.collapse([value]);
    else api.expand([value]);
  }
  $effect(() => {
    void tab;
    void query;
    filtered.choices.clear();
    filtered.all = undefined;
  });

  $effect(() => {
    const term = query;
    if (term === untrack(() => workspaceStore.query)) return;
    const signal = getAbortSignal();
    searchPending = true;
    untrack(
      () =>
        void workspaceStore.search(term).finally(() => {
          if (!signal.aborted) searchPending = false;
        }),
    );
  });

  $effect(() => {
    const loading = searchPending || workspaceStore.loading;
    const count = tab === 'all' ? displayWorkspaces.length : 0;
    untrack(() => onSearchState?.({ loading, count }));
  });

  let scrollMargin = $state(0);
  const virtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: 0,
    getScrollElement: () => null,
    estimateSize: () => 44,
    // Padding must replace the exact height of rows leaving document flow.
    measureElement: (node, entry) => (entry?.borderBoxSize?.[0]?.blockSize ?? node.getBoundingClientRect().height) || 44,
    overscan: 5,
  });
  const virtualItems = $derived(
    $virtualizer.getVirtualItems().flatMap((item) => {
      const row = rows[item.index];
      return row ? [{ ...item, row }] : [];
    }),
  );

  // Filtering, collapsing or scrolling can unmount the focused item. Keep a tab stop in the rendered window.
  const tabStop = $derived(virtualItems.find(({ row }) => api.getNodeState(row).focused)?.row ?? virtualItems[0]?.row);

  function controlFor(item: tree.VisibleNode<HomeNode>): HTMLButtonAttributes {
    const branch = api.collection.isBranchNode(item.node);
    const props = branch ? api.getBranchControlProps(item) : api.getItemProps(item);
    return {
      ...props,
      onclick: undefined,
      tabindex: item === tabStop ? 0 : -1,
      role: 'treeitem',
      'aria-level': item.indexPath.length,
      'aria-posinset': item.indexPath.at(-1)! + 1,
      'aria-setsize': api.collection.at(item.indexPath.slice(0, -1))?.children.length,
    };
  }

  const paddingTop = $derived(Math.max(0, (virtualItems[0]?.start ?? scrollMargin) - scrollMargin));
  const paddingBottom = $derived(Math.max(0, $virtualizer.getTotalSize() - ((virtualItems.at(-1)?.end ?? scrollMargin) - scrollMargin)));

  $effect(() => {
    const element = scrollElement;
    const entries = rows;
    const margin = scrollMargin;
    untrack(() => {
      $virtualizer.setOptions({
        count: entries.length,
        getScrollElement: () => element,
        getItemKey: (index) => entries[index].node.value,
        scrollMargin: margin,
      });
    });
  });

  /** Observe the content above the list as well as viewport layout changes. */
  function observeListOffset(list: HTMLDivElement, scroller: HTMLDivElement) {
    const updateOffset = () => {
      scrollMargin = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop + scroller.scrollTop;
    };
    const observer = new ResizeObserver(updateOffset);
    observer.observe(list);
    observer.observe(scroller);
    if (scroller.firstElementChild) observer.observe(scroller.firstElementChild);
    updateOffset();
    return () => observer.disconnect();
  }

  $effect(() => {
    const list = rowsEl;
    const scroller = scrollElement;
    if (list && scroller) return observeListOffset(list, scroller);
  });

  function measureRow(node: HTMLDivElement, instance: SvelteVirtualizer<HTMLDivElement, HTMLDivElement>) {
    instance.measureElement(node);
    return { destroy: () => instance.measureElement(null) };
  }

  $effect(() => {
    const lastItem = virtualItems.at(-1);
    if (connection.status !== 'connected' || !workspaceStore.more) return;
    // Folder and conversation rows don't advance the server's window of primaries.
    const tail = lastItem?.index ?? -1;
    const primaries = rows.slice(0, tail + 1).filter(({ node }) => node.kind === 'primary' && !node.contextOnly).length;
    if (tail >= rows.length - 10 || workspaceStore.shouldFetchNextWindow(primaries - 1)) {
      untrack(() => void workspaceStore.fetchNextWindow());
    }
  });

  $effect(() => {
    if (rowMenuPath && !virtualItems.some(({ row }) => row.node.value === rowMenuPath)) rowMenuPath = null;
  });

  const requestedSessionLists = new SvelteSet<string>();
  const renderedPaths = $derived(virtualItems.flatMap(({ row: { node } }) => (node.kind === 'primary' && !node.contextOnly && !node.workspace.missing ? [node.value] : [])));

  $effect(() => {
    const ids = rows.flatMap(({ node }) => (node.kind === 'task' && model.expandedValue.includes(node.value) ? [node.task.id] : []));
    const old = untrack(() => expandedIds);
    if (old.length !== ids.length || old.some((id, i) => id !== ids[i])) expandedIds = ids;
  });

  const resolvingOwners = new SvelteSet<string>();
  $effect(() => {
    if (!searching || !tasks?.rows.length || connection.status !== 'connected') return;
    const listed = new Set(workspaceStore.workspaces.map((w) => w.path));
    const missing = new Set(tasks.rows.map((t) => t.primary).filter((path) => !listed.has(path)));
    untrack(() => {
      for (const path of missing) {
        if (resolvingOwners.has(path)) continue;
        resolvingOwners.add(path);
        void workspaceStore.ensureListed(path).finally(() => resolvingOwners.delete(path));
      }
    });
  });

  $effect(() => {
    if (connection.status !== 'connected') {
      requestedSessionLists.clear();
      return;
    }
    const paths = renderedPaths;
    untrack(() => {
      for (const path of paths) {
        if (requestedSessionLists.has(path)) continue;
        requestedSessionLists.add(path);
        void workspaceStore.loadSessions(path);
      }
    });
  });

  onMount(() =>
    connection.onEvent((event) => {
      if (event.type !== 'workspaces_changed') return;
      for (const path of event.removedPaths) requestedSessionLists.delete(path);
      for (const { path } of event.changed) {
        if (requestedSessionLists.has(path) && renderedPaths.includes(path)) void workspaceStore.refreshSessions(path);
        else requestedSessionLists.delete(path);
      }
    }),
  );

  async function refreshDirectory() {
    openError = '';
    await workspaceStore.loadWorkspaces();
    await Promise.all(renderedPaths.map((path) => workspaceStore.refreshSessions(path)));
  }

  let pendingReveal = $state<{ value: string; action?: 'manage' }>();
  async function reveal(destination: Extract<HomeTarget, { kind: 'primary' | 'task' }>, signal: AbortSignal) {
    const path = destination.kind === 'task' ? destination.primary : destination.path;
    const value = destination.kind === 'task' ? 'task:' + destination.id : path;
    if (destination.kind === 'primary' && tab !== 'all') tasks?.selectTab('all');
    const row = await workspaceStore.ensureListed(path);
    if (signal.aborted) return;
    if (!row) {
      openError = 'Workspace no longer available: ' + path;
      directory?.scrollIntoView({ block: 'start' });
      onHandled?.();
      return;
    }
    if (row.archived && !workspaceStore.showArchived) workspaceStore.setShowArchived(true);
    if (row.missing && workspaceStore.hideMissing) workspaceStore.setHideMissing(false);
    for (const { key } of foldersOf(row)) view.choices.set(key, true);
    if (!row.missing) view.choices.set(path, true);
    if (destination.kind === 'task') view.choices.set(value, true);
    await tick();
    if (signal.aborted) return;
    const index = rows.findIndex((item) => item.node.value === value);
    if (index !== -1) {
      pendingReveal = { value, action: destination.kind === 'primary' ? destination.action : undefined };
      $virtualizer.scrollToIndex(index, { align: 'start' });
    } else {
      onHandled?.();
    }
  }

  $effect(() => {
    if (!pendingReveal || !rowsEl) return;
    const { value, action } = pendingReveal;
    const item = virtualItems.find(({ row }) => row.node.value === value);
    if (!item) return;
    const button = rowsEl.querySelector<HTMLButtonElement>('[data-index="' + item.index + '"] [role=treeitem]');
    if (!button) return;
    pendingReveal = undefined;
    if (action === 'manage') rowMenuPath = value;
    else button.focus({ preventScroll: true });
    onHandled?.();
  });

  $effect(() => {
    const destination = target;
    pendingReveal = undefined;
    const section = directory;
    if (searching || !section || !scrollElement) return;
    if (destination?.kind === 'directory') {
      const signal = getAbortSignal();
      void tick().then(() => {
        if (signal.aborted) return;
        section.scrollIntoView({ block: 'start' });
        onHandled?.();
      });
    } else if ((destination?.kind === 'primary' || (destination?.kind === 'task' && tasks?.revealId === destination.id)) && connection.status === 'connected') {
      const signal = getAbortSignal();
      untrack(() => void reveal(destination, signal));
    }
  });

  const activeSessionIds = $derived(new SvelteSet(sessionRegistry.activeSessions.map((s) => s.sessionId)));
  function isOpenSession(session: SessionInfo): boolean {
    return activeSessionIds.has(session.id) || (session.openUsers ? session.openUsers.length > 0 : session.liveStatus != null);
  }

  let actionsMenuOpen = $state(false);
  let showArchiveAllDialog = $state(false);

  // Hub members dialog state. The row is re-derived from the store on every
  // delta, so membership changes reach the open dialog.
  let membersHubPath = $state<string | null>(null);
  const membersHub = $derived(membersHubPath === null ? null : (workspaceStore.workspaces.find((workspace) => workspace.path === membersHubPath) ?? null));
  // A delta can drop the row while the dialog is open (a deletion elsewhere,
  // a reconnect clearing the cache). Clear the path so a returning row cannot
  // reopen the dialog unprompted.
  $effect(() => {
    if (membersHubPath !== null && membersHub === null) membersHubPath = null;
  });

  // Add-tag dialog state
  let tagTarget = $state<WorkspaceInfo | null>(null);
  let tagName = $state('');

  // Disband confirmation state. The target is re-derived from the store like
  // the members dialog, so the guard text follows the current row.
  let disbandHubPath = $state<string | null>(null);
  const disbandHub = $derived(disbandHubPath === null ? null : (workspaceStore.workspaces.find((workspace) => workspace.path === disbandHubPath) ?? null));
  $effect(() => {
    if (disbandHubPath !== null && disbandHub === null) disbandHubPath = null;
  });
  let disbandError = $state('');
  let disbanding = $state(false);

  function openDisband(workspace: WorkspaceInfo) {
    disbandHubPath = workspace.path;
    disbandError = '';
    disbanding = false;
  }

  async function confirmDisband() {
    const target = disbandHub;
    if (!target || disbanding) return;
    disbanding = true;
    disbandError = '';
    try {
      await workspaceStore.disbandHub(target.path);
      disbandHubPath = null;
    } catch (e) {
      // The server's guard state stays visible; the dialog stays open.
      disbandError = e instanceof Error ? e.message : 'Failed to disband hub';
    } finally {
      disbanding = false;
    }
  }

  function openTagDialog(workspace: WorkspaceInfo) {
    tagTarget = workspace;
    tagName = '';
  }

  async function addTag() {
    const tag = tagName.trim();
    if (!tag || !tagTarget) return;
    const workspace = tagTarget;
    tagTarget = null;
    await updateWorkspace(workspace, { addTags: [tag] });
  }

  function manage(workspace: WorkspaceInfo): ActionItem[] {
    const items: ActionItem[] = [
      { label: workspace.favorite ? 'Unfavorite' : 'Favorite', icon: Star, run: () => void updateWorkspace(workspace, { favorite: !workspace.favorite }) },
      { label: 'Add tag…', icon: Tag, run: () => openTagDialog(workspace) },
      {
        label: 'Edit AGENTS.md…',
        icon: FilePen,
        disabled: connection.status !== 'connected' || workspace.missing,
        run: () => void fileEditorStore.openWorkspaceInstructions(workspace.path, displayName(workspace)),
      },
    ];
    if (workspace.taskCount !== undefined && !workspace.archived)
      items.unshift({ label: 'New task…', icon: Layers, run: () => launchWorkspace({ view: 'create', primary: workspace.path }) });
    if (workspace.hub || workspace.members || workspace.shortcutCount > 0) {
      items.push({ label: 'Manage members…', icon: Network, run: () => (membersHubPath = workspace.path) });
    }
    if (workspace.hub?.representation === 'worktree') {
      items.push({ label: 'Disband worktree ' + workspaceIconKind(workspace) + '…', icon: Trash2, destructive: true, separator: true, run: () => openDisband(workspace) });
    }
    items.push({
      label: workspace.archived ? 'Restore workspace' : 'Archive workspace',
      icon: workspace.archived ? Undo2 : Archive,
      separator: true,
      run: () => void updateWorkspace(workspace, { archived: !workspace.archived }),
    });
    return items;
  }

  async function startSession(workspace: WorkspaceInfo) {
    openError = '';
    try {
      const response = await openNewSession(workspace.path);
      if (!response.success && !isSessionOpenCancelledResponse(response)) openError = response.error ?? 'Failed to open workspace';
    } catch (e) {
      openError = e instanceof Error ? e.message : 'Failed to open workspace';
    }
  }

  const inactive = $derived.by(() => {
    if (!actionsMenuOpen && !showArchiveAllDialog) return [];
    return workspaceStore.workspaces.flatMap(({ path }) => {
      const sessions = workspaceStore.sessions.get(path) ?? [];
      const ids = sessions.filter((s) => !s.archived && !s.liveStatus && !isOpenSession(s)).map((s) => s.id);
      return ids.length ? [{ workspacePath: path, sessionIds: ids }] : [];
    });
  });
  const archivableCount = $derived(inactive.reduce((count, row) => count + row.sessionIds.length, 0));

  async function archiveAll() {
    const batch = inactive;
    showArchiveAllDialog = false;
    openError = '';
    try {
      await Promise.all(
        batch.map(async (row) => {
          const response = await connection.send({ type: 'archive_session', ...row, archived: true });
          if (!response.success) throw new Error(response.error ?? 'Failed to archive sessions');
        }),
      );
    } catch (e) {
      openError = e instanceof Error ? e.message : 'Failed to archive sessions';
    }
  }

  /** Apply a curation patch; the store updates via the workspaces_changed
   *  broadcast. A server rejection must surface — the row menu has closed,
   *  so a silent failure leaves the user with no feedback. */
  async function updateWorkspace(workspace: WorkspaceInfo, patch: { favorite?: boolean; archived?: boolean; addTags?: string[]; removeTags?: string[] }) {
    openError = '';
    try {
      const response = await connection.send({ type: 'update_workspace', workspacePath: workspace.path, ...patch });
      if (!response.success) openError = response.error ?? 'Failed to update workspace';
    } catch (e) {
      openError = e instanceof Error ? e.message : 'Failed to update workspace';
    }
  }
</script>

<section bind:this={directory} class="min-w-0">
  <span {...api.getLabelProps()} class="sr-only">Workspaces</span>
  <div class="@container mb-1 flex flex-wrap items-center gap-1 border-b pb-1">
    {#each tabs as option (option.key)}
      <button
        class="hover:bg-accent text-muted-foreground aria-pressed:bg-muted aria-pressed:text-foreground inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[13px] font-medium max-md:min-h-11"
        aria-pressed={tab === option.key}
        onclick={() => tasks?.selectTab(option.key)}
      >
        {option.label}
        {#if 'count' in option && option.count != null}<span class="text-xs font-normal tabular-nums">{option.count}</span>{/if}
      </button>
    {/each}
    <div class="ml-auto flex items-center gap-1">
      {#if rows.length}
        {@const label = model.expandedValue.length ? 'Collapse all' : 'Expand all'}
        <button
          class="{link} text-muted-foreground justify-center max-md:min-w-9 @max-[340px]:w-8"
          aria-label={label}
          title={label}
          onclick={() => {
            const expand = !model.expandedValue.length;
            view.choices.clear();
            view.all = expand;
          }}
        >
          <span class="@max-[340px]:hidden">{label}</span>
          {#if model.expandedValue.length}<ChevronsDownUp class="size-4 @min-[340px]:hidden" />{:else}<ChevronsUpDown class="size-4 @min-[340px]:hidden" />{/if}
        </button>
      {/if}
      <ActionMenu
        label="More workspace actions"
        class="size-8 max-md:size-11"
        vertical
        bind:visible={actionsMenuOpen}
        items={[
          { icon: Archive, label: 'Archived tasks', run: () => tasks?.selectTab('archived') },
          {
            icon: workspaceStore.showArchived ? Undo2 : ArchiveRestore,
            label: workspaceStore.showArchived ? 'Hide archived' : 'Show archived',
            run: () => workspaceStore.setShowArchived(!workspaceStore.showArchived),
          },
          {
            icon: workspaceStore.hideMissing ? Eye : EyeOff,
            label: workspaceStore.hideMissing ? 'Show missing workspaces' : 'Hide missing workspaces',
            run: () => workspaceStore.setHideMissing(!workspaceStore.hideMissing),
          },
          {
            icon: RefreshCw,
            label: 'Refresh workspaces',
            disabled: connection.status !== 'connected' || workspaceStore.loading,
            run: () => void refreshDirectory(),
          },
          {
            icon: Archive,
            label: 'Archive all inactive…',
            disabled: connection.status !== 'connected' || archivableCount === 0,
            run: () => (showArchiveAllDialog = true),
          },
        ]}
      />
    </div>
  </div>
  {#if openError}
    <p class="text-destructive px-1 py-2 text-sm wrap-anywhere" role="alert">{openError}</p>
  {/if}
  {#if workspaceStore.loading}
    <div class="text-muted-foreground flex items-center justify-center py-8">
      <Loader2 class="size-5 animate-spin" />
      <span class="ml-2 text-sm">Loading workspaces…</span>
    </div>
  {:else if !searching && !rows.length && tab !== 'all'}
    <p class="text-muted-foreground py-5 text-sm">
      {tasks?.loading || workspaceStore.more ? 'Loading tasks…' : tab === 'ready' ? 'No tasks ready for cleanup.' : tab === 'archived' ? 'No archived tasks.' : 'No active tasks.'}
    </p>
  {:else if !searching && !rows.length}
    <div class="text-muted-foreground border-t px-3 py-8 text-center text-sm">
      {#if connection.status !== 'connected'}
        Connecting to server…
      {:else if workspaceStore.more}
        Loading workspaces…
      {:else if workspaceStore.hideMissing && workspaceStore.workspaces.some((row) => row.missing && (workspaceStore.showArchived || !row.archived))}
        <button class={link} onclick={() => workspaceStore.setHideMissing(false)}>Show missing workspaces</button>
      {:else if workspaceStore.workspaces.length && !workspaceStore.showArchived}
        No workspaces yet. Archived workspaces are hidden.
      {:else}
        No workspaces configured
      {/if}
    </div>
  {:else if rows.length}
    <div
      {...treeProps}
      onkeydown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') treeProps.onkeydown?.(event);
      }}
      class="w-full"
      style:padding-top={`${paddingTop}px`}
      style:padding-bottom={`${paddingBottom}px`}
      bind:this={rowsEl}
    >
      {#each virtualItems as { row, index } (row.node.value)}
        {@const node = row.node}
        {@const expanded = api.expandedValue.includes(node.value)}
        {@const control = controlFor(row)}
        {@const depth = row.indexPath.length - 1}
        <div data-index={index} use:measureRow={$virtualizer} class="tree-row" style:--depth={depth}>
          {#if node.kind === 'folder'}
            <button
              {...control}
              class="hover:bg-accent flex min-h-9 w-full cursor-pointer items-center gap-1.5 rounded-lg px-1 text-left text-[13px] max-md:min-h-11"
              aria-expanded={expanded}
              title={node.label}
              onclick={() => toggle(node.value)}
            >
              <ChevronRight class="text-muted-foreground size-4 shrink-0 {expanded ? 'rotate-90' : ''}" />
              <Folder class="text-muted-foreground size-4 shrink-0" />
              <span class="min-w-0 flex-1 truncate font-medium">{node.label}</span>
              {#if !expanded && node.count}<span class="bg-status-active/10 text-status-active shrink-0 rounded px-1.5 py-0.5 text-[11px]">
                  {node.count} task{node.count === 1 ? '' : 's'}
                </span>{/if}
            </button>
          {:else if node.kind === 'primary'}
            {@const workspace = node.workspace}
            {@const path = workspace.path}
            <PrimaryWorkspaceHeader
              {workspace}
              {expanded}
              {searching}
              {control}
              contextOnly={node.contextOnly}
              count={node.tasks.length}
              toggle={() => (workspace.missing ? void startSession(workspace) : toggle(path))}
              startSession={() => void startSession(workspace)}
              removeTag={(tag) => void updateWorkspace(workspace, { removeTags: [tag] })}
              items={manage(workspace)}
              bind:menuVisible={
                () => rowMenuPath === path,
                (visible) => {
                  if (visible) rowMenuPath = path;
                  else if (rowMenuPath === path) rowMenuPath = null;
                }
              }
            />
            {#if tab === 'ready' && node.tasks.length > 1}
              <button
                class="{link} ml-6"
                aria-label="Clean up all ready tasks in {node.label}"
                onclick={() =>
                  tasks?.cleanupTasks(
                    path,
                    node.tasks.map((t) => t.id),
                  )}
              >
                <Trash2 class="size-4" />Clean up all ({node.tasks.length})
              </button>
            {/if}
          {:else if node.kind === 'task' && tasks}
            {@render tasks.taskRow(node.task, expanded, () => toggle(node.value), control)}
          {:else if node.kind === 'task-session' && tasks}
            {@render tasks.taskSession(node.task, node.session, control)}
          {:else if node.kind === 'session'}
            <SessionItem session={node.session} workspacePath={node.path} compact {control} />
          {/if}
          {#if expanded && !node.children.length && ((node.kind === 'primary' && !node.contextOnly && !tasks?.loading) || (node.kind === 'task' && node.loaded))}
            <p class="text-muted-foreground pb-2 pl-12 text-[13px]">{searching ? 'No matching sessions' : 'No sessions yet'}</p>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
  {#if workspaceStore.more}
    <button class={link} onclick={() => void workspaceStore.fetchNextWindow()}>Load more workspaces</button>
  {/if}
</section>

<Dialog.Root
  open={tagTarget !== null}
  onOpenChange={(open) => {
    if (!open) tagTarget = null;
  }}
>
  <Dialog.Content class="sm:max-w-sm">
    <Dialog.Header>
      <Dialog.Title>Add tag</Dialog.Title>
      <Dialog.Description>Tag the workspace <code class="bg-muted rounded px-1 py-0.5 text-xs">{tagTarget ? displayName(tagTarget) : ''}</code></Dialog.Description>
    </Dialog.Header>
    <div class="flex flex-col gap-1.5">
      <Input
        bind:value={tagName}
        placeholder="Tag name"
        autofocus={!isMobileViewport()}
        onkeydown={(e) => {
          if (e.key === 'Enter') void addTag();
        }}
      />
    </div>
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (tagTarget = null)}>Cancel</Button>
      <Button onclick={() => void addTag()} disabled={!tagName.trim()}>Add tag</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={showArchiveAllDialog}>
  <Dialog.Content showCloseButton={false}>
    <Dialog.Header>
      <Dialog.Title>Archive all inactive sessions</Dialog.Title>
      <Dialog.Description>
        This will archive {archivableCount} inactive session{archivableCount !== 1 ? 's' : ''} across loaded primary workspaces. Active sessions will not be affected.
      </Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (showArchiveAllDialog = false)}>Cancel</Button>
      <Button onclick={archiveAll}>Archive {archivableCount} session{archivableCount !== 1 ? 's' : ''}</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root
  open={membersHub !== null}
  onOpenChange={(open) => {
    if (!open) membersHubPath = null;
  }}
>
  <Dialog.Content class="sm:max-w-lg">
    <Dialog.Header>
      <Dialog.Title>Manage members of {membersHub ? displayName(membersHub) : ''}</Dialog.Title>
    </Dialog.Header>
    {#if membersHub}
      <HubMembersDialog hub={membersHub} />
    {/if}
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root
  open={disbandHub !== null}
  onOpenChange={(open) => {
    if (!open) disbandHubPath = null;
  }}
>
  <Dialog.Content class="sm:max-w-lg">
    <Dialog.Header>
      <Dialog.Title>Disband {disbandHub ? displayName(disbandHub) : ''}?</Dialog.Title>
      <Dialog.Description>
        This removes the nested worktrees and the {disbandHub ? workspaceIconKind(disbandHub) : 'hub'} directory. It does not merge or delete branches.
      </Dialog.Description>
    </Dialog.Header>
    <div class="border-warning/30 bg-warning/10 text-foreground rounded-md border-l-4 px-3 py-2 text-sm">
      Every worktree must have no staged, unstaged, or untracked changes. A detached <code class="bg-muted rounded px-1 py-0.5 text-xs">HEAD</code> must be reachable from a local or
      remote-tracking branch.
    </div>
    {#if disbandError}
      <p class="text-destructive text-sm" role="alert">{disbandError}</p>
    {/if}
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (disbandHubPath = null)} disabled={disbanding}>Cancel</Button>
      <Button variant="destructive" onclick={() => void confirmDisband()} disabled={disbanding}>{disbanding ? 'Disbanding…' : 'Disband'}</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<style>
  .tree-row {
    --step: min(16px, 18% / max(1, var(--depth)));
    padding-inline-start: calc(var(--depth) * var(--step));
    position: relative;
  }
  .tree-row::before {
    content: '';
    position: absolute;
    inset: 0 auto 0 0;
    width: calc(var(--depth) * var(--step));
    background: linear-gradient(to right, transparent calc(50% - 0.5px), var(--border) calc(50% - 0.5px) calc(50% + 0.5px), transparent calc(50% + 0.5px)) left top /
      calc(100% / max(1, var(--depth))) 100%;
    pointer-events: none;
  }
</style>
