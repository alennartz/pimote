<script lang="ts">
  import { getAbortSignal, onMount, tick, untrack } from 'svelte';
  import type { TaskIndex, TaskIndexRequest, TaskRequest, TaskResult, TaskSession, TaskState, TaskWorkspace } from '@pimote/shared';
  import ListFilter from '@lucide/svelte/icons/list-filter';
  import Plus from '@lucide/svelte/icons/plus';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import X from '@lucide/svelte/icons/x';
  import { Button } from '#lib/components/ui/button/index.js';
  import ActionMenu from '#lib/home/ActionMenu.svelte';
  import { showHome, type HomeTarget } from '#lib/home/navigation.svelte.js';
  import { openUsersLabel } from '#lib/home/open-users.js';
  import { launchWorkspace } from '#lib/launcher/rotation-launcher.js';
  import { isSessionOpenCancelledResponse } from '#lib/session-open-response.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openExistingSession, openNewSession, sessionRegistry, switchToSession } from '#lib/stores/session-registry.svelte.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { taskWorkspace } from '#lib/task-workspaces.js';
  import CheckoutForm from './CheckoutForm.svelte';
  import TaskCleanup from './TaskCleanup.svelte';
  import TaskDialog from './TaskDialog.svelte';
  import TaskRow from './TaskRow.svelte';
  import { keepTaskOrder, previewLength, readTaskIndex } from './task-index.js';

  let {
    search = '',
    target,
    onHandled,
    onSearchState,
  }: {
    search?: string;
    target?: HomeTarget;
    onHandled?: () => void;
    onSearchState?: (state: { loading: boolean; count: number }) => void;
  } = $props();

  type Details = NonNullable<TaskResult['tasks']>[number];
  type Dialog =
    | { view: 'cleanup'; primary: string; ids: string[] }
    | { view: 'checkout'; task: TaskWorkspace; member?: string; openUsers?: string[] }
    | { view: 'preview'; task: TaskWorkspace; sessionId: string };

  const createStyle = 'relative h-[33px] rounded-[6px] px-3 text-[13px] leading-[18px] max-md:h-[35px] max-md:after:absolute max-md:after:inset-x-0 max-md:after:-inset-y-[5px]';
  const labels = { active: 'Active', ready: 'Cleanup', archived: 'Archived' };
  const empty = {
    active: 'No active tasks. Start a task to work in an isolated checkout.',
    ready: 'No tasks ready for cleanup. Choose “Mark ready for cleanup” from a task’s … menu.',
    archived: 'No archived tasks.',
  };
  let tab = $state<TaskState>('active');
  const tabs = $derived<TaskState[]>(tab === 'archived' ? ['active', 'ready', 'archived'] : ['active', 'ready']);
  let primary = $state<string>();
  let all = $state(false);
  let focused = $state.raw<TaskWorkspace>();
  let found = $state.raw<TaskWorkspace>();
  let allMatches = $state(false);
  let index = $state.raw<TaskIndex>();
  let loading = $state(true);
  let listError = $state('');
  let revision = $state(0);
  let detail = $state.raw<Details>();
  let detailError = $state('');
  let busy = $state(false);
  let error = $state('');
  let report = $state<string[]>([]);
  let dialog = $state.raw<Dialog>();
  let reveal = $state<string>();
  let section = $state<HTMLElement>();
  const connected = $derived(connection.status === 'connected');
  const query = $derived(search.trim());
  const cleanup = $derived(!query && tab === 'ready');
  const expanded = $derived(query ? found : focused);
  const selected = $derived(dialog?.view === 'preview' ? dialog.task : expanded);
  const includeArchived = $derived(workspaceStore.showArchived || (query ? tab === 'archived' : !!primary));
  const request = $derived<TaskIndexRequest>(query ? { op: 'index', tab: 'all', query, includeArchived } : { op: 'index', tab, primary, includeArchived });
  const full = $derived(query ? allMatches : all || cleanup);
  const rows = $derived(index?.rows ?? []);
  const visible = $derived(full || query ? rows : rows.slice(0, previewLength));
  const groups = $derived(cleanup ? Map.groupBy(visible, (task) => task.primary) : new Map([['', visible]]));
  const names = $derived(new Map(index?.primaries.map((p) => [p.path, p.name])));
  const filters = $derived([
    { label: 'Archived tasks', run: () => selectTab('archived', primary) },
    { label: 'All workspaces', run: () => selectTab(tab) },
    ...(index?.primaries ?? []).map(({ path, name }) => ({ label: name, detail: path, run: () => selectTab(tab, path) })),
  ]);

  $effect(() => {
    void query;
    found = undefined;
    allMatches = false;
  });

  $effect(() => {
    void request;
    index = undefined;
    listError = '';
  });

  $effect(() => {
    void revision;
    if (!connected) return;
    const signal = getAbortSignal();
    const previous = untrack(() => (expanded ? index : undefined));
    loading = true;
    listError = '';
    void readTaskIndex(request, full, signal)
      .then((result) => {
        if (signal.aborted) return;
        index = keepTaskOrder(result, previous);
        loading = false;
      })
      .catch((reason: unknown) => {
        if (signal.aborted) return;
        listError = reason instanceof Error ? reason.message : 'Could not load tasks.';
        loading = false;
      });
  });

  $effect(() => {
    const state = { loading: loading || !connected, count: index?.total ?? 0 };
    untrack(() => onSearchState?.(state));
  });

  $effect(() => {
    void revision;
    const task = selected;
    if (!connected || !task) return;
    const signal = getAbortSignal();
    detailError = '';
    if (untrack(() => detail?.id) !== task.id) detail = undefined;
    void taskDetails(task)
      .then((result) => {
        if (!signal.aborted) detail = result;
      })
      .catch((reason: unknown) => {
        if (signal.aborted) return;
        detail = undefined;
        detailError = reason instanceof Error ? reason.message : 'Could not load sessions.';
      });
  });

  async function taskDetails({ primary, id }: Pick<TaskWorkspace, 'primary' | 'id'>) {
    const { tasks } = await taskWorkspace({ op: 'list', primary, id });
    const task = tasks?.find((item) => item.id === id);
    if (!task) throw new Error('This task is no longer available.');
    return task;
  }

  onMount(() => {
    let refresh: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = connection.onEvent((event) => {
      if (refresh) return;
      if (
        event.type !== 'workspaces_changed' &&
        event.type !== 'session_opened' &&
        event.type !== 'session_replaced' &&
        event.type !== 'session_renamed' &&
        event.type !== 'session_deleted' &&
        event.type !== 'session_archived' &&
        event.type !== 'session_state_changed'
      )
        return;
      if ('workspacePath' in event && !query && !rows.some((task) => task.path === event.workspacePath)) return;
      refresh = setTimeout(() => {
        revision++;
        refresh = undefined;
      }, 120);
    });
    return () => {
      unsubscribe();
      clearTimeout(refresh);
    };
  });

  $effect(() => {
    if (target?.kind === 'tasks') {
      selectTab('active', target.primary);
      all = true;
      void tick().then(() => {
        section?.focus({ preventScroll: true });
        section?.scrollIntoView({ block: 'start' });
      });
      onHandled?.();
      return;
    }
    if (target?.kind !== 'task' || !connected) {
      reveal = undefined;
      return;
    }
    const signal = getAbortSignal();
    const destination = target;
    void taskDetails(destination)
      .then((task) => {
        if (signal.aborted) return;
        selectTab(task.state === 'archived' ? 'archived' : 'active', task.primary);
        focused = task;
        all = true;
        reveal = task.id;
      })
      .catch((reason: unknown) => {
        if (signal.aborted) return;
        error = reason instanceof Error ? reason.message : 'Could not find this task.';
        onHandled?.();
      });
  });

  $effect(() => {
    if (!reveal || loading || !connected || target?.kind !== 'task' || target.id !== reveal) return;
    const id = reveal;
    const signal = getAbortSignal();
    void tick().then(() => {
      if (signal.aborted) return;
      const button = Array.from(section?.querySelectorAll<HTMLButtonElement>('[data-task-id]') ?? []).find((item) => item.dataset.taskId === id);
      if (button) button.scrollIntoView({ block: 'center' });
      else if (!listError) error = 'This task is no longer available.';
      reveal = undefined;
      onHandled?.();
    });
  });

  function selectTab(next: TaskState, path?: string) {
    tab = next;
    primary = path;
    all = false;
    focused = undefined;
    report = [];
    error = '';
  }

  function closeDialog() {
    dialog = undefined;
    error = '';
  }

  function cleanupTasks(path: string, ids: string[]) {
    error = '';
    dialog = { view: 'cleanup', primary: path, ids };
  }

  async function perform(operation: () => Promise<void>) {
    if (busy || !connected) return;
    busy = true;
    error = '';
    report = [];
    try {
      await operation();
    } catch (reason) {
      error = reason instanceof Error ? reason.message : 'Task action failed.';
    } finally {
      busy = false;
    }
  }

  function update(request: Extract<TaskRequest, { op: 'ready' | 'reopen' | 'restore' | 'isolate' }>) {
    void perform(async () => {
      const { task } = await taskWorkspace(request);
      if (!task) throw new Error('The updated task was not returned.');
      closeDialog();
      if (request.op === 'restore' || request.op === 'isolate') {
        if (query) found = task;
        else {
          tab = 'active';
          focused = task;
          all = true;
        }
      } else {
        report = [request.op === 'ready' ? 'Ready for cleanup. No files removed.' : 'Ready mark removed.'];
      }
      revision++;
    });
  }

  function start(task: TaskWorkspace, session?: TaskSession, resume = false) {
    if (session && !resume && (task.state === 'archived' || session.archived)) {
      error = '';
      dialog = { view: 'preview', task, sessionId: session.id };
      return;
    }
    void perform(async () => {
      if (session) {
        if (session.archived) {
          const response = await connection.send({ type: 'archive_session', workspacePath: task.path, sessionIds: [session.id], archived: false });
          if (!response.success) throw new Error(response.error ?? 'Could not unarchive this session.');
          revision++;
        }
        if (sessionRegistry.isActiveSession(session.id)) switchToSession(session.id);
        else if (!(await openExistingSession(session.id, task.path, { switchTo: true }))) throw new Error('Could not resume this session.');
      } else {
        const response = await openNewSession(task.path);
        if (isSessionOpenCancelledResponse(response)) return;
        if (!response.success) throw new Error(response.error ?? 'Could not start a session.');
      }
      closeDialog();
    });
  }
</script>

{#if !query || !connected || loading || listError || error || index?.total}
  <section tabindex="-1" aria-label="Tasks" bind:this={section} class="@container min-w-0 text-sm">
    <fieldset disabled={!connected || busy} class="min-w-0" aria-busy={busy}>
      {#if query}
        <h2 class="mb-2 text-lg font-semibold tracking-tight">Tasks <span class="text-muted-foreground text-[13px] font-normal">{index?.total ?? ''}</span></h2>
      {:else}
        <div class="flex items-center justify-between gap-2">
          <h1 class="text-2xl font-semibold tracking-tight">Tasks</h1>
          {#if index && !index.primaries.length && !rows.length}
            <Button class={createStyle} onclick={() => showHome({ kind: 'workspace' })}><Plus class="size-3.5" />Create workspace</Button>
          {:else}
            <Button class={createStyle} onclick={() => launchWorkspace(primary ? { view: 'create', primary } : { view: 'task' })}><Plus class="size-3.5" />New task</Button>
          {/if}
        </div>
        <div class="mt-2 flex items-center gap-1 border-b @min-[410px]:gap-2 @min-[600px]:mt-3 @min-[600px]:gap-4">
          {#each tabs as state (state)}
            <button
              aria-pressed={tab === state}
              class="hover:bg-accent -mb-px flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-1 border-b-2 text-xs font-medium @min-[350px]:px-0.5 @min-[350px]:text-[13px] @min-[600px]:gap-2 @min-[600px]:px-1 @min-[600px]:text-sm {tab ===
              state
                ? 'border-primary text-primary'
                : 'text-muted-foreground border-transparent'}"
              onclick={() => selectTab(state, primary)}
            >
              {#if state === 'ready'}<Trash2 class="size-3.5 shrink-0" />{/if}
              {labels[state]} <span class="text-xs font-normal tabular-nums {tab === state ? '@max-[350px]:sr-only' : ''}">{index?.counts[state] ?? ''}</span>
            </button>
          {/each}
          <ActionMenu label="Filter by workspace" items={filters} class="ml-auto h-11 px-2 font-medium @max-[600px]:w-11">
            {#snippet trigger()}
              <ListFilter class="size-4 shrink-0" />
              <span class="max-w-40 truncate @max-[600px]:hidden">{primary ? (names.get(primary) ?? primary) : 'All workspaces'}</span>
            {/snippet}
          </ActionMenu>
        </div>
        {#if primary}
          <Button class="my-2 max-w-full" variant="secondary" aria-label="Clear workspace filter" title={primary} onclick={() => selectTab(tab)}>
            <span class="truncate">{names.get(primary) ?? primary}</span><X />
          </Button>
        {/if}
      {/if}

      {#if !connected}<p class="text-muted-foreground py-3" role="status">Waiting for connection…</p>
      {:else if listError}<p class="text-destructive py-2" role="alert">{listError} <Button variant="ghost" onclick={() => revision++}>Retry</Button></p>
      {:else if loading && !index}<p class="text-muted-foreground py-3" role="status">Loading tasks…</p>
      {:else if !query && !rows.length}
        <p class="text-muted-foreground border-b py-5">
          {#if !index?.primaries.length}
            Create a workspace to start a task, or <button class="text-primary hover:underline" onclick={() => showHome({ kind: 'manager' })}>ask Manager</button>.
          {:else}{empty[tab]}{/if}
        </p>
      {/if}
      {#if !dialog && error}<p class="text-destructive py-2" role="alert">{error}</p>{/if}
      {#if report.length}
        <div class="bg-primary/10 my-2 flex items-start gap-2 rounded-lg p-3">
          <div role="status" class="min-w-0 flex-1 wrap-anywhere">
            {#each report as line, i (i)}<p>{line}</p>{/each}
          </div>
          <Button variant="ghost" class="size-6" aria-label="Dismiss" onclick={() => (report = [])}><X /></Button>
        </div>
      {/if}

      {#each groups as [path, tasks] (path)}
        {#if cleanup && groups.size < visible.length}
          <div class="mt-4 flex min-h-9 items-center justify-between gap-2 border-b">
            <h3 class="truncate text-[13px] font-semibold" title={path}>{names.get(path) ?? path}</h3>
            {#if tasks.length > 1}
              <Button
                class="text-primary gap-1 px-2 text-[13px] max-md:h-11"
                variant="ghost"
                aria-label="Clean up all ready tasks in {names.get(path) ?? path}"
                onclick={() =>
                  cleanupTasks(
                    path,
                    tasks.map((task) => task.id),
                  )}
              >
                <Trash2 class="size-3.5" />Clean up all ({tasks.length})
              </Button>
            {/if}
          </div>
        {/if}
        {#each tasks as task (task.id)}
          <TaskRow
            {task}
            {cleanup}
            owner={names.get(task.primary) ?? task.primary.split('/').at(-1) ?? task.primary}
            expanded={expanded?.id === task.id}
            sessions={detail?.id === task.id ? detail.sessions : undefined}
            {detailError}
            toggle={() => {
              const next = expanded?.id === task.id ? undefined : task;
              if (query) found = next;
              else focused = next;
            }}
            onReady={() => update({ op: task.state === 'ready' ? 'reopen' : 'ready', id: task.id })}
            onCleanup={() => cleanupTasks(task.primary, [task.id])}
            onCheckout={(member) => {
              error = '';
              dialog = { view: 'checkout', task, member, openUsers: task.openUsers };
            }}
            onOpen={(session) => start(task, session)}
          />
        {/each}
      {/each}
      {#if !cleanup && index && index.total > (query ? 30 : previewLength)}
        <Button
          variant="ghost"
          class="text-primary mt-1 h-11"
          disabled={loading}
          onclick={() => {
            if (query) allMatches = !allMatches;
            else all = !all;
          }}
        >
          {full ? 'Show fewer' : `Show all ${index.total} tasks`}
        </Button>
      {/if}
    </fieldset>
  </section>
{/if}

{#if dialog?.view === 'cleanup'}
  <TaskCleanup
    primary={dialog.primary}
    ids={dialog.ids}
    onClose={closeDialog}
    onComplete={(messages) => {
      report = messages;
      revision++;
    }}
  />
{:else if dialog?.view === 'checkout'}
  <TaskDialog title={dialog.member ? `Isolate ${dialog.member}` : 'Restore task'} {busy} {error} onClose={closeDialog}>
    {#if dialog.member && dialog.openUsers?.length}
      <p class="text-status-reconnecting mb-2">Open: {openUsersLabel(dialog.openUsers)}. Close active sessions before creating a dedicated checkout.</p>
    {/if}
    <CheckoutForm task={dialog.task} member={dialog.member} submit={update} cancel={closeDialog} />
  </TaskDialog>
{:else if dialog?.view === 'preview'}
  {@const id = dialog.sessionId}
  {@const task = detail?.id === dialog.task.id ? detail : undefined}
  {@const session = task?.sessions.find((item) => item.id === id)}
  <TaskDialog title="Conversation preview" {busy} {error} onClose={closeDialog}>
    {#if detailError}<p role="alert">{detailError}</p>
    {:else if !task}<p role="status">Loading conversation…</p>
    {:else if !session}<p>This conversation is unavailable.</p>
    {:else}
      <h3 class="font-semibold">{session.name || session.id}</h3>
      <p class="text-muted-foreground">{task.name} · {task.state === 'archived' ? 'Archived workspace' : session.archived ? 'Archived session' : 'Conversation'} · Read only</p>
      {#await taskWorkspace({ op: 'transcript', id: task.id, sessionId: id })}
        <p class="my-4" role="status">Loading conversation…</p>
      {:then result}
        {#each result.transcript ?? [] as message, i (i)}
          <div class="my-3 rounded-xl p-3 whitespace-pre-wrap {message.role === 'user' ? 'bg-primary/10 ml-6' : 'bg-muted/50'}">
            <span class="text-muted-foreground mb-1 block text-xs font-medium">{message.role === 'user' ? 'User' : 'Assistant'}</span>{message.text}
          </div>
        {:else}<p class="my-4">No messages yet.</p>{/each}
      {:catch reason}<p class="text-destructive my-4" role="alert">{reason instanceof Error ? reason.message : 'Cannot read this conversation.'}</p>{/await}
      {#if task.state === 'archived'}
        <Button class="h-11" onclick={() => (dialog = { view: 'checkout', task })}><RotateCcw />Restore to continue</Button>
      {:else}
        <Button class="h-11" onclick={() => start(task, session, true)}>{session.archived ? 'Unarchive & resume' : 'Resume session'}</Button>
      {/if}
    {/if}
  </TaskDialog>
{/if}
