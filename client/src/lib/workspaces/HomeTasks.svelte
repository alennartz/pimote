<script module lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import type { TaskIndexRow, TaskSession, TaskState } from '@pimote/shared';

  import type { TreeTasks } from '#lib/home/workspace-tree.js';

  export interface HomeTaskState extends TreeTasks {
    counts: Record<TaskState, number>;
    selectTab: (tab: HomeTaskState['tab']) => void;
    taskRow: Snippet<[TaskIndexRow, boolean, () => void, HTMLButtonAttributes]>;
    taskSession: Snippet<[TaskIndexRow, TaskSession, HTMLButtonAttributes]>;
    cleanupTasks: (path: string, ids: string[]) => void;
    loading: boolean;
    revealId?: string;
  }
</script>

<script lang="ts">
  import { getAbortSignal, onMount, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { MAX_TASK_GOAL_LENGTH } from '@pimote/shared';
  import type { SessionInfo, TaskIndex, TaskIndexRequest, TaskRequest, TaskResult, TaskWorkspace } from '@pimote/shared';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import X from '@lucide/svelte/icons/x';
  import SessionItem from '#lib/components/SessionItem.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { showWorkspaces, type HomeTarget } from '#lib/home/navigation.svelte.js';
  import { openUsersLabel } from '#lib/home/open-users.js';
  import { isSessionOpenCancelledResponse } from '#lib/session-open-response.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openExistingSession, openNewSession, sessionRegistry, switchToSession } from '#lib/stores/session-registry.svelte.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { taskWorkspace } from '#lib/task-workspaces.js';
  import CheckoutForm from './CheckoutForm.svelte';
  import TaskCleanup from './TaskCleanup.svelte';
  import TaskDialog from './TaskDialog.svelte';
  import TaskRow from './TaskRow.svelte';
  import { keepTaskOrder, readTaskIndex } from './task-index.js';

  let {
    search,
    target,
    expandedIds = [],
    onHandled,
    onSearchState,
    children,
  }: {
    search: string;
    target?: HomeTarget;
    expandedIds?: string[];
    onHandled?: () => void;
    onSearchState?: (state: { loading: boolean; count: number }) => void;
    children: Snippet<[HomeTaskState]>;
  } = $props();

  type Details = NonNullable<TaskResult['tasks']>[number];
  type Dialog =
    | { view: 'cleanup'; primary: string; ids: string[] }
    | { view: 'goal'; task: TaskIndexRow }
    | { view: 'checkout'; task: TaskWorkspace; member?: string; openUsers?: string[] }
    | { view: 'preview'; task: TaskWorkspace; sessionId: string };

  let tab = $state<HomeTaskState['tab']>('all');
  let index = $state.raw<TaskIndex>();
  let loading = $state(true);
  let listError = $state('');
  let revision = $state(0);
  const details = new SvelteMap<string, { revision: number; task?: Details; error?: string }>();
  let busy = $state(false);
  let error = $state('');
  let report = $state<string[]>([]);
  let dialog = $state.raw<Dialog>();
  let goalDraft = $state('');
  const connected = $derived(connection.status === 'connected');
  const query = $derived(search.trim());
  const request = $derived<TaskIndexRequest>({
    op: 'index',
    tab: tab === 'all' && !query ? 'active' : tab,
    query: query || undefined,
    includeArchived: workspaceStore.showArchived,
  });
  const rows = $derived(index?.rows ?? []);
  const counts = $derived(index?.counts ?? { active: 0, ready: 0, archived: 0 });
  const destination = $derived(target?.kind === 'task' ? target : undefined);

  $effect(() => {
    void request;
    index = undefined;
    listError = '';
  });

  $effect(() => {
    void revision;
    void destination;
    if (!connected) return;
    const signal = getAbortSignal();
    const hadReady = untrack(() => !!index?.counts.ready);
    const previous = untrack(() => (expandedIds.length ? index : undefined));
    loading = true;
    listError = '';
    void readTaskIndex(request, signal)
      .then((result) => {
        if (signal.aborted) return;
        if (!query && tab === 'ready' && hadReady && result.counts.ready === 0) {
          tab = 'all';
          return;
        }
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
    const state = { loading: loading || !connected, count: rows.length };
    untrack(() => onSearchState?.(state));
  });

  $effect(() => {
    if (!connected) {
      details.clear();
      return;
    }
    const expanded = new Set(expandedIds);
    const selected: Pick<TaskWorkspace, 'primary' | 'id'>[] = rows.filter((task) => expanded.has(task.id) && !task.matchedSessions);
    if (dialog?.view === 'preview') selected.push(dialog.task);
    if (destination) selected.push(destination);
    const version = revision;
    untrack(() => {
      const needed = new Set(selected.map((task) => task.id));
      for (const id of details.keys()) if (!needed.has(id)) details.delete(id);
      for (const task of selected) {
        if (details.get(task.id)?.revision !== version) void loadDetails(task, version);
      }
    });
  });

  async function loadDetails({ primary, id }: Pick<TaskWorkspace, 'primary' | 'id'>, revision: number) {
    const pending = { revision, task: details.get(id)?.task };
    details.set(id, pending);
    try {
      const { tasks } = await taskWorkspace({ op: 'list', primary, id });
      const task = tasks?.find((item) => item.id === id);
      if (!task) throw new Error('This task is no longer available.');
      if (details.get(id) === pending) details.set(id, { revision, task });
    } catch (reason) {
      if (details.get(id) === pending) details.set(id, { revision, error: reason instanceof Error ? reason.message : 'Could not load sessions.' });
    }
  }

  function sessions(task: TaskIndexRow) {
    return task.matchedSessions ?? details.get(task.id)?.task?.sessions;
  }

  function sessionInfo(session: TaskSession): SessionInfo {
    const modified = new Date(session.updatedAt).toISOString();
    return { ...session, created: modified, modified, messageCount: session.messageCount ?? 0 };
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

  const reveal = $derived(destination && details.get(destination.id));
  const revealTab = $derived(reveal?.task?.state === 'archived' ? 'archived' : 'all');
  const revealId = $derived(!loading && connected && !query && tab === revealTab && reveal?.task && rows.some((row) => row.id === reveal.task?.id) ? reveal.task.id : undefined);

  $effect(() => {
    if (!destination || !connected || !reveal || query) return;
    if (reveal.error) {
      error = reveal.error;
      onHandled?.();
      return;
    }
    if (!reveal.task) return;
    if (tab !== revealTab) {
      selectTab(revealTab);
      return;
    }
    if (loading || revealId) return;
    if (!listError && !workspaceStore.showArchived && !index?.primaries.some((p) => p.path === destination?.primary)) {
      workspaceStore.setShowArchived(true);
      return;
    }
    if (!listError) error = 'This task is no longer available.';
    onHandled?.();
  });

  function selectTab(next: HomeTaskState['tab']) {
    tab = next;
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

  function update(request: Extract<TaskRequest, { op: 'ready' | 'reopen' | 'restore' | 'isolate' | 'set_goal' }>) {
    void perform(async () => {
      const { task } = await taskWorkspace(request);
      if (!task) throw new Error('The updated task was not returned.');
      closeDialog();
      if (request.op === 'restore' || request.op === 'isolate') {
        showWorkspaces({ kind: 'task', primary: task.primary, id: task.id });
      } else if (request.op !== 'set_goal') {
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

{#snippet taskRow(task: TaskIndexRow, expanded: boolean, toggle: () => void, control: HTMLButtonAttributes)}
  <TaskRow
    {task}
    {expanded}
    {toggle}
    {control}
    cleanup={tab === 'ready'}
    loading={!sessions(task)}
    detailError={task.matchedSessions ? undefined : details.get(task.id)?.error}
    disabled={!connected || busy}
    onReady={() => update({ op: task.state === 'ready' ? 'reopen' : 'ready', id: task.id })}
    onCleanup={() => cleanupTasks(task.primary, [task.id])}
    onGoal={() => {
      error = '';
      goalDraft = task.goal ?? '';
      dialog = { view: 'goal', task };
    }}
    onCheckout={(member) => {
      error = '';
      dialog = { view: 'checkout', task, member, openUsers: task.openUsers };
    }}
    onOpen={() => start(task)}
  />
{/snippet}

{#snippet taskSession(task: TaskIndexRow, session: TaskSession, control: HTMLButtonAttributes)}
  <SessionItem {control} session={sessionInfo(session)} workspacePath={task.path} onOpen={() => start(task, session)} readOnly={task.state === 'archived'} hideDelete compact />
{/snippet}

{#if listError}<p class="text-destructive py-2 text-sm wrap-anywhere" role="alert">{listError} <Button variant="ghost" onclick={() => revision++}>Retry</Button></p>{/if}
{#if !dialog && error}<p class="text-destructive py-2 text-sm wrap-anywhere" role="alert">{error}</p>{/if}
{#if report.length}
  <div class="bg-primary/10 my-2 flex items-start gap-2 rounded-lg p-2 text-sm">
    <div role="status" class="min-w-0 flex-1 wrap-anywhere">
      {#each report as line, i (i)}<p>{line}</p>{/each}
    </div>
    <Button variant="ghost" class="size-6" aria-label="Dismiss" onclick={() => (report = [])}><X /></Button>
  </div>
{/if}

{@render children({ rows, counts, tab, selectTab, taskRow, taskSession, sessions, cleanupTasks, loading: loading || !connected, revealId })}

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
{:else if dialog?.view === 'goal'}
  {@const task = dialog.task}
  <TaskDialog title={task.goal ? 'Edit task goal' : 'Add task goal'} {busy} {error} onClose={closeDialog}>
    <label class="grid gap-2 text-sm">
      {task.name}
      <textarea
        class="border-input bg-background focus-visible:ring-ring min-h-32 w-full resize-y rounded-md border p-3 text-base focus-visible:ring-1 md:text-sm"
        aria-label="Task goal"
        maxlength={MAX_TASK_GOAL_LENGTH}
        bind:value={goalDraft}
        placeholder="What should all sessions work toward?"></textarea>
    </label>
    {#if task.openUsers.length}
      <p class="text-status-reconnecting mt-2 text-sm">Open: {openUsersLabel(task.openUsers)}. Close active sessions before changing the goal.</p>
    {/if}
    <div class="mt-4 flex justify-end gap-2">
      <Button variant="outline" onclick={closeDialog}>Cancel</Button>
      <Button
        disabled={goalDraft.trim() === (task.goal ?? '')}
        onclick={() => update({ op: 'set_goal', id: task.id, goal: goalDraft.trim() || null, expectedUpdatedAt: task.goalUpdatedAt })}
      >
        {task.goal && !goalDraft.trim() ? 'Remove goal' : 'Save goal'}
      </Button>
    </div>
  </TaskDialog>
{:else if dialog?.view === 'checkout'}
  <TaskDialog title={dialog.member ? `Isolate ${dialog.member}` : 'Restore task'} {busy} {error} onClose={closeDialog}>
    {#if dialog.member && dialog.openUsers?.length}
      <p class="text-status-reconnecting mb-2">Open: {openUsersLabel(dialog.openUsers)}. Close active sessions before creating a dedicated checkout.</p>
    {/if}
    <CheckoutForm task={dialog.task} member={dialog.member} submit={update} cancel={closeDialog} />
  </TaskDialog>
{:else if dialog?.view === 'preview'}
  {@const id = dialog.sessionId}
  {@const detail = details.get(dialog.task.id)}
  {@const task = detail?.task}
  {@const session = task?.sessions.find((item) => item.id === id)}
  <TaskDialog title="Conversation preview" {busy} {error} onClose={closeDialog}>
    {#if detail?.error}<p role="alert">{detail.error}</p>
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
