<script lang="ts">
  import { getAbortSignal, onMount, untrack } from 'svelte';
  import type { WorkspaceInfo, TaskRequest, TaskResult, TaskSession, TaskState, TaskWorkspace } from '@pimote/shared';
  import Archive from '@lucide/svelte/icons/archive';
  import ArchiveRestore from '@lucide/svelte/icons/archive-restore';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import GitFork from '@lucide/svelte/icons/git-fork';
  import Layers from '@lucide/svelte/icons/layers';
  import Link from '@lucide/svelte/icons/link';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import Plus from '@lucide/svelte/icons/plus';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import User from '@lucide/svelte/icons/user';
  import { Button } from '#lib/components/ui/button/index.js';
  import SessionItem from '#lib/components/SessionItem.svelte';
  import WorkspaceNatureIcon, { workspaceIconKind, workspaceKindLabels } from '#lib/components/WorkspaceNatureIcon.svelte';
  import { formatRelativeTime } from '#lib/format-relative-time.js';
  import { isSessionOpenCancelledResponse } from '#lib/session-open-response.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { openExistingSession, openNewSession, sessionRegistry, switchToSession } from '#lib/stores/session-registry.svelte.js';
  import { taskWorkspace } from '#lib/task-workspaces.js';
  import CheckoutForm from './CheckoutForm.svelte';
  import CreateTask from './CreateTask.svelte';
  import { shortRef } from './TaskPicker.svelte';

  type Task = NonNullable<TaskResult['tasks']>[number];
  type Page =
    | { view: 'home' }
    | { view: 'detail'; id: string }
    | { view: 'create'; stack?: string }
    | { view: 'checkout'; id: string; member?: string }
    | { view: 'preview'; id: string; sessionId: string }
    | { view: 'review'; tasks: Task[] };

  let {
    primary,
    setup,
    busy = $bindable(false),
    onSessionSelect,
  }: {
    primary: WorkspaceInfo | { path: string };
    setup?: { primary: string; stack?: string; back: () => void };
    busy: boolean;
    onSessionSelect: () => void;
  } = $props();
  const info = $derived('name' in primary ? primary : null);
  const title = $derived(info?.persona?.name ?? info?.name ?? primary.path.split('/').at(-1));
  const kind = $derived(info ? workspaceIconKind(info) : 'repository');
  const parentName = $derived(primary.path.split('/').at(-2));
  const supportsTasks = $derived(!info || info.taskCount !== undefined);
  const sessions = $derived(workspaceStore.sessions.get(primary.path) ?? []);
  let page = $state.raw<Page>(untrack(() => (setup && supportsTasks ? { view: 'create', stack: setup.primary === primary.path ? setup.stack : undefined } : { view: 'home' })));
  const launching = $derived(setup && page.view === 'create');
  let tab = $state<TaskState>('active');
  let tasks = $state.raw<Task[]>([]);
  let loading = $state(false);
  let revision = $state(0);
  let listError = $state('');
  let error = $state('');
  let report = $state<string[]>([]);
  let pane: HTMLDivElement;
  const selected = $derived('id' in page ? taskById(page.id) : undefined);
  const preview = $derived.by(() => {
    if (page.view !== 'preview') return;
    const { sessionId } = page;
    return selected?.sessions.find((s) => s.id === sessionId);
  });
  const active = $derived(tasks.filter((task) => task.state !== 'archived'));
  const ready = $derived(active.filter((task) => task.state === 'ready'));
  const archived = $derived(tasks.filter((task) => task.state === 'archived'));
  const groups = $derived({ active, ready, archived });
  const labels = { active: 'Active', ready: 'Ready', archived: 'Archived' };

  function taskById(id: string) {
    return tasks.find((task) => task.id === id);
  }

  $effect(() => {
    void revision;
    const signal = getAbortSignal();
    if (connection.status !== 'connected' || launching) return;
    const path = primary.path;
    untrack(() => void workspaceStore.loadSessions(path));
    if (!supportsTasks) return;
    loading = true;
    listError = '';
    void taskWorkspace({ op: 'list', primary: path })
      .then((result) => {
        if (signal.aborted) return;
        tasks = result.tasks ?? [];
        loading = false;
      })
      .catch((reason: unknown) => {
        if (signal.aborted) return;
        listError = reason instanceof Error ? reason.message : 'Could not load tasks.';
        loading = false;
      });
  });

  onMount(() =>
    connection.onEvent((event) => {
      if (busy || !supportsTasks || launching) return;
      if (event.type === 'workspaces_changed' && event.changed.some((row) => row.path === primary.path)) revision++;
      if (event.type === 'session_opened' || (event.type === 'session_state_changed' && event.liveStatus !== null)) {
        const path = event.type === 'session_opened' ? event.workspace.path : event.workspacePath;
        const task = tasks.find((item) => item.path === path);
        if (task && !loading && !task.sessions.some((s) => s.id === event.sessionId)) revision++;
      }
      if ((event.type === 'session_archived' || event.type === 'session_renamed' || event.type === 'session_deleted') && tasks.some((task) => task.path === event.workspacePath))
        revision++;
    }),
  );

  function navigate(next: Page) {
    page = next;
    error = '';
    report = [];
    pane.scrollTop = 0;
  }

  function home() {
    navigate({ view: 'home' });
  }

  function detail(task: TaskWorkspace) {
    navigate({ view: 'detail', id: task.id });
  }

  async function perform(operation: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      await operation();
    } catch (reason) {
      error = reason instanceof Error ? reason.message : 'Workspace action failed.';
      if (pane) pane.scrollTop = 0;
    } finally {
      busy = false;
    }
  }

  async function start(path: string, sessionId?: string) {
    if (sessionId) {
      if (sessionRegistry.isActiveSession(sessionId)) switchToSession(sessionId);
      else if (!(await openExistingSession(sessionId, path, { switchTo: true }))) throw new Error('Could not resume this session. Refresh to see available sessions.');
    } else {
      const response = await openNewSession(path);
      if (isSessionOpenCancelledResponse(response)) return;
      if (!response.success) throw new Error(response.error ?? 'Could not start a session.');
    }
    onSessionSelect();
  }

  function update(request: Extract<TaskRequest, { op: 'create' | 'restore' | 'isolate' | 'ready' | 'reopen' }>) {
    void perform(async () => {
      const { task } = await taskWorkspace(request);
      if (!task) throw new Error('The updated task was not returned.');
      tasks = [{ ...task, sessions: taskById(task.id)?.sessions ?? [] }, ...tasks.filter((item) => item.id !== task.id)];
      tab = 'active';
      detail(task);
      revision++;
      if (request.op === 'create') await start(task.path);
    });
  }

  function archive(batch: Task[]) {
    void perform(async () => {
      const { skipped = [] } = await taskWorkspace({ op: 'archive', primary: primary.path, ids: batch.map((task) => task.id) });
      tab = skipped.length ? 'ready' : 'archived';
      home();
      report = [`Archived ${batch.length - skipped.length}. ${skipped.length} skipped.`, ...skipped.map(({ id, reason }) => `${taskById(id)?.name ?? id}: ${reason}`)];
      revision++;
    });
  }

  function toggleSessionArchive(task: Task, session: TaskSession, resume = false) {
    void perform(async () => {
      const response = await connection.send({ type: 'archive_session', workspacePath: task.path, sessionIds: [session.id], archived: resume ? false : !session.archived });
      if (!response.success) throw new Error(response.error ?? 'Could not update this session.');
      revision++;
      if (resume) await start(task.path, session.id);
    });
  }
</script>

{#snippet summary(task: Task)}
  {@const members = task.checkouts.slice(1).filter((row) => row.mode !== 'persona')}
  <span class="text-muted-foreground mt-1 block text-sm font-normal">
    {#if task.basedOn}{`On ${taskById(task.basedOn)?.name ?? task.basedOn} · `}{/if}
    {#if task.state === 'archived'}Archived{:else if members.length}{members.filter((row) => row.mode === 'worktree').length} of {members.length} repo{members.length === 1
        ? ''
        : 's'} in worktrees{:else}Worktree{/if}
    {#if task.state === 'ready'}
      · <span class="text-status-connected font-medium">Ready to archive</span>{/if}
  </span>
{/snippet}

{#snippet conversations(task: Task, showNew = true)}
  <div class="bg-muted/30 px-2 py-1">
    {#each task.sessions as session (session.id)}
      {@const readOnly = task.state === 'archived' || session.archived}
      <div class="flex items-center">
        <button
          class="hover:bg-accent flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-2 text-left text-[15px] md:pl-10"
          onclick={() => (readOnly ? navigate({ view: 'preview', id: task.id, sessionId: session.id }) : perform(() => start(task.path, session.id)))}
        >
          <MessageSquare class="text-muted-foreground size-4 shrink-0" />
          <span class="min-w-0 flex-1">
            {session.name || `Session ${session.id.slice(0, 8)}`}
            {#if session.archived}<span class="text-muted-foreground ml-1 text-xs">Archived session</span>{/if}
          </span>
          {#if sessionRegistry.isActiveSession(session.id)}<span class="bg-status-connected size-2 shrink-0 rounded-full" title="Open"></span>{/if}
          <span class="text-muted-foreground shrink-0 text-sm">{readOnly ? 'Read' : formatRelativeTime(new Date(session.updatedAt).toISOString())}</span>
        </button>
        <Button
          variant="ghost"
          class="text-muted-foreground size-11"
          aria-label="{session.archived ? 'Unarchive' : 'Archive'} session {session.name}"
          title={session.archived ? 'Unarchive session' : 'Archive session'}
          onclick={() => toggleSessionArchive(task, session)}
        >
          {#if session.archived}<ArchiveRestore />{:else}<Archive />{/if}
        </Button>
      </div>
    {:else}
      <p class="text-muted-foreground p-2">No sessions yet.</p>
    {/each}
    {#if showNew && task.state !== 'archived'}
      <Button variant="ghost" class="text-primary h-11 w-full justify-start px-2 md:pl-10" aria-label="New session in {task.name}" onclick={() => perform(() => start(task.path))}>
        <Plus />New session
      </Button>
    {/if}
  </div>
{/snippet}

<div class="h-full overflow-y-auto overscroll-contain" bind:this={pane}>
  <fieldset
    class="mx-auto w-full max-w-4xl min-w-0 p-4 pb-[max(2rem,env(safe-area-inset-bottom))] [overflow-wrap:anywhere] md:px-10 md:py-8"
    disabled={busy || connection.status !== 'connected'}
    aria-busy={busy}
  >
    {#if page.view !== 'home'}
      {@const parent = selected && (page.view === 'checkout' || page.view === 'preview') ? selected : null}
      <Button class="text-muted-foreground mb-2 h-11 max-w-full pl-0" variant="ghost" onclick={() => (launching ? setup?.back() : parent ? detail(parent) : home())}>
        <ArrowLeft /><span class="truncate">{parent?.name ?? title}</span>
      </Button>
    {/if}
    {#if connection.status !== 'connected'}<p class="text-muted-foreground mb-3" role="status">Waiting for connection…</p>{/if}
    {#if error}<p role="alert" class="bg-destructive/10 text-destructive mb-4 rounded-lg p-3">{error}</p>{/if}
    {#if busy}<p role="status" class="text-muted-foreground mb-2">Working…</p>{/if}
    {#if page.view === 'home'}
      <div class="text-muted-foreground flex items-center gap-2">
        <span class="min-w-0 flex-1" title={primary.path}>
          {parentName ? `${parentName} / ` : ''}{workspaceKindLabels[kind]}
        </span>
        <Button variant="ghost" class="size-11" aria-label="Refresh workspace" onclick={() => revision++}><RefreshCw class={loading ? 'animate-spin' : ''} /></Button>
      </div>
      <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 class="flex min-w-0 items-center gap-2 text-2xl font-semibold tracking-tight md:text-3xl"><WorkspaceNatureIcon {kind} class="size-6 shrink-0" />{title}</h2>
        {#if supportsTasks}
          <Button class="h-11 px-4" onclick={() => navigate({ view: 'create' })}><Plus />New task</Button>
        {:else}
          <Button class="h-11" onclick={() => perform(() => start(primary.path))}><Plus />New session</Button>
        {/if}
      </div>
      {#if report.length}
        <div class="bg-primary/10 mb-4 space-y-1 rounded-xl p-4" role="status">
          {#each report as line, index (index)}<p>{line}</p>{/each}
        </div>
      {/if}
      {#if supportsTasks}
        <div class="mb-4 flex flex-wrap gap-x-4 border-b md:gap-x-6">
          {#each Object.entries(groups) as [state, rows] (state)}
            <button
              class="min-h-11 border-b-2 px-0.5 text-sm font-medium {state === tab
                ? 'border-primary text-primary'
                : 'text-muted-foreground hover:text-foreground border-transparent'}"
              aria-pressed={state === tab}
              onclick={() => (tab = state as TaskState)}
            >
              {`${labels[state as TaskState]} ${rows.length}`}
            </button>
          {/each}
        </div>
        {#if listError}<p class="text-destructive" role="alert">{listError}</p>{/if}
        {#if tab === 'ready' && ready.length}
          <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
            <span class="text-muted-foreground">Ready for review</span>
            <Button variant="outline" class="h-11" onclick={() => navigate({ view: 'review', tasks: ready })}><Archive />Archive all ready</Button>
          </div>
        {/if}
        {#each groups[tab] as task (task.id)}
          <div class="mb-3 divide-y overflow-hidden rounded-xl border">
            <button class="hover:bg-accent flex w-full items-center gap-3 p-3 text-left text-base font-semibold md:p-4" onclick={() => detail(task)}>
              {#if task.state === 'archived'}<Archive class="text-primary size-5 shrink-0" />{:else if task.basedOn}<GitFork class="text-primary size-5 shrink-0" />{:else}<Layers
                  class="text-primary size-5 shrink-0"
                />{/if}
              <span class="min-w-0 flex-1">{task.name}{@render summary(task)}</span>
              <ChevronRight class="size-5 shrink-0" />
            </button>
            {@render conversations(task)}
          </div>
        {:else}
          {#if !listError}<p class="text-muted-foreground">{loading ? 'Loading tasks…' : 'No tasks here.'}</p>{/if}
        {/each}
      {/if}
      {#if !supportsTasks || tab === 'active'}
        <h3 class="text-muted-foreground mt-6 mb-2 font-semibold">{supportsTasks ? 'Primary workspace' : 'Sessions'}</h3>
        <div class="divide-y overflow-hidden rounded-xl border">
          {#if supportsTasks}
            <div class="flex items-center gap-3 p-4">
              <Link class="size-5 shrink-0" />
              <div class="min-w-0 flex-1">
                <strong class="text-base font-semibold">{title}</strong>
                <p class="text-muted-foreground">Shared files{info?.repo?.branch ? ` · ${info.repo.branch}` : kind === 'hub' ? ' · All members linked' : ''}</p>
              </div>
            </div>
          {/if}
          <div class="p-1">
            {#each sessions as session (session.id)}
              <SessionItem {session} workspacePath={primary.path} {onSessionSelect} />
            {:else}
              <p class="text-muted-foreground p-2">No sessions yet.</p>
            {/each}
            {#if supportsTasks}
              <Button variant="ghost" class="text-primary h-11 w-full justify-start" aria-label="New session in {title}" onclick={() => perform(() => start(primary.path))}>
                <Plus />New session
              </Button>
            {/if}
          </div>
        </div>
      {/if}
    {:else if page.view === 'create'}
      <CreateTask primary={primary.path} tasks={launching ? rotation.snapshot.tasks.filter((task) => task.primary === primary.path) : active} stack={page.stack} create={update} />
      {#if launching}
        <div class="mt-6 border-t pt-4">
          <p class="text-muted-foreground mb-2 text-sm">No separate worktree needed?</p>
          <Button variant="outline" class="h-11 w-full" onclick={() => perform(() => start(primary.path))}><Plus />New session in primary workspace</Button>
        </div>
      {/if}
    {:else if page.view === 'review'}
      {@const batch = page.tasks}
      <h2 class="text-2xl font-semibold tracking-tight">Archive ready tasks</h2>
      <p class="bg-primary/10 my-4 rounded-xl p-4 text-base">
        Only dedicated checkouts will be removed. Conversations, commit IDs and shared files stay. Tasks with active sessions, uncommitted changes or unprotected commits will be
        skipped.
      </p>
      <div class="divide-y rounded-xl border">
        {#each batch as task (task.id)}
          <div class="p-4">
            <strong class="text-base font-semibold">{task.name}</strong>
            <p class="text-muted-foreground">
              Worktrees: {task.checkouts
                .filter((row) => row.mode === 'worktree')
                .map((row) => row.name)
                .join(', ')}
            </p>
          </div>
        {/each}
      </div>
      <div class="mt-5 flex flex-wrap justify-end gap-2">
        <Button variant="ghost" class="h-11" onclick={home}>Cancel</Button>
        <Button class="h-11" onclick={() => archive(batch)}><Archive />Archive {batch.length} task{batch.length === 1 ? '' : 's'}</Button>
      </div>
    {:else if !selected}
      <p class="text-muted-foreground">This task is no longer available.</p>
    {:else if page.view === 'checkout'}
      {@const task = selected}
      <CheckoutForm {task} member={page.member} submit={update} cancel={() => detail(task)} />
    {:else if page.view === 'preview' && !preview}
      <p class="text-muted-foreground">This conversation is unavailable.</p>
    {:else if page.view === 'preview' && preview}
      {@const task = selected}
      {@const session = preview}
      <p class="text-muted-foreground">{title} / {task.name}</p>
      <h2 class="mt-2 text-2xl font-semibold tracking-tight">{session.name}</h2>
      <p class="text-muted-foreground mt-2">{task.state === 'archived' ? 'Archived workspace' : session.archived ? 'Archived session' : 'Conversation'} · Read only</p>
      {#await taskWorkspace({ op: 'transcript', id: task.id, sessionId: session.id })}
        <p class="my-4" role="status">Loading conversation…</p>
      {:then result}
        {#each result.transcript ?? [] as message, index (index)}
          <div class="my-4 rounded-xl p-4 text-base whitespace-pre-wrap {message.role === 'user' ? 'bg-primary/10 ml-6' : 'bg-muted/50'}">
            <span class="text-muted-foreground mb-1 block text-xs font-medium">{message.role === 'user' ? 'User' : 'Assistant'}</span>{message.text}
          </div>
        {:else}<p class="my-4">No messages yet.</p>{/each}
      {:catch reason}<p class="text-destructive my-4" role="alert">{reason instanceof Error ? reason.message : 'Cannot read this conversation.'}</p>{/await}
      {#if task.state === 'archived'}
        <Button class="h-11" onclick={() => navigate({ view: 'checkout', id: task.id })}><RotateCcw />Restore to continue</Button>
      {:else if session.archived}
        <Button class="h-11" onclick={() => toggleSessionArchive(task, session, true)}>Unarchive & resume</Button>
      {:else}
        <Button class="h-11" onclick={() => perform(() => start(task.path, session.id))}>Resume session</Button>
      {/if}
    {:else}
      {@const task = selected}
      {@const old = task.state === 'archived'}
      {@const base = task.basedOn ? taskById(task.basedOn) : null}
      <div class="flex flex-wrap items-center justify-between gap-4">
        <div class="min-w-0">
          <h2 class="text-2xl font-semibold tracking-tight md:text-3xl">{task.name}</h2>
          {@render summary(task)}
        </div>
        <div class="flex flex-wrap gap-2">
          {#if old}
            <Button class="h-11" onclick={() => navigate({ view: 'checkout', id: task.id })}><RotateCcw />Restore workspace</Button>
          {:else if task.state === 'ready'}
            <Button variant="outline" class="h-11" onclick={() => update({ op: 'reopen', id: task.id })}>Undo ready</Button>
            <Button class="h-11" onclick={() => navigate({ view: 'review', tasks: [task] })}><Archive />Review cleanup</Button>
          {:else}
            <Button variant="outline" class="h-11" onclick={() => navigate({ view: 'create', stack: task.id })}><GitFork />Stack task</Button>
            <Button class="h-11" onclick={() => perform(() => start(task.path))}><Plus />New session</Button>
          {/if}
        </div>
      </div>
      {#if old}<p class="bg-primary/10 my-4 rounded-xl p-4">Conversations are available without restoring any files.</p>{/if}
      {#if base}<Button class="text-primary mt-2 h-auto min-h-11 max-w-full whitespace-normal" variant="ghost" onclick={() => detail(base)}>
          <GitBranch />Based on {base.name}
        </Button>{/if}
      <h3 class="text-muted-foreground mt-6 mb-2 font-semibold">Sessions</h3>
      <div class="overflow-hidden rounded-xl border">{@render conversations(task, task.state === 'ready')}</div>
      <h3 class="text-muted-foreground mt-6 mb-2 font-semibold">{old ? 'At archive' : 'Checkouts'}</h3>
      <div class="divide-y rounded-xl border">
        {#each task.checkouts as row (row.name)}
          <div class="flex flex-wrap items-center gap-3 p-4">
            {#if row.mode === 'persona'}<User class="size-5" />{:else if row.mode === 'shared'}<Link class="size-5" />{:else}<GitBranch class="size-5" />{/if}
            <div class="min-w-0 flex-1">
              <strong class="text-base font-semibold">{row.name}</strong>
              <p class="text-muted-foreground">
                {#if row.mode === 'worktree'}
                  {#if old && row.finalCommit}Final commit · <code title={row.finalCommit}>{shortRef(row.finalCommit)}</code>
                  {:else}Worktree · Detached from {row.startBranch || shortRef(row.startCommit ?? '')}{/if}
                  {#if row.landedCommit}<span class="block">Landed commit · <code title={row.landedCommit}>{shortRef(row.landedCommit)}</code></span>{/if}
                {:else}Shared · {row.mode === 'persona' ? 'Persona' : 'Primary checkout'}{/if}
              </p>
            </div>
            {#if !old && row.mode === 'shared'}
              <Button variant="outline" class="h-11" onclick={() => navigate({ view: 'checkout', id: task.id, member: row.name })}>Create worktree</Button>
            {/if}
          </div>
        {/each}
      </div>
      {#if task.state === 'active'}
        <Button variant="outline" class="mt-6 h-11" onclick={() => update({ op: 'ready', id: task.id })}>Mark ready to archive</Button>
      {/if}
    {/if}
  </fieldset>
</div>
