<script lang="ts">
  import { getAbortSignal, onMount, tick, untrack } from 'svelte';
  import { createVirtualizer, type SvelteVirtualizer } from '@tanstack/svelte-virtual';
  import { SvelteSet } from 'svelte/reactivity';
  import type { WorkspaceInfo, SessionInfo } from '@pimote/shared';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openNewSession, sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { isSessionOpenCancelledResponse } from '#lib/session-open-response.js';
  import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';
  import { launchWorkspace } from '#lib/launcher/rotation-launcher.js';
  import { showHome, type HomeTarget } from '#lib/home/navigation.svelte.js';
  import ActionMenu, { type ActionItem } from '#lib/home/ActionMenu.svelte';
  import SessionItem from './SessionItem.svelte';
  import HubMembersDialog from './HubMembersDialog.svelte';
  import PrimaryWorkspaceHeader from './PrimaryWorkspaceHeader.svelte';
  import { workspaceIconKind } from './WorkspaceNatureIcon.svelte';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import Folder from '@lucide/svelte/icons/folder';
  import List from '@lucide/svelte/icons/list';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Archive from '@lucide/svelte/icons/archive';
  import ArchiveRestore from '@lucide/svelte/icons/archive-restore';
  import FilePen from '@lucide/svelte/icons/file-pen';
  import Loader2 from '@lucide/svelte/icons/loader-2';
  import Network from '@lucide/svelte/icons/network';
  import Plus from '@lucide/svelte/icons/plus';
  import Tag from '@lucide/svelte/icons/tag';
  import Undo2 from '@lucide/svelte/icons/undo-2';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';

  interface Props {
    search?: string;
    scrollElement?: HTMLDivElement | null;
    onSessionSelect?: () => void;
    target?: HomeTarget;
    onHandled?: () => void;
    onSearchState?: (state: { loading: boolean; count: number }) => void;
  }

  let { search = '', scrollElement = null, onSessionSelect, target, onHandled, onSearchState }: Props = $props();

  const MAX_SESSIONS_SHOWN = 6;
  const link =
    'text-primary hover:bg-accent inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[13px] font-medium whitespace-nowrap disabled:opacity-50 max-md:min-h-11';
  const query = $derived(search.trim());
  const searching = $derived(query.length > 0);
  const displayWorkspaces = $derived(workspaceStore.visibleWorkspaces);
  const expanded = new SvelteSet<string>();
  const searchExpanded = new SvelteSet<string>();
  const expandedPaths = $derived(searching ? searchExpanded : expanded);
  const expandedSessionLists = new SvelteSet<string>();
  const openOnly = new SvelteSet<string>();
  const closedFolders = new SvelteSet<string>();
  let grouped = $state(false);
  let rowMenuPath = $state<string | null>(null);
  let openError = $state('');
  let directory = $state<HTMLElement>();
  let rowsEl = $state<HTMLDivElement>();
  let searchPending = $state(false);

  function toggle(set: Set<string>, key: string) {
    if (set.has(key)) set.delete(key);
    else set.add(key);
  }

  function displayName(workspace: WorkspaceInfo): string {
    return workspace.persona?.name ?? workspace.name;
  }

  function folderOf(path: string) {
    return path.slice(0, path.lastIndexOf('/')) || '/';
  }

  type DirectoryRow = { key: string; workspace: WorkspaceInfo } | { key: string; folder: string; count: number };
  const rows = $derived.by((): DirectoryRow[] => {
    const entries = displayWorkspaces.map((workspace) => ({ key: workspace.path, workspace }));
    if (!grouped || searching) return entries;
    const folders = Map.groupBy(entries, ({ key }) => folderOf(key));
    const result: DirectoryRow[] = [];
    for (const folder of [...folders.keys()].sort((a, b) => a.localeCompare(b))) {
      const items = folders.get(folder)!;
      result.push({ key: 'folder:' + folder, folder, count: items.length });
      if (!closedFolders.has(folder)) result.push(...items);
    }
    return result;
  });

  $effect(() => {
    const term = query;
    searchExpanded.clear();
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
    const count = displayWorkspaces.length;
    untrack(() => onSearchState?.({ loading, count }));
  });

  let scrollMargin = $state(0);
  const virtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: 0,
    getScrollElement: () => null,
    estimateSize: () => 62,
    overscan: 5,
  });
  const virtualItems = $derived($virtualizer.getVirtualItems().filter((item) => rows[item.index] !== undefined));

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
        getItemKey: (index) => entries[index].key,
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
    if (connection.status !== 'connected' || !lastItem) return;
    // Grouping reorders the pinned prefix and inserts headers, so only the
    // grouped tail (including collapsed folders) denotes the next window.
    const needsWindow = grouped && !searching ? workspaceStore.more && lastItem.index >= rows.length - 10 : workspaceStore.shouldFetchNextWindow(lastItem.index);
    if (needsWindow) untrack(() => void workspaceStore.fetchNextWindow());
  });

  $effect(() => {
    if (rowMenuPath && !virtualItems.some((item) => rows[item.index].key === rowMenuPath)) rowMenuPath = null;
  });

  const requestedSessionLists = new SvelteSet<string>();
  const renderedPaths = $derived(
    virtualItems.flatMap(({ index }) => {
      const row = rows[index];
      return 'workspace' in row && !row.workspace.missing ? [row.workspace.path] : [];
    }),
  );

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

  let pendingReveal = $state<Extract<HomeTarget, { kind: 'primary' }>>();
  async function reveal(destination: Extract<HomeTarget, { kind: 'primary' }>, signal: AbortSignal) {
    const { path } = destination;
    const row = await workspaceStore.ensureListed(path);
    if (signal.aborted) return;
    if (!row) {
      openError = 'Workspace no longer available: ' + path;
      directory?.scrollIntoView({ block: 'start' });
      onHandled?.();
      return;
    }
    if (row.archived && !workspaceStore.showArchived) workspaceStore.setShowArchived(true);
    closedFolders.delete(folderOf(path));
    if (!row.missing) expanded.add(path);
    await tick();
    if (signal.aborted) return;
    const index = rows.findIndex((item) => item.key === path);
    if (index !== -1) {
      pendingReveal = destination;
      $virtualizer.scrollToIndex(index, { align: 'start' });
    } else {
      onHandled?.();
    }
  }

  $effect(() => {
    if (!pendingReveal || !rowsEl) return;
    const { path, action } = pendingReveal;
    const item = virtualItems.find(({ index }) => rows[index].key === path);
    if (!item) return;
    const button = rowsEl.querySelector<HTMLButtonElement>('[data-index="' + item.index + '"] [data-home-result]');
    if (!button) return;
    pendingReveal = undefined;
    if (action === 'manage') rowMenuPath = path;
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
    } else if (destination?.kind === 'primary' && connection.status === 'connected') {
      const signal = getAbortSignal();
      untrack(() => void reveal(destination, signal));
    }
  });

  const activeSessionIds = $derived(new SvelteSet(sessionRegistry.activeSessions.map((s) => s.sessionId)));
  function isOpenSession(session: SessionInfo): boolean {
    return activeSessionIds.has(session.id) || (session.openUsers ? session.openUsers.length > 0 : session.liveStatus != null);
  }

  function listSessions(path: string, showDetails: boolean) {
    if (!showDetails) return searching ? workspaceStore.matchingSessions(path) : [];
    const sessions = workspaceStore.visibleSessions(path);
    return !searching && openOnly.has(path) ? sessions.filter(isOpenSession) : sessions;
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
      { label: 'Add tag…', icon: Tag, run: () => openTagDialog(workspace) },
      {
        label: 'Edit AGENTS.md…',
        icon: FilePen,
        disabled: connection.status !== 'connected' || workspace.missing,
        run: () => void fileEditorStore.openWorkspaceInstructions(workspace.path, displayName(workspace)),
      },
    ];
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
      if (!workspace.missing) onSessionSelect?.();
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

{#snippet primary(workspace: WorkspaceInfo)}
  {@const path = workspace.path}
  {@const name = displayName(workspace)}
  {@const details = !workspace.missing && expandedPaths.has(path)}
  {@const capable = workspace.taskCount !== undefined}
  {@const sessions = listSessions(path, details)}
  {@const showAll = expandedSessionLists.has(path)}
  {@const hiddenCount = sessions.length - MAX_SESSIONS_SHOWN}
  <div class="border-border/70 border-b {details ? 'bg-sidebar/70 rounded-[10px]' : ''}">
    <PrimaryWorkspaceHeader
      {workspace}
      expanded={details}
      {searching}
      toggle={() => (workspace.missing ? void startSession(workspace) : toggle(expandedPaths, path))}
      favorite={() => void updateWorkspace(workspace, { favorite: !workspace.favorite })}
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
    {#if details || sessions.length}
      <div class="pr-3 pb-3 pl-8 max-md:pr-2.5 max-md:pl-3">
        {#if details}
          <div class="flex items-center justify-between gap-2 pb-1">
            <span class="text-muted-foreground min-w-0 text-xs wrap-anywhere">{path}</span>
            {#if capable && !workspace.archived}
              <button
                class={link}
                title="New task in {name}"
                aria-label="New task in {name}"
                disabled={connection.status !== 'connected'}
                onclick={() => launchWorkspace({ view: 'create', primary: path })}
              >
                <Plus class="size-3.5" /> New task
              </button>
            {/if}
          </div>
          <div class="flex min-h-9 flex-wrap items-center gap-x-1.5 border-b max-md:min-h-11">
            <div class="mr-auto py-1">
              <h3 class="text-[13px] font-semibold">
                {capable ? 'Primary sessions' : 'Sessions'}
                <span class="text-muted-foreground ml-1 text-xs font-normal">{sessions.filter((session) => !session.archived).length}</span>
              </h3>
              {#if capable}<span class="text-muted-foreground block text-xs">Original files</span>{/if}
            </div>
            {#if !searching && (openOnly.has(path) || (sessions.some(isOpenSession) && sessions.some((s) => !isOpenSession(s))))}
              <button
                class="text-muted-foreground hover:bg-accent min-h-8 cursor-pointer rounded-md px-1.5 text-xs max-md:min-h-11"
                aria-pressed={openOnly.has(path)}
                onclick={() => toggle(openOnly, path)}
              >
                {openOnly.has(path) ? 'Show all' : 'Open only'}
              </button>
            {/if}
            {#if !workspace.archived}
              <button
                class={link}
                title={`New session in ${name}${capable ? ' · original files' : ''}`}
                aria-label="New session in {name}"
                disabled={connection.status !== 'connected'}
                onclick={() => void startSession(workspace)}
              >
                <Plus class="size-3.5" /> New session
              </button>
            {/if}
          </div>
          {@const archivedCount = sessions.filter((session) => session.archived).length}
          {#if archivedCount}<p class="text-muted-foreground py-1 text-xs">Also showing {archivedCount} archived</p>{/if}
        {/if}
        <div class="mt-1 grid gap-1">
          {#each showAll ? sessions : sessions.slice(0, MAX_SESSIONS_SHOWN) as session (session.id)}
            <SessionItem {session} workspacePath={path} {onSessionSelect} />
          {:else}
            <p class="text-muted-foreground py-1 text-[13px]">{!searching && openOnly.has(path) ? 'No open sessions' : 'No sessions yet'}</p>
          {/each}
          {#if hiddenCount > 0}
            <button class="text-muted-foreground hover:bg-accent cursor-pointer rounded-md px-3 py-1.5 text-xs max-md:min-h-11" onclick={() => toggle(expandedSessionLists, path)}>
              {showAll ? 'Show fewer sessions' : `Show ${hiddenCount} more session${hiddenCount !== 1 ? 's' : ''}`}
            </button>
          {/if}
        </div>
      </div>
    {/if}
  </div>
{/snippet}

{#if !searching || displayWorkspaces.length > 0}
  <section bind:this={directory}>
    <div class="mb-1.5 flex items-center max-md:mb-0.5">
      <h2 class="text-lg font-semibold tracking-tight max-md:text-[19px]">Primary workspaces</h2>
      {#if workspaceStore.total > 0}
        <span class="text-muted-foreground ml-2 text-xs">{workspaceStore.total}</span>
      {/if}
      {#if !searching}
        <button
          class="text-muted-foreground hover:bg-accent hover:text-foreground ml-auto grid size-9 shrink-0 cursor-pointer place-items-center rounded-md max-md:size-11"
          title={grouped ? 'Recent first' : 'Group by folder'}
          aria-label={grouped ? 'Recent first' : 'Group by folder'}
          aria-pressed={grouped}
          onclick={() => (grouped = !grouped)}
        >
          {#if grouped}<List class="size-4" />{:else}<Folder class="size-4" />{/if}
        </button>
        <ActionMenu
          label="More workspace actions"
          vertical
          bind:visible={actionsMenuOpen}
          items={[
            {
              icon: workspaceStore.showArchived ? Undo2 : ArchiveRestore,
              label: workspaceStore.showArchived ? 'Hide archived' : 'Show archived',
              run: () => workspaceStore.setShowArchived(!workspaceStore.showArchived),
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
      {/if}
    </div>
    {#if openError}
      <p class="text-destructive px-1 py-2 text-sm" role="alert">{openError}</p>
    {/if}
    {#if workspaceStore.loading}
      <div class="text-muted-foreground flex items-center justify-center py-8">
        <Loader2 class="size-5 animate-spin" />
        <span class="ml-2 text-sm">Loading workspaces…</span>
      </div>
    {:else if displayWorkspaces.length === 0}
      <div class="text-muted-foreground border-t px-3 py-8 text-center text-sm">
        {#if connection.status !== 'connected'}
          Connecting to server…
        {:else if workspaceStore.workspaces.length && !workspaceStore.showArchived}
          No workspaces yet. Archived workspaces are hidden.
        {:else}
          No workspaces configured
        {/if}
      </div>
    {:else}
      <div class="border-t">
        <div class="w-full" style:padding-top={`${paddingTop}px`} style:padding-bottom={`${paddingBottom}px`} bind:this={rowsEl}>
          {#each virtualItems as item (rows[item.index].key)}
            {@const row = rows[item.index]}
            <div data-index={item.index} use:measureRow={$virtualizer}>
              {#if 'folder' in row}
                {@const closed = closedFolders.has(row.folder)}
                <button
                  class="hover:bg-accent text-muted-foreground flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-[13px] max-md:min-h-11"
                  aria-expanded={!closed}
                  title={row.folder}
                  onclick={() => toggle(closedFolders, row.folder)}
                >
                  <ChevronRight class="size-4 shrink-0 {closed ? '' : 'rotate-90'}" />
                  <span class="min-w-0 truncate font-medium">{row.folder}</span>
                  <span class="text-xs">{row.count}</span>
                </button>
              {:else}
                {@render primary(row.workspace)}
              {/if}
            </div>
          {/each}
        </div>
      </div>
    {/if}
    {#if !searching}
      {#if grouped && workspaceStore.more}
        <button class={link} onclick={() => void workspaceStore.fetchNextWindow()}>Load more workspaces</button>
      {/if}
      <button class="{link} mt-1.5" disabled={connection.status !== 'connected'} onclick={() => showHome({ kind: 'workspace' })}><Plus class="size-4" /> Create workspace</button>
    {/if}
  </section>
{/if}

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
        autofocus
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
