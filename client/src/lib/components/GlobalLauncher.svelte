<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { createHotkey, formatForDisplay, type RegisterableHotkey } from '@tanstack/svelte-hotkeys';
  import Archive from '@lucide/svelte/icons/archive';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Grid from '@lucide/svelte/icons/layout-grid';
  import Layers from '@lucide/svelte/icons/layers';
  import Search from '@lucide/svelte/icons/search';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import Terminal from '@lucide/svelte/icons/terminal';
  import X from '@lucide/svelte/icons/x';
  import Users from '@lucide/svelte/icons/users';
  import { conversations } from '#lib/stores/conversations.svelte.js';
  import { openConversation } from '#lib/agents/directory.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import WorkspaceNatureIcon, { workspaceIconKind } from '#lib/components/WorkspaceNatureIcon.svelte';
  import TaskSetupDialog from '#lib/workspaces/TaskSetupDialog.svelte';
  import TaskCleanup from '#lib/workspaces/TaskCleanup.svelte';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import type { LauncherContextRow, LauncherSessionHit } from '@pimote/shared';
  import { groupColor } from './rotation-view.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { showWorkspaces } from '#lib/home/navigation.svelte.js';
  import { matchingApps } from './AppTiles.svelte';
  import { appsStore } from '#lib/stores/apps-store.svelte.js';
  import HarnessPicker from './HarnessPicker.svelte';
  import type { SessionHarness } from '#lib/session-harness.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import type { GlobalLauncherProps, LauncherSnapshot } from '#lib/launcher/contracts.js';
  import { defaultActions, getDefaultLauncherCommands } from '#lib/launcher/commands.js';
  import { onRotationLauncherRequest, type LauncherMode, type RotationLaunch } from '#lib/launcher/rotation-launcher.js';
  import { createLauncherSearch, createWsLauncherTransport } from '#lib/launcher/search-client.js';
  import { launcherResults, type LauncherHit, type WorkspaceHit } from '#lib/launcher/results.js';
  import WorkspaceActions from '#lib/launcher/WorkspaceActions.svelte';

  let { transport, getCommands, actions = defaultActions, debounceMs }: GlobalLauncherProps = $props();

  const titles = { global: 'Find or start work', pick: 'New session', primary: 'New session in primary', task: 'New task' };
  const id = $props.id();
  const defaultTransport = createWsLauncherTransport();
  let harness = $state<SessionHarness>();
  function startSession(path: string) {
    open = false;
    return harness ? actions.startSessionInWorkspace(path, harness) : actions.startSessionInWorkspace(path);
  }
  const controller = createLauncherSearch({
    getContext: launcherContext,
    transport: { search: (params) => (transport ?? defaultTransport).search(params) },
    getCommands: () => getCommands?.() ?? getDefaultLauncherCommands({ ...actions, startSessionInWorkspace: startSession }),
    debounceMs: untrack(() => debounceMs),
    onChange(next) {
      snapshot = next;
    },
  });
  let snapshot = $state.raw<LauncherSnapshot>(controller.snapshot);
  let mode = $state<LauncherMode>('global');
  let open = $state(false);
  let query = $state('');
  let archived = $state(false);
  let cursor = $state(0);
  let previous = $state.raw<{ query: string; archived: boolean; selected: number }>();
  let workspace = $state.raw<WorkspaceHit>();
  let overlay = $state.raw<Extract<RotationLaunch, { view: 'create' }> | { view: 'cleanup'; primary: string; ids: string[] }>();
  let error = $state('');
  let operation = $state<symbol>();
  const busy = $derived(operation !== undefined);
  let closeButton: HTMLButtonElement | undefined = $state();
  let input: HTMLInputElement | undefined = $state();
  let list: HTMLDivElement | undefined = $state();
  const apps = $derived(open && serverCapabilities.apps && snapshot.query.category === 'all' ? matchingApps(appsStore.apps, snapshot.query.term) : []);
  const hits = $derived(launcherResults(snapshot, mode, apps, connection.managers, [...conversations.agents, ...conversations.teams]));
  // Arrow presses during a search wrap against the incoming list, not the loading state.
  const selected = $derived(hits.length ? ((cursor % hits.length) + hits.length) % hits.length : 0);
  const global = $derived(mode === 'global');
  const canChooseAction = $derived(global || mode === 'pick');
  const title = $derived(workspace?.title ?? titles[mode]);

  onDestroy(() => controller.dispose());
  onMount(() => onRotationLauncherRequest(launch));
  onMount(() =>
    connection.onEvent((event) => {
      if (!open || event.type !== 'workspaces_changed' || !event.remoteManagersChanged) return;
      if (workspace?.kind === 'manager') workspace = undefined;
      controller.open(query, mode, archived);
    }),
  );
  createHotkey(
    'Mod+K',
    () => {
      if (overlay) return;
      if (open) close();
      else launch({ view: 'global' });
    },
    { ignoreInputs: false },
  );

  function launcherContext(): Array<LauncherContextRow> {
    const current = sessionRegistry.viewed;
    const { rows, archives } = rotation.snapshot;
    const retiring = new Set(archives.flatMap((archive) => archive.sessionIds));
    const context: Array<LauncherContextRow> = [];
    if (current) context.push({ workspacePath: current.workspacePath, sessionId: current.sessionId, phase: 'current', since: 0 });
    for (const { sessionId, workspacePath, phase, park, since } of rows) {
      if (sessionId === current?.sessionId || !sessionRegistry.isActiveSession(sessionId)) continue;
      context.push({ sessionId, workspacePath, phase: park || retiring.has(sessionId) ? 'parked' : phase, since });
    }
    return context;
  }

  function sessionColor(session: LauncherSessionHit) {
    const row = rotation.snapshot.rows.find((entry) => entry.sessionId === session.sessionId);
    const phase = row?.park ? 'parked' : (row?.phase ?? session.open?.phase ?? session.phase);
    return !session.archived && !session.taskArchived && phase && phase !== 'current' ? groupColor[phase] : 'text-muted-foreground';
  }

  function launch(target: RotationLaunch) {
    operation = undefined;
    error = '';
    if (!open && !overlay) {
      const current = sessionRegistry.viewed?.harnessId;
      harness = serverCapabilities.harnesses.find((choice) => choice.id === current);
    }
    if (target.view === 'create') {
      overlay = target;
      return;
    }
    previous = open && global && target.view !== 'global' ? { query, archived, selected } : undefined;
    mode = target.view;
    open = true;
    query = '';
    archived = false;
    cursor = 0;
    workspace = undefined;
    controller.open(query, mode);
    if (global && serverCapabilities.apps) void appsStore.ensureLoaded();
    void focusSearch();
  }

  function close() {
    open = false;
    operation = undefined;
    overlay = undefined;
    workspace = undefined;
    previous = undefined;
    controller.reset();
  }

  async function focusSearch() {
    await tick();
    if (isMobileViewport()) {
      closeButton?.focus({ preventScroll: true });
      return;
    }
    input?.focus();
    input?.setSelectionRange(query.length, query.length);
  }

  function back() {
    error = '';
    if (workspace) workspace = undefined;
    else if (previous) {
      ({ query, archived, selected: cursor } = previous);
      previous = undefined;
      mode = 'global';
      controller.open(query, mode, archived);
    } else return close();
    void focusSearch();
  }

  function search(value: string) {
    query = value;
    cursor = 0;
    error = '';
    if (list) list.scrollTop = 0;
    controller.setQuery(query);
  }

  function narrow(prefix: string) {
    search(prefix + snapshot.query.term);
    input?.focus();
  }

  function toggleArchive() {
    archived = !archived;
    cursor = 0;
    error = '';
    controller.open(query, mode, archived);
    void focusSearch();
  }

  async function perform(run: () => void | Promise<void>) {
    if (busy) return;
    const token = Symbol();
    operation = token;
    error = '';
    try {
      await run();
      if (operation === token) close();
    } catch (reason) {
      if (operation !== token) return;
      open = true;
      error = reason instanceof Error ? reason.message : 'Launcher action failed.';
      if (!workspace) void focusSearch();
    } finally {
      if (operation === token) operation = undefined;
    }
  }

  function start(path: string) {
    void perform(() => startSession(path));
  }

  function activate(hit: LauncherHit, index: number) {
    if (busy) return;
    cursor = index;
    switch (hit.kind) {
      case 'manager':
        start(hit.manager.managerRoot);
        break;
      case 'primary':
        if (mode === 'task') launch({ view: 'create', primary: hit.workspace.path });
        else start(hit.workspace.path);
        break;
      case 'task':
        start(hit.task.path);
        break;
      case 'conversation':
        void perform(() => openConversation(hit.entry));
        break;
      case 'session':
        void perform(() => actions.openSession(hit.session));
        break;
      case 'command':
        void perform(() => hit.command.run());
        break;
      case 'archived':
        showWorkspaces({ kind: 'task', primary: hit.task.primary, id: hit.task.id });
        close();
        break;
      case 'app':
        window.open(hit.app.url, '_blank', 'noopener,noreferrer');
        close();
        break;
    }
  }

  function showActions(hit: WorkspaceHit, index: number) {
    if (busy) return;
    error = '';
    cursor = index;
    workspace = hit;
  }

  $effect(() => {
    if (list && hits[selected] && !snapshot.loading) list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  });

  function navigate(event: KeyboardEvent) {
    if (busy || event.isComposing || event.defaultPrevented || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    const hit = hits[selected];
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (snapshot.loading || hits.length) cursor = (snapshot.loading ? cursor : selected) + (event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Enter') {
      if (hit && !snapshot.loading && !event.repeat) activate(hit, selected);
    } else if (
      event.key === 'ArrowRight' &&
      canChooseAction &&
      (selected > 0 || input?.selectionStart === query.length) &&
      (hit?.kind === 'primary' || hit?.kind === 'task' || hit?.kind === 'manager')
    ) {
      showActions(hit, selected);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }
</script>

<Dialog.Root
  open={open && !overlay}
  onOpenChange={(value) => {
    if (!value) close();
  }}
>
  <Dialog.Content
    showCloseButton={false}
    class="bg-popover text-popover-foreground flex h-[min(60dvh,34rem)] flex-col gap-0 overflow-hidden p-0 max-md:top-auto max-md:bottom-0 max-md:h-[min(70dvh,38rem)] max-md:max-h-[92dvh] max-md:max-w-full max-md:translate-y-0 max-md:rounded-b-none max-md:pb-[env(safe-area-inset-bottom)] sm:max-w-lg"
    onCloseAutoFocus={(event) => {
      if (busy) event.preventDefault();
    }}
    onOpenAutoFocus={(event) => {
      event.preventDefault();
      if (!workspace) void focusSearch();
    }}
    onEscapeKeydown={(event) => {
      event.preventDefault();
      back();
    }}
  >
    <header class="flex shrink-0 items-center gap-2 border-b px-2 py-1 {global && !workspace ? 'md:sr-only' : ''}">
      {#if workspace || previous}
        <button type="button" class="hover:bg-accent grid size-9 shrink-0 place-items-center rounded-lg max-md:size-11" aria-label="Back" onclick={back}>
          <ArrowLeft class="size-4" />
        </button>
      {/if}
      <Dialog.Title class="min-w-0 flex-1 truncate px-1.5 text-base">{title}</Dialog.Title>
      <button
        type="button"
        class="hover:bg-accent grid size-9 shrink-0 place-items-center rounded-lg max-md:size-11 {global && !workspace ? 'md:hidden' : ''}"
        bind:this={closeButton}
        aria-label="Close"
        onclick={close}
      >
        <X class="size-4" />
      </button>
    </header>
    <Dialog.Description class="sr-only">
      {workspace ? 'Choose a workspace action' : global ? 'Search workspaces, agents, teams, sessions, or commands' : 'Choose a workspace'}
    </Dialog.Description>
    {#if error || busy}
      <div role={error ? 'alert' : 'status'} class="shrink-0 border-b px-3 py-2 text-xs {error ? 'text-destructive' : 'text-muted-foreground'}">{error || 'Working…'}</div>
    {/if}
    {#if workspace}
      <WorkspaceActions
        hit={workspace}
        onBack={back}
        onStart={start}
        onCleanup={(primary, task) => {
          overlay = { view: 'cleanup', primary, ids: [task] };
        }}
        {perform}
      />
    {:else}
      <div class="flex shrink-0 items-center gap-2 border-b px-3">
        <Search class="text-muted-foreground size-4 shrink-0" />
        <input
          bind:this={input}
          value={query}
          oninput={(event) => search(event.currentTarget.value)}
          onkeydown={navigate}
          placeholder={global ? 'Search workspaces, agents, teams, sessions, or commands…' : 'Choose a workspace…'}
          role="combobox"
          aria-label={global ? 'Search workspaces, agents, teams, sessions, or commands' : 'Search workspaces'}
          aria-expanded="true"
          aria-controls={id}
          aria-autocomplete="list"
          aria-activedescendant={hits[selected] && !snapshot.loading ? `${id}-${selected}` : undefined}
          readonly={busy}
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          class="placeholder:text-muted-foreground h-11 min-w-0 flex-1 bg-transparent text-sm outline-none max-md:text-base"
        />
      </div>
      {#if snapshot.error}
        <div role="alert" class="text-destructive flex items-center justify-between gap-2 border-b px-3 py-2 text-xs">
          {snapshot.error}<button type="button" class="underline" onclick={() => controller.open(query, mode, archived)}>Retry</button>
        </div>
      {/if}
      {#if snapshot.loading || (!snapshot.error && !hits.length)}
        <div role="status" class="text-muted-foreground px-3 py-4 text-center text-sm">{snapshot.loading ? 'Searching…' : 'No matching results.'}</div>
      {/if}
      <div
        bind:this={list}
        {id}
        role="listbox"
        aria-label="Results"
        aria-busy={snapshot.loading}
        class="min-h-0 flex-1 [scrollbar-width:thin] [scrollbar-gutter:stable] overflow-y-auto overscroll-contain p-1.5"
      >
        {#each hits as hit, i (hit.key)}
          {#if hit.heading !== hits[i - 1]?.heading}
            <div class="text-muted-foreground mx-2 my-1.5 text-xs font-medium">{hit.heading}</div>
          {/if}
          {@const active = i === selected && !snapshot.loading}
          <div class="hover:bg-accent flex items-center rounded-lg {active ? 'bg-accent text-accent-foreground' : ''}">
            <button
              id="{id}-{i}"
              type="button"
              role="option"
              aria-selected={active}
              tabindex="-1"
              class="flex min-h-9 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm max-md:min-h-11 [&_svg]:size-4 [&_svg]:shrink-0"
              onclick={() => activate(hit, i)}
            >
              {#if hit.kind === 'session'}
                {@const color = sessionColor(hit.session)}
                {#if hit.session.taskId}
                  <Layers class={color} />
                {:else}
                  <WorkspaceNatureIcon kind={hit.session.workspace ? workspaceIconKind(hit.session.workspace) : 'repository'} class={color} />
                {/if}
              {:else if hit.kind === 'conversation'}
                {#if 'members' in hit.entry}<Users class="text-muted-foreground" />
                {:else if hit.entry.workspacePath === connection.managerRoot}<Sparkles class="text-muted-foreground" />
                {:else}<WorkspaceNatureIcon kind="agent" class="text-muted-foreground" />{/if}
              {:else if hit.kind === 'manager'}<Sparkles class="text-muted-foreground" />
              {:else if hit.kind === 'primary'}<WorkspaceNatureIcon kind={workspaceIconKind(hit.workspace)} class="text-muted-foreground" />
              {:else if hit.kind === 'task'}<Layers class="text-muted-foreground" />
              {:else if hit.kind === 'archived'}<Archive class="text-muted-foreground" />
              {:else if hit.kind === 'app'}<Grid class="text-muted-foreground" />
              {:else}<Terminal class="text-muted-foreground" />{/if}
              <span class="min-w-0 flex-1">
                <span class="flex items-baseline gap-2">
                  <span class="truncate">{hit.title}</span>
                  {#if hit.hint}<span class="text-muted-foreground ml-auto shrink-0 text-xs">{hit.hint}</span>{/if}
                </span>
                {#if hit.detail}
                  <span class="text-muted-foreground flex items-baseline gap-2 text-xs">
                    <span class="truncate" title={hit.kind === 'task' ? hit.task.primary : hit.detail}>{hit.detail}</span>
                    {#if hit.kind === 'session' && hit.session.open?.otherUsers.length}
                      {@const names = hit.session.open.otherUsers.join(', ')}
                      <span class="ml-auto max-w-1/2 shrink-0 truncate" title="Open by {names}"><span class="sr-only">Open by </span>{names}</span>
                    {/if}
                  </span>
                {/if}
              </span>
              {#if hit.kind === 'command' && hit.command.shortcut}<span class="text-muted-foreground text-xs">
                  {formatForDisplay(hit.command.shortcut as RegisterableHotkey)}
                </span>{/if}
            </button>
            {#if canChooseAction && (hit.kind === 'primary' || hit.kind === 'task' || hit.kind === 'manager')}
              <button
                type="button"
                class="text-muted-foreground hover:text-foreground flex min-h-9 items-center gap-0.5 rounded-lg px-2 text-xs max-md:min-h-11"
                aria-label="Actions for {hit.title}"
                onclick={() => showActions(hit, i)}
              >
                Actions <ChevronRight class="size-3.5" />
              </button>
            {/if}
          </div>
        {/each}
      </div>
      {#if global}
        <footer class="text-muted-foreground flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 border-t px-3 py-1.5 text-xs">
          <span class="max-md:hidden"><kbd>↑ ↓</kbd> select <kbd>↵</kbd> open <kbd>→</kbd> actions</span>
          <span class="flex gap-2">
            <button type="button" class="hover:text-foreground max-md:min-h-10" disabled={busy} onclick={() => narrow('#')}># workspaces</button>
            <button type="button" class="hover:text-foreground max-md:min-h-10" disabled={busy} onclick={() => narrow('@')}>@ sessions</button>
            <button type="button" class="hover:text-foreground max-md:min-h-10" disabled={busy} onclick={() => narrow('>')}>&gt; commands</button>
          </span>
          <button type="button" class="text-foreground ml-auto min-h-7 hover:underline max-md:min-h-10" aria-pressed={archived} disabled={busy} onclick={toggleArchive}>
            {archived ? 'Hide archived' : 'Include archived'}
          </button>
        </footer>
      {/if}
    {/if}
    {#if mode !== 'task'}
      <HarnessPicker compact bind:harness disabled={busy} />
    {/if}
  </Dialog.Content>
</Dialog.Root>

{#if overlay?.view === 'create'}
  {#key overlay}
    <TaskSetupDialog
      bind:harness
      primary={overlay.primary}
      stack={overlay.stack}
      onClose={close}
      onBack={open
        ? () => {
            overlay = undefined;
          }
        : undefined}
    />
  {/key}
{:else if overlay?.view === 'cleanup'}
  <TaskCleanup primary={overlay.primary} ids={overlay.ids} onClose={close} />
{/if}

<style>
  kbd {
    background: var(--muted);
    border-radius: 4px;
    padding: 2px 4px;
  }
</style>
