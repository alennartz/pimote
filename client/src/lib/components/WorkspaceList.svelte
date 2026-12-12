<script lang="ts">
  import { untrack } from 'svelte';
  import { createVirtualizer, type SvelteVirtualizer } from '@tanstack/svelte-virtual';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import type { WorkspaceInfo, SessionInfo } from '@pimote/shared';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openNewSession, sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { isSessionOpenCancelledResponse } from '#lib/session-open-response.js';
  import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';
  import SessionItem from './SessionItem.svelte';
  import HubMembersDialog from './HubMembersDialog.svelte';
  import WorkspaceBrowser from '#lib/workspaces/WorkspaceBrowser.svelte';
  import FolderTree from '@lucide/svelte/icons/folder-tree';
  import Layers from '@lucide/svelte/icons/layers';
  import WorkspaceNatureIcon, { workspaceIconKind } from './WorkspaceNatureIcon.svelte';
  import Archive from '@lucide/svelte/icons/archive';
  import ArchiveRestore from '@lucide/svelte/icons/archive-restore';
  import EllipsisVertical from '@lucide/svelte/icons/ellipsis-vertical';
  import FilePen from '@lucide/svelte/icons/file-pen';
  import Loader2 from '@lucide/svelte/icons/loader-2';
  import Network from '@lucide/svelte/icons/network';
  import Plus from '@lucide/svelte/icons/plus';
  import Star from '@lucide/svelte/icons/star';
  import Tag from '@lucide/svelte/icons/tag';
  import X from '@lucide/svelte/icons/x';
  import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '#lib/components/ui/context-menu/index.js';
  import Undo2 from '@lucide/svelte/icons/undo-2';
  import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuSeparator, DropdownMenuTrigger } from '#lib/components/ui/dropdown-menu/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import Trash2 from '@lucide/svelte/icons/trash-2';

  interface Props {
    /** Homepage search query — owned by the combined toolbar box at the top. */
    search?: string;
    scrollElement?: HTMLDivElement | null;
    onSessionSelect?: () => void;
  }

  let { search = '', scrollElement = null, onSessionSelect }: Props = $props();

  let openError = $state('');
  let browserTarget = $state<WorkspaceInfo | 'browse' | null>(null);
  // Three-state workspace expander: 'closed' (nothing), 'active' (half-open —
  // sessions open on this client plus sessions open but bound to another
  // client), 'all' (every session).
  // 'active' is the default. An active search overrides all of this so
  // session-level matches stay visible.
  type ExpandState = 'closed' | 'active' | 'all';
  let expandStates = new SvelteMap<string, ExpandState>();
  let expandedSessionLists = new SvelteSet<string>();

  // Workspace row context menu (long-press on touch, right-click on desktop).
  // A long-press opens the menu while the finger is still down, so the release
  // would fire a click that toggles the row behind the menu — swallow it.
  let rowMenuPath = $state<string | null>(null);
  let suppressRowClick = false;
  let rowsEl = $state<HTMLDivElement | null>(null);

  $effect(() => {
    const el = rowsEl;
    if (!el) return;
    const swallow = (e: MouseEvent) => {
      if (!suppressRowClick) return;
      suppressRowClick = false;
      e.stopPropagation();
      e.preventDefault();
    };
    el.addEventListener('click', swallow, true);
    return () => el.removeEventListener('click', swallow, true);
  });

  function setRowMenu(path: string, open: boolean) {
    if (open) {
      rowMenuPath = path;
      suppressRowClick = true;
    } else if (rowMenuPath === path) {
      rowMenuPath = null;
      suppressRowClick = false;
    }
  }

  const MAX_SESSIONS_SHOWN = 6;

  /** Session ids open on this client — the local half of the half-open filter. */
  const activeSessionIds = $derived(new SvelteSet(sessionRegistry.activeSessions.map((s) => s.sessionId)));

  /** Half-open filter: a session is listed when it's open — held by this
   *  client (registry) or live in the server's memory. A live session bound
   *  to another client is open too, and the row's live badge counts it, so
   *  hiding it under the expander would contradict the header. */
  function isOpenSession(session: SessionInfo): boolean {
    return activeSessionIds.has(session.id) || session.liveStatus != null;
  }

  /** Persona rows lead with the persona's display name; code rows keep the basename. */
  function displayName(workspace: WorkspaceInfo): string {
    return workspace.persona?.name ?? workspace.name;
  }

  /** Persona rows may carry a description as the row's subtitle line. */
  function subtitle(workspace: WorkspaceInfo): string | undefined {
    return workspace.nature === 'persona' ? workspace.persona?.description : undefined;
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
  let tagError = $state('');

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
    tagError = '';
  }

  async function addTag() {
    const tag = tagName.trim();
    if (!tag || !tagTarget) return;
    const workspace = tagTarget;
    tagTarget = null;
    await updateWorkspace(workspace, { addTags: [tag] });
  }

  const displayWorkspaces = $derived(workspaceStore.visibleWorkspaces);
  const searching = $derived(search.trim().length > 0);
  let scrollMargin = $state(0);
  const requestedSessionLists = new SvelteSet<string>();
  const searchState = { query: untrack(() => workspaceStore.query) };
  const virtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: 0,
    getScrollElement: () => null,
    // Real rows measure ~32px collapsed and ~48px with chips/subtitles. A
    // close estimate keeps the index mapping stable while rows first
    // measure: a large over-estimate collapses the list under the viewport
    // as rows measure, which drags rows past the rendered range on jumps.
    estimateSize: () => 36,
    overscan: 5,
    gap: 4,
  });
  const virtualItems = $derived($virtualizer.getVirtualItems().filter((item) => displayWorkspaces[item.index] !== undefined));

  $effect(() => {
    const query = search.trim();
    if (query === searchState.query) return;
    searchState.query = query;
    untrack(() => void workspaceStore.search(query));
  });

  $effect(() => {
    const element = scrollElement;
    const workspaces = displayWorkspaces;
    const margin = scrollMargin;
    untrack(() => {
      $virtualizer.setOptions({
        count: workspaces.length,
        getScrollElement: () => element,
        getItemKey: (index) => workspaces[index].path,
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

  /** TanStack's ResizeObserver measures expansion, tags, and subtitle changes. */
  function measureRow(node: HTMLDivElement, measurement: { instance: SvelteVirtualizer<HTMLDivElement, HTMLDivElement>; path: string }) {
    const { instance, path } = measurement;
    instance.measureElement(node);
    return {
      destroy: () => {
        // A virtualized row can disappear without its menu's close callback.
        // Its click suppression must not survive to consume another row's tap.
        queueMicrotask(() => setRowMenu(path, false));
        instance.measureElement(null);
      },
    };
  }

  function requestRenderedSessions(paths: readonly string[], includeArchived: boolean) {
    for (const path of paths) {
      const key = `${includeArchived}:${path}`;
      if (requestedSessionLists.has(key)) continue;
      requestedSessionLists.add(key);
      void workspaceStore.loadSessions(path);
    }
  }

  $effect(() => {
    if (connection.status !== 'connected') {
      untrack(() => requestedSessionLists.clear());
      return;
    }
    const paths = virtualItems
      .map((item) => displayWorkspaces[item.index])
      .filter((workspace) => workspace && (searching || (expandStates.get(workspace.path) ?? 'active') !== 'closed'))
      .map((workspace) => workspace.path);
    const includeArchived = workspaceStore.showArchived;
    untrack(() => requestRenderedSessions(paths, includeArchived));
  });

  $effect(() => {
    const lastItem = virtualItems.at(-1);
    // The fetched frontier — not the display tail — is where the next
    // window's rows will insert; nearing it keeps merged rows ahead of the
    // scrolling view (see WorkspaceStore.shouldFetchNextWindow).
    if (connection.status === 'connected' && lastItem && workspaceStore.shouldFetchNextWindow(lastItem.index)) {
      untrack(() => void workspaceStore.fetchNextWindow());
    }
  });

  function sessionsFor(workspace: WorkspaceInfo): SessionInfo[] {
    return workspaceStore.visibleSessions(workspace.path);
  }
  const archivableCount = $derived.by(() => {
    if (!actionsMenuOpen && !showArchiveAllDialog) return 0;
    let total = 0;
    for (const workspace of workspaceStore.workspaces) {
      const sessions = workspaceStore.sessions.get(workspace.path);
      if (!sessions) continue;
      for (const session of sessions) {
        if (!session.archived && !session.liveStatus) total += 1;
      }
    }
    return total;
  });

  // Session/workspace events are routed into the store at module scope
  // (workspace-store.svelte.ts) for the app's lifetime, not per-mount.

  function toggleWorkspace(path: string) {
    // Cycle closed → active → all → closed… From closed, skip half-open when
    // nothing is open: half-open would render identical to closed, so the tap
    // would look dead.
    const current = expandStates.get(path) ?? 'active';
    if (current === 'active') {
      expandStates.set(path, 'all');
    } else if (current === 'all') {
      expandStates.set(path, 'closed');
    } else {
      const anyOpen = (workspaceStore.sessions.get(path) ?? []).some(isOpenSession);
      expandStates.set(path, anyOpen ? 'active' : 'all');
    }
  }

  function handleRowClick(workspace: WorkspaceInfo) {
    if (workspace.missing) {
      void attemptOpen(workspace.path);
      return;
    }
    toggleWorkspace(workspace.path);
  }

  /** Row 2 (git status + tags) renders only when there's something to show. */
  function hasRepoInfo(workspace: WorkspaceInfo): boolean {
    if (workspace.repos !== undefined) return workspace.repos.length > 0;
    const repo = workspace.repo;
    return !!repo && !repo.missing && !!repo.branch;
  }

  function toggleSessionList(path: string) {
    if (expandedSessionLists.has(path)) {
      expandedSessionLists.delete(path);
    } else {
      expandedSessionLists.add(path);
    }
  }

  /** Open attempt against a (possibly virtual) workspace: the server awaits the
   *  source's onWorkspaceOpen hooks before opening the session. */
  async function attemptOpen(workspacePath: string) {
    openError = '';
    try {
      const response = await openNewSession(workspacePath);
      if (!response.success && !isSessionOpenCancelledResponse(response)) openError = response.error ?? 'Failed to open workspace';
    } catch (e) {
      openError = e instanceof Error ? e.message : 'Failed to open workspace';
    }
  }

  async function newSession(workspacePath: string) {
    onSessionSelect?.();
    const response = await openNewSession(workspacePath);
    if (!response.success && !isSessionOpenCancelledResponse(response)) console.error('Failed to create new session:', response.error);
  }

  async function archiveAll() {
    showArchiveAllDialog = false;
    try {
      await Promise.all(
        workspaceStore.workspaces.map((workspace) => {
          const sessions = workspaceStore.sessions.get(workspace.path) ?? [];
          const ids = sessions.filter((s) => !s.archived && !s.liveStatus).map((s) => s.id);
          if (ids.length === 0) return;
          return connection.send({
            type: 'archive_session',
            workspacePath: workspace.path,
            sessionIds: ids,
            archived: true,
          });
        }),
      );
    } catch (e) {
      console.error('Failed to archive sessions:', e);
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

<div class="flex flex-col gap-2 p-2 max-md:p-0">
  <!-- Section header + list actions. The former dashboard-side header lives here
       so the count and the ⋯ menu share one row. -->
  <div class="text-muted-foreground mb-1 -ml-2 flex items-center gap-2 max-md:ml-0">
    <h2 class="text-foreground text-xs font-semibold tracking-widest uppercase">Workspaces</h2>
    {#if workspaceStore.total > 0}
      <span class="text-xs">{workspaceStore.total}</span>
    {/if}
    <div class="ml-auto flex items-center gap-2">
      <Button variant="outline" class="max-md:h-11" disabled={!displayWorkspaces.length} onclick={() => (browserTarget = 'browse')}>
        <FolderTree />Browse
      </Button>
      <DropdownMenu bind:open={actionsMenuOpen}>
        <DropdownMenuTrigger>
          <Button variant="outline" size="icon-sm" class="text-muted-foreground shrink-0 max-md:size-11" title="More workspace actions">
            <EllipsisVertical class="size-4 max-md:size-5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent class="w-52" align="end">
            <DropdownMenuItem class="gap-2" disabled={connection.status !== 'connected' || archivableCount === 0} onSelect={() => (showArchiveAllDialog = true)}>
              <Archive class="size-4" />
              Archive all inactive…
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem class="gap-2" onSelect={() => workspaceStore.setShowArchived(!workspaceStore.showArchived)}>
              {#if workspaceStore.showArchived}
                <Undo2 class="size-4" />
                Hide archived
              {:else}
                <ArchiveRestore class="size-4" />
                Show archived
              {/if}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>
    </div>
  </div>
  {#if workspaceStore.loading}
    <div class="text-muted-foreground flex items-center justify-center py-8">
      <Loader2 class="size-5 animate-spin" />
      <span class="ml-2 text-sm">Loading workspaces…</span>
    </div>
  {:else if workspaceStore.workspaces.length === 0}
    <div class="text-muted-foreground px-3 py-8 text-center text-sm">
      {#if connection.status !== 'connected'}
        Connecting to server…
      {:else}
        No workspaces configured
      {/if}
    </div>
  {:else}
    {#if openError}
      <p class="text-destructive px-1 text-xs">{openError}</p>
    {/if}

    {#if displayWorkspaces.length === 0}
      <div class="text-muted-foreground px-3 py-8 text-center text-sm">
        {#if workspaceStore.showArchived}
          No workspaces.
        {:else}
          No workspaces yet. Archived workspaces are hidden.
        {/if}
      </div>
    {:else}
      <div class="relative w-full" style:height={`${$virtualizer.getTotalSize()}px`} bind:this={rowsEl}>
        {#each virtualItems as item (displayWorkspaces[item.index].path)}
          {@const workspace = displayWorkspaces[item.index]}
          {@const expandState = searching ? 'all' : (expandStates.get(workspace.path) ?? 'active')}
          {@const iconKind = workspaceIconKind(workspace)}
          {@const hasTags = (workspace.tags?.length ?? 0) > 0}
          {@const showAll = expandedSessionLists.has(workspace.path)}
          {@const workspaceSessions = sessionsFor(workspace)}
          {@const listedSessions = expandState === 'all' ? workspaceSessions : expandState === 'active' ? workspaceSessions.filter(isOpenSession) : []}
          {@const visibleSessions = showAll ? listedSessions : listedSessions.slice(0, MAX_SESSIONS_SHOWN)}
          {@const hiddenCount = Math.max(0, listedSessions.length - MAX_SESSIONS_SHOWN)}
          <!-- Half-open with nothing open renders no session block, so the row keeps
               its closed shape (bottom-rounded) instead of a dangling open corner. -->
          {@const showSessionBlock = expandState === 'all' || listedSessions.length > 0}

          <div
            class="border-border/60 absolute top-0 left-0 w-full rounded-lg"
            data-index={item.index}
            style:transform={`translateY(${item.start - scrollMargin}px)`}
            use:measureRow={{ instance: $virtualizer, path: workspace.path }}
          >
            <ContextMenu open={rowMenuPath === workspace.path} onOpenChange={(open) => setRowMenu(workspace.path, open)}>
              <!-- Whole-row expander: taps land here unless a control stops them.
                   Every control inside the trigger calls stopPropagation(). -->
              <ContextMenuTrigger
                class="group hover:bg-accent active:bg-accent/80 flex cursor-pointer flex-col transition-colors select-none {showSessionBlock ? 'rounded-t-lg' : 'rounded-lg'}"
                onclick={() => handleRowClick(workspace)}
              >
                <div class="flex items-center gap-0.5">
                  <button
                    class="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left transition-colors max-md:min-h-12 max-md:gap-2 max-md:rounded-lg max-md:px-2 max-md:py-2"
                    title={workspace.missing ? 'Open — its source will create this workspace' : undefined}
                    aria-expanded={expandState !== 'closed'}
                  >
                    <WorkspaceNatureIcon kind={iconKind} class="text-muted-foreground size-4 shrink-0 max-md:size-5" />
                    <span class="min-w-0 flex-1">
                      <span
                        class="text-foreground block truncate text-[13px] font-medium max-md:text-base {workspace.archived ? 'opacity-70' : ''}"
                        data-workspace-path={workspace.path}
                      >
                        {displayName(workspace)}
                      </span>
                      {#if subtitle(workspace)}
                        <span class="text-muted-foreground block truncate text-[11px]">{subtitle(workspace)}</span>
                      {/if}
                    </span>
                    {#if workspace.archived}
                      <span class="bg-muted text-muted-foreground shrink-0 rounded px-1 py-0.5 text-[10px] font-medium tracking-wide uppercase">Archived</span>
                    {/if}
                  </button>
                  <div class="ml-auto flex shrink-0 items-center gap-0.5">
                    {#if workspace.hub?.representation === 'worktree'}
                      <span
                        class="border-border/60 bg-muted/60 text-muted-foreground shrink-0 rounded px-1 py-0.5 text-[10px] font-medium tracking-wide uppercase"
                        title="Code members use nested detached worktrees here"
                      >
                        worktree {iconKind}
                      </span>
                    {/if}
                    <button
                      class="group/star flex shrink-0 items-center rounded p-1 transition-colors max-md:-m-1 max-md:p-2"
                      title={workspace.favorite ? 'Unfavorite' : 'Favorite'}
                      aria-label={workspace.favorite ? `Unfavorite ${displayName(workspace)}` : `Favorite ${displayName(workspace)}`}
                      onclick={(e) => {
                        e.stopPropagation();
                        void updateWorkspace(workspace, { favorite: !workspace.favorite });
                      }}
                    >
                      <Star
                        class="size-3 transition-colors max-md:size-4 {workspace.favorite
                          ? 'fill-warning text-warning'
                          : 'text-muted-foreground/40 group-hover/star:text-muted-foreground'}"
                      />
                    </button>
                    {#if workspace.taskCount !== undefined}
                      <Button
                        variant="ghost"
                        size="sm"
                        class="text-primary gap-1 px-1.5 max-md:h-11"
                        aria-label="Tasks in {displayName(workspace)}: {workspace.taskCount} active, {workspace.archivedTaskCount ?? 0} archived"
                        title="{workspace.taskCount} active · {workspace.archivedTaskCount ?? 0} archived"
                        onclick={(event) => {
                          event.stopPropagation();
                          browserTarget = workspace;
                        }}
                      >
                        <Layers /> Tasks
                        {#if workspace.taskCount}<span class="bg-primary/10 rounded px-1">{workspace.taskCount}</span>
                        {:else if workspace.archivedTaskCount}<Archive /><span>{workspace.archivedTaskCount}</span>{/if}
                      </Button>
                    {/if}
                    {#if workspace.activeSessionCount > 0}
                      <span
                        class="border-status-connected/20 bg-status-connected/10 text-foreground flex items-center gap-1 rounded-full border px-1.5 py-px text-[10.5px] font-medium"
                        title={`${workspace.activeSessionCount} open session${workspace.activeSessionCount !== 1 ? 's' : ''}`}
                      >
                        <span class="bg-status-connected size-1.5 rounded-full"></span>
                        {workspace.activeSessionCount}
                      </span>
                    {/if}
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      class="text-muted-foreground hover:text-sidebar-foreground shrink-0 max-md:size-11"
                      title="New session in {displayName(workspace)}"
                      disabled={connection.status !== 'connected'}
                      onclick={(e) => {
                        e.stopPropagation();
                        void newSession(workspace.path);
                      }}
                    >
                      <Plus class="size-4 max-md:size-5" />
                    </Button>
                  </div>
                </div>
                {#if hasRepoInfo(workspace) || hasTags}
                  <div class="chips flex flex-wrap items-center gap-1 pb-1 pl-1.5">
                    {#if workspace.repos && workspace.repos.length > 0}
                      {#each workspace.repos as repo (repo.path)}
                        <span
                          class="bg-muted text-muted-foreground flex items-center gap-1 rounded-full px-1.5 py-px text-[10.5px] {repo.missing
                            ? 'border-warning/20 bg-warning/10 text-foreground border'
                            : ''}"
                          title={repo.missing ? `${repo.name} is missing on disk` : repo.path}
                        >
                          {#if !repo.missing}
                            <span class="size-1.5 rounded-full {repo.dirty ? 'bg-warning' : 'bg-muted-foreground/40'}" title={repo.dirty ? 'Uncommitted changes' : 'Clean'}></span>
                          {/if}
                          <span class="max-w-28 truncate">{repo.name}</span>
                          {#if repo.missing}
                            <span class="font-medium">missing</span>
                          {:else if repo.branch}
                            <span class="max-w-20 truncate opacity-70">{repo.branch}</span>
                          {/if}
                        </span>
                      {/each}
                    {:else}
                      {@const repo = workspace.repo}
                      {#if repo && !repo.missing && repo.branch}
                        <span class="bg-muted text-muted-foreground flex items-center gap-1 rounded-full px-1.5 py-px text-[10.5px]" title={repo.path}>
                          <span class="size-1.5 rounded-full {repo.dirty ? 'bg-warning' : 'bg-muted-foreground/40'}" title={repo.dirty ? 'Uncommitted changes' : 'Clean'}></span>
                          <span class="max-w-24 truncate">{repo.branch}</span>
                          {#if repo.ahead || repo.behind}
                            <span class="opacity-70">↑{repo.ahead}↓{repo.behind}</span>
                          {/if}
                        </span>
                      {/if}
                    {/if}
                    {#each workspace.tags ?? [] as tag (tag)}
                      {@const removable = workspace.userTags?.includes(tag) === true}
                      <span
                        class="flex items-center gap-0.5 rounded-full border px-1.5 py-px text-[10.5px] leading-none {removable
                          ? 'border-border bg-secondary text-secondary-foreground'
                          : 'border-border/60 bg-muted/60 text-muted-foreground'}"
                        title={removable ? `Tag: ${tag}` : `Tag from a workspace source: ${tag}`}
                      >
                        {tag}
                        {#if removable}
                          <button
                            class="hover:text-destructive -mr-0.5 rounded-full p-px transition-colors"
                            aria-label="Remove tag {tag}"
                            onclick={(e) => {
                              e.stopPropagation();
                              void updateWorkspace(workspace, { removeTags: [tag] });
                            }}
                          >
                            <X class="size-2.5" />
                          </button>
                        {/if}
                      </span>
                    {/each}
                    <button
                      class="border-border/60 text-muted-foreground hover:text-foreground hover:border-border hidden items-center gap-0.5 rounded-full border border-dashed px-1.5 py-px text-[10.5px] leading-none transition-colors group-hover:flex"
                      title="Add tag"
                      aria-label="Add tag to {displayName(workspace)}"
                      onclick={(e) => {
                        e.stopPropagation();
                        openTagDialog(workspace);
                      }}
                    >
                      <Plus class="size-2.5" />
                      tag
                    </button>
                  </div>
                {/if}
              </ContextMenuTrigger>
              {#if rowMenuPath === workspace.path}
                <ContextMenuContent>
                  <ContextMenuItem
                    disabled={connection.status !== 'connected' || workspace.missing}
                    onSelect={() => void fileEditorStore.openWorkspaceInstructions(workspace.path, displayName(workspace))}
                  >
                    <FilePen class="size-4" />
                    Edit AGENTS.md…
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => openTagDialog(workspace)}>
                    <Tag class="size-4" />
                    Add tag…
                  </ContextMenuItem>
                  <!-- Membership management opens for any hub fact: the
                       hub representation fact, `members` (symlink
                       inventory), or `shortcutCount`. -->
                  {#if workspace.hub !== undefined || workspace.members !== undefined || workspace.shortcutCount > 0}
                    <ContextMenuItem onSelect={() => (membersHubPath = workspace.path)}>
                      <Network class="size-4" />
                      Manage members…
                    </ContextMenuItem>
                  {/if}
                  {#if workspace.hub?.representation === 'worktree'}
                    <ContextMenuSeparator />
                    <ContextMenuItem variant="destructive" onSelect={() => openDisband(workspace)}>
                      <Trash2 class="size-4" />
                      Disband worktree {iconKind}…
                    </ContextMenuItem>
                  {/if}
                  <ContextMenuSeparator />
                  {#if workspace.archived}
                    <ContextMenuItem onSelect={() => void updateWorkspace(workspace, { archived: !workspace.archived })}>
                      <Undo2 class="size-4" />
                      Restore workspace
                    </ContextMenuItem>
                  {:else}
                    <ContextMenuItem onSelect={() => void updateWorkspace(workspace, { archived: !workspace.archived })}>
                      <Archive class="size-4" />
                      Archive workspace
                    </ContextMenuItem>
                  {/if}
                </ContextMenuContent>
              {/if}
            </ContextMenu>

            {#if showSessionBlock}
              <div class="border-sidebar-border ml-4 flex flex-col gap-0.5 border-l pt-1 pl-2">
                {#each visibleSessions as session (session.id)}
                  <SessionItem {session} workspacePath={workspace.path} {onSessionSelect} />
                {/each}

                {#if workspaceSessions.length === 0}
                  <div class="text-muted-foreground px-3 py-1 text-xs">No sessions yet</div>
                {/if}

                {#if hiddenCount > 0 && !showAll}
                  <button
                    class="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground rounded-md px-3 py-1.5 text-xs transition-colors max-md:min-h-11 max-md:text-[13px]"
                    onclick={() => toggleSessionList(workspace.path)}
                  >
                    Show {hiddenCount} more session{hiddenCount !== 1 ? 's' : ''}
                  </button>
                {:else if showAll && hiddenCount > 0}
                  <button
                    class="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground rounded-md px-3 py-1.5 text-xs transition-colors max-md:min-h-11 max-md:text-[13px]"
                    onclick={() => toggleSessionList(workspace.path)}
                  >
                    Show fewer sessions
                  </button>
                {/if}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  {/if}
</div>

{#if browserTarget}
  <WorkspaceBrowser initial={browserTarget === 'browse' ? undefined : browserTarget} onClose={() => (browserTarget = null)} {onSessionSelect} />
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
      {#if tagError}
        <p class="text-destructive text-sm">{tagError}</p>
      {/if}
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
        This will archive {archivableCount} inactive session{archivableCount !== 1 ? 's' : ''} across all workspaces. Active sessions will not be affected.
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
