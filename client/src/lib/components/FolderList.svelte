<script lang="ts">
  import { untrack } from 'svelte';
  import { createVirtualizer, type SvelteVirtualizer } from '@tanstack/svelte-virtual';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import type { FolderInfo, SessionInfo } from '@pimote/shared';
  import { folderStore } from '#lib/stores/folder-store.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openNewSession, sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { isSessionOpenCancelledResponse } from '#lib/session-open-response.js';
  import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';
  import SessionItem from './SessionItem.svelte';
  import HubMembersDialog from './HubMembersDialog.svelte';
  import FolderNatureIcon, { folderIconKind } from './FolderNatureIcon.svelte';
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
  // Three-state folder expander: 'closed' (nothing), 'active' (half-open —
  // sessions open on this client plus sessions open but bound to another
  // client), 'all' (every session).
  // 'active' is the default. An active search overrides all of this so
  // session-level matches stay visible.
  type ExpandState = 'closed' | 'active' | 'all';
  let expandStates = new SvelteMap<string, ExpandState>();
  let expandedSessionLists = new SvelteSet<string>();

  // Folder row context menu (long-press on touch, right-click on desktop).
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
  function displayName(folder: FolderInfo): string {
    return folder.persona?.name ?? folder.name;
  }

  /** Persona rows may carry a description as the row's subtitle line. */
  function subtitle(folder: FolderInfo): string | undefined {
    return folder.nature === 'persona' ? folder.persona?.description : undefined;
  }

  let actionsMenuOpen = $state(false);
  let showArchiveAllDialog = $state(false);

  // Hub members dialog state. The row is re-derived from the store on every
  // delta, so membership changes reach the open dialog.
  let membersHubPath = $state<string | null>(null);
  const membersHub = $derived(membersHubPath === null ? null : (folderStore.folders.find((folder) => folder.path === membersHubPath) ?? null));
  // A delta can drop the row while the dialog is open (a deletion elsewhere,
  // a reconnect clearing the cache). Clear the path so a returning row cannot
  // reopen the dialog unprompted.
  $effect(() => {
    if (membersHubPath !== null && membersHub === null) membersHubPath = null;
  });

  // Add-tag dialog state
  let tagTarget = $state<FolderInfo | null>(null);
  let tagName = $state('');
  let tagError = $state('');

  // Disband confirmation state. The target is re-derived from the store like
  // the members dialog, so the guard text follows the current row.
  let disbandHubPath = $state<string | null>(null);
  const disbandHub = $derived(disbandHubPath === null ? null : (folderStore.folders.find((folder) => folder.path === disbandHubPath) ?? null));
  $effect(() => {
    if (disbandHubPath !== null && disbandHub === null) disbandHubPath = null;
  });
  let disbandError = $state('');
  let disbanding = $state(false);

  function openDisband(folder: FolderInfo) {
    disbandHubPath = folder.path;
    disbandError = '';
    disbanding = false;
  }

  async function confirmDisband() {
    const target = disbandHub;
    if (!target || disbanding) return;
    disbanding = true;
    disbandError = '';
    try {
      await folderStore.disbandHub(target.path);
      disbandHubPath = null;
    } catch (e) {
      // The server's guard state stays visible; the dialog stays open.
      disbandError = e instanceof Error ? e.message : 'Failed to disband hub';
    } finally {
      disbanding = false;
    }
  }

  function openTagDialog(folder: FolderInfo) {
    tagTarget = folder;
    tagName = '';
    tagError = '';
  }

  async function addTag() {
    const tag = tagName.trim();
    if (!tag || !tagTarget) return;
    const folder = tagTarget;
    tagTarget = null;
    await updateFolder(folder, { addTags: [tag] });
  }

  const displayFolders = $derived(folderStore.visibleFolders);
  const searching = $derived(search.trim().length > 0);
  let scrollMargin = $state(0);
  const requestedSessionLists = new SvelteSet<string>();
  const searchState = { query: untrack(() => folderStore.query) };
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
  const virtualItems = $derived($virtualizer.getVirtualItems().filter((item) => displayFolders[item.index] !== undefined));

  $effect(() => {
    const query = search.trim();
    if (query === searchState.query) return;
    searchState.query = query;
    untrack(() => void folderStore.search(query));
  });

  $effect(() => {
    const element = scrollElement;
    const folders = displayFolders;
    const margin = scrollMargin;
    untrack(() => {
      $virtualizer.setOptions({
        count: folders.length,
        getScrollElement: () => element,
        getItemKey: (index) => folders[index].path,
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
      void folderStore.loadSessions(path);
    }
  }

  $effect(() => {
    if (connection.status !== 'connected') {
      untrack(() => requestedSessionLists.clear());
      return;
    }
    const paths = virtualItems
      .map((item) => displayFolders[item.index])
      .filter((folder) => folder && (searching || (expandStates.get(folder.path) ?? 'active') !== 'closed'))
      .map((folder) => folder.path);
    const includeArchived = folderStore.showArchived;
    untrack(() => requestRenderedSessions(paths, includeArchived));
  });

  $effect(() => {
    const lastItem = virtualItems.at(-1);
    // The fetched frontier — not the display tail — is where the next
    // window's rows will insert; nearing it keeps merged rows ahead of the
    // scrolling view (see FolderStore.shouldFetchNextWindow).
    if (connection.status === 'connected' && lastItem && folderStore.shouldFetchNextWindow(lastItem.index)) {
      untrack(() => void folderStore.fetchNextWindow());
    }
  });

  function sessionsFor(folder: FolderInfo): SessionInfo[] {
    return folderStore.visibleSessions(folder.path);
  }
  const archivableCount = $derived.by(() => {
    if (!actionsMenuOpen && !showArchiveAllDialog) return 0;
    let total = 0;
    for (const folder of folderStore.folders) {
      const sessions = folderStore.sessions.get(folder.path);
      if (!sessions) continue;
      for (const session of sessions) {
        if (!session.archived && !session.liveStatus) total += 1;
      }
    }
    return total;
  });

  // Session/folder events are routed into the store at module scope
  // (folder-store.svelte.ts) for the app's lifetime, not per-mount.

  function toggleFolder(path: string) {
    // Cycle closed → active → all → closed… From closed, skip half-open when
    // nothing is open: half-open would render identical to closed, so the tap
    // would look dead.
    const current = expandStates.get(path) ?? 'active';
    if (current === 'active') {
      expandStates.set(path, 'all');
    } else if (current === 'all') {
      expandStates.set(path, 'closed');
    } else {
      const anyOpen = (folderStore.sessions.get(path) ?? []).some(isOpenSession);
      expandStates.set(path, anyOpen ? 'active' : 'all');
    }
  }

  function handleRowClick(folder: FolderInfo) {
    if (folder.missing) {
      void attemptOpen(folder.path);
      return;
    }
    toggleFolder(folder.path);
  }

  /** Row 2 (git status + tags) renders only when there's something to show. */
  function hasRepoInfo(folder: FolderInfo): boolean {
    if (folder.repos !== undefined) return folder.repos.length > 0;
    const repo = folder.repo;
    return !!repo && !repo.missing && !!repo.branch;
  }

  function toggleSessionList(path: string) {
    if (expandedSessionLists.has(path)) {
      expandedSessionLists.delete(path);
    } else {
      expandedSessionLists.add(path);
    }
  }

  /** Open attempt against a (possibly virtual) folder: the server awaits the
   *  source's onFolderOpen hooks before opening the session. */
  async function attemptOpen(folderPath: string) {
    openError = '';
    try {
      const response = await openNewSession(folderPath);
      if (!response.success && !isSessionOpenCancelledResponse(response)) openError = response.error ?? 'Failed to open folder';
    } catch (e) {
      openError = e instanceof Error ? e.message : 'Failed to open folder';
    }
  }

  async function newSession(folderPath: string) {
    onSessionSelect?.();
    const response = await openNewSession(folderPath);
    if (!response.success && !isSessionOpenCancelledResponse(response)) console.error('Failed to create new session:', response.error);
  }

  async function archiveAll() {
    showArchiveAllDialog = false;
    try {
      await Promise.all(
        folderStore.folders.map((folder) => {
          const sessions = folderStore.sessions.get(folder.path) ?? [];
          const ids = sessions.filter((s) => !s.archived && !s.liveStatus).map((s) => s.id);
          if (ids.length === 0) return;
          return connection.send({
            type: 'archive_session',
            folderPath: folder.path,
            sessionIds: ids,
            archived: true,
          });
        }),
      );
    } catch (e) {
      console.error('Failed to archive sessions:', e);
    }
  }

  /** Apply a curation patch; the store updates via the folders_changed
   *  broadcast. A server rejection must surface — the row menu has closed,
   *  so a silent failure leaves the user with no feedback. */
  async function updateFolder(folder: FolderInfo, patch: { favorite?: boolean; archived?: boolean; addTags?: string[]; removeTags?: string[] }) {
    openError = '';
    try {
      const response = await connection.send({ type: 'update_folder', folderPath: folder.path, ...patch });
      if (!response.success) openError = response.error ?? 'Failed to update folder';
    } catch (e) {
      openError = e instanceof Error ? e.message : 'Failed to update folder';
    }
  }
</script>

<div class="flex flex-col gap-2 p-2 max-md:p-0">
  <!-- Section header + list actions. The former dashboard-side header lives here
       so the count and the ⋯ menu share one row. -->
  <div class="text-muted-foreground mb-1 -ml-2 flex items-center gap-2 max-md:ml-0">
    <h2 class="text-foreground text-xs font-semibold tracking-widest uppercase">Folders</h2>
    {#if folderStore.total > 0}
      <span class="text-xs">{folderStore.total}</span>
    {/if}
    <div class="ml-auto flex items-center gap-2">
      <DropdownMenu bind:open={actionsMenuOpen}>
        <DropdownMenuTrigger>
          <Button variant="outline" size="icon-sm" class="text-muted-foreground shrink-0 max-md:size-11" title="More folder actions">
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
            <DropdownMenuItem class="gap-2" onSelect={() => folderStore.setShowArchived(!folderStore.showArchived)}>
              {#if folderStore.showArchived}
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
  {#if folderStore.loading}
    <div class="text-muted-foreground flex items-center justify-center py-8">
      <Loader2 class="size-5 animate-spin" />
      <span class="ml-2 text-sm">Loading folders…</span>
    </div>
  {:else if folderStore.folders.length === 0}
    <div class="text-muted-foreground px-3 py-8 text-center text-sm">
      {#if connection.status !== 'connected'}
        Connecting to server…
      {:else}
        No folders configured
      {/if}
    </div>
  {:else}
    {#if openError}
      <p class="text-destructive px-1 text-xs">{openError}</p>
    {/if}

    {#if displayFolders.length === 0}
      <div class="text-muted-foreground px-3 py-8 text-center text-sm">
        {#if folderStore.showArchived}
          No folders.
        {:else}
          No folders yet. Archived folders are hidden.
        {/if}
      </div>
    {:else}
      <div class="relative w-full" style:height={`${$virtualizer.getTotalSize()}px`} bind:this={rowsEl}>
        {#each virtualItems as item (displayFolders[item.index].path)}
          {@const folder = displayFolders[item.index]}
          {@const expandState = searching ? 'all' : (expandStates.get(folder.path) ?? 'active')}
          {@const iconKind = folderIconKind(folder)}
          {@const hasTags = (folder.tags?.length ?? 0) > 0}
          {@const showAll = expandedSessionLists.has(folder.path)}
          {@const folderSessions = sessionsFor(folder)}
          {@const listedSessions = expandState === 'all' ? folderSessions : expandState === 'active' ? folderSessions.filter(isOpenSession) : []}
          {@const visibleSessions = showAll ? listedSessions : listedSessions.slice(0, MAX_SESSIONS_SHOWN)}
          {@const hiddenCount = Math.max(0, listedSessions.length - MAX_SESSIONS_SHOWN)}
          <!-- Half-open with nothing open renders no session block, so the row keeps
               its closed shape (bottom-rounded) instead of a dangling open corner. -->
          {@const showSessionBlock = expandState === 'all' || listedSessions.length > 0}

          <div
            class="border-border/60 absolute top-0 left-0 w-full rounded-lg"
            data-index={item.index}
            style:transform={`translateY(${item.start - scrollMargin}px)`}
            use:measureRow={{ instance: $virtualizer, path: folder.path }}
          >
            <ContextMenu open={rowMenuPath === folder.path} onOpenChange={(open) => setRowMenu(folder.path, open)}>
              <!-- Whole-row expander: taps land here unless a control stops them.
                   Every control inside the trigger calls stopPropagation(). -->
              <ContextMenuTrigger
                class="group hover:bg-accent active:bg-accent/80 flex cursor-pointer flex-col transition-colors select-none {showSessionBlock ? 'rounded-t-lg' : 'rounded-lg'}"
                onclick={() => handleRowClick(folder)}
              >
                <div class="flex items-center gap-0.5">
                  <button
                    class="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left transition-colors max-md:min-h-12 max-md:gap-2 max-md:rounded-lg max-md:px-2 max-md:py-2"
                    title={folder.missing ? 'Open — its source will create this folder' : undefined}
                    aria-expanded={expandState !== 'closed'}
                  >
                    <FolderNatureIcon kind={iconKind} class="text-muted-foreground size-4 shrink-0 max-md:size-5" />
                    <span class="min-w-0 flex-1">
                      <span class="text-foreground block truncate text-[13px] font-medium max-md:text-base {folder.archived ? 'opacity-70' : ''}" data-folder-path={folder.path}>
                        {displayName(folder)}
                      </span>
                      {#if subtitle(folder)}
                        <span class="text-muted-foreground block truncate text-[11px]">{subtitle(folder)}</span>
                      {/if}
                    </span>
                    {#if folder.archived}
                      <span class="bg-muted text-muted-foreground shrink-0 rounded px-1 py-0.5 text-[10px] font-medium tracking-wide uppercase">Archived</span>
                    {/if}
                  </button>
                  <div class="ml-auto flex shrink-0 items-center gap-0.5">
                    {#if folder.hub?.representation === 'worktree'}
                      <span
                        class="border-border/60 bg-muted/60 text-muted-foreground shrink-0 rounded px-1 py-0.5 text-[10px] font-medium tracking-wide uppercase"
                        title="Code members use nested detached worktrees here"
                      >
                        worktree hub
                      </span>
                    {/if}
                    <button
                      class="group/star flex shrink-0 items-center rounded p-1 transition-colors max-md:-m-1 max-md:p-2"
                      title={folder.favorite ? 'Unfavorite' : 'Favorite'}
                      aria-label={folder.favorite ? `Unfavorite ${displayName(folder)}` : `Favorite ${displayName(folder)}`}
                      onclick={(e) => {
                        e.stopPropagation();
                        void updateFolder(folder, { favorite: !folder.favorite });
                      }}
                    >
                      <Star
                        class="size-3 transition-colors max-md:size-4 {folder.favorite
                          ? 'fill-warning text-warning'
                          : 'text-muted-foreground/40 group-hover/star:text-muted-foreground'}"
                      />
                    </button>
                    {#if folder.activeSessionCount > 0}
                      <span
                        class="border-status-connected/20 bg-status-connected/10 text-foreground flex items-center gap-1 rounded-full border px-1.5 py-px text-[10.5px] font-medium"
                        title={`${folder.activeSessionCount} open session${folder.activeSessionCount !== 1 ? 's' : ''}`}
                      >
                        <span class="bg-status-connected size-1.5 rounded-full"></span>
                        {folder.activeSessionCount}
                      </span>
                    {/if}
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      class="text-muted-foreground hover:text-sidebar-foreground shrink-0 max-md:size-11"
                      title="New session in {displayName(folder)}"
                      disabled={connection.status !== 'connected'}
                      onclick={(e) => {
                        e.stopPropagation();
                        void newSession(folder.path);
                      }}
                    >
                      <Plus class="size-4 max-md:size-5" />
                    </Button>
                  </div>
                </div>
                {#if hasRepoInfo(folder) || hasTags}
                  <div class="chips flex flex-wrap items-center gap-1 pb-1 pl-1.5">
                    {#if folder.repos && folder.repos.length > 0}
                      {#each folder.repos as repo (repo.path)}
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
                      {@const repo = folder.repo}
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
                    {#each folder.tags ?? [] as tag (tag)}
                      {@const removable = folder.userTags?.includes(tag) === true}
                      <span
                        class="flex items-center gap-0.5 rounded-full border px-1.5 py-px text-[10.5px] leading-none {removable
                          ? 'border-border bg-secondary text-secondary-foreground'
                          : 'border-border/60 bg-muted/60 text-muted-foreground'}"
                        title={removable ? `Tag: ${tag}` : `Tag from a folder source: ${tag}`}
                      >
                        {tag}
                        {#if removable}
                          <button
                            class="hover:text-destructive -mr-0.5 rounded-full p-px transition-colors"
                            aria-label="Remove tag {tag}"
                            onclick={(e) => {
                              e.stopPropagation();
                              void updateFolder(folder, { removeTags: [tag] });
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
                      aria-label="Add tag to {displayName(folder)}"
                      onclick={(e) => {
                        e.stopPropagation();
                        openTagDialog(folder);
                      }}
                    >
                      <Plus class="size-2.5" />
                      tag
                    </button>
                  </div>
                {/if}
              </ContextMenuTrigger>
              {#if rowMenuPath === folder.path}
                <ContextMenuContent>
                  <ContextMenuItem
                    disabled={connection.status !== 'connected' || folder.missing}
                    onSelect={() => void fileEditorStore.openFolderInstructions(folder.path, displayName(folder))}
                  >
                    <FilePen class="size-4" />
                    Edit AGENTS.md…
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => openTagDialog(folder)}>
                    <Tag class="size-4" />
                    Add tag…
                  </ContextMenuItem>
                  <!-- Membership management opens for any hub fact: the
                       hub representation fact, `members` (symlink
                       inventory), or `shortcutCount`. -->
                  {#if folder.hub !== undefined || folder.members !== undefined || folder.shortcutCount > 0}
                    <ContextMenuItem onSelect={() => (membersHubPath = folder.path)}>
                      <Network class="size-4" />
                      Manage members…
                    </ContextMenuItem>
                  {/if}
                  {#if folder.hub?.representation === 'worktree'}
                    <ContextMenuSeparator />
                    <ContextMenuItem variant="destructive" onSelect={() => openDisband(folder)}>
                      <Trash2 class="size-4" />
                      Disband worktree hub…
                    </ContextMenuItem>
                  {/if}
                  <ContextMenuSeparator />
                  {#if folder.archived}
                    <ContextMenuItem onSelect={() => void updateFolder(folder, { archived: !folder.archived })}>
                      <Undo2 class="size-4" />
                      Restore project
                    </ContextMenuItem>
                  {:else}
                    <ContextMenuItem onSelect={() => void updateFolder(folder, { archived: !folder.archived })}>
                      <Archive class="size-4" />
                      Archive project
                    </ContextMenuItem>
                  {/if}
                </ContextMenuContent>
              {/if}
            </ContextMenu>

            {#if showSessionBlock}
              <div class="border-sidebar-border ml-4 flex flex-col gap-0.5 border-l pt-1 pl-2">
                {#each visibleSessions as session (session.id)}
                  <SessionItem {session} folderPath={folder.path} {onSessionSelect} />
                {/each}

                {#if folderSessions.length === 0}
                  <div class="text-muted-foreground px-3 py-1 text-xs">No sessions yet</div>
                {/if}

                {#if hiddenCount > 0 && !showAll}
                  <button
                    class="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground rounded-md px-3 py-1.5 text-xs transition-colors max-md:min-h-11 max-md:text-[13px]"
                    onclick={() => toggleSessionList(folder.path)}
                  >
                    Show {hiddenCount} more session{hiddenCount !== 1 ? 's' : ''}
                  </button>
                {:else if showAll && hiddenCount > 0}
                  <button
                    class="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground rounded-md px-3 py-1.5 text-xs transition-colors max-md:min-h-11 max-md:text-[13px]"
                    onclick={() => toggleSessionList(folder.path)}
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

<Dialog.Root
  open={tagTarget !== null}
  onOpenChange={(open) => {
    if (!open) tagTarget = null;
  }}
>
  <Dialog.Content class="sm:max-w-sm">
    <Dialog.Header>
      <Dialog.Title>Add tag</Dialog.Title>
      <Dialog.Description>Tag the folder <code class="bg-muted rounded px-1 py-0.5 text-xs">{tagTarget ? displayName(tagTarget) : ''}</code></Dialog.Description>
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
        This will archive {archivableCount} inactive session{archivableCount !== 1 ? 's' : ''} across all folders. Active sessions will not be affected.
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
      <Dialog.Description>This removes the nested worktrees and the hub directory. It does not merge or delete branches.</Dialog.Description>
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
