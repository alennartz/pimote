<script module lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import type { TaskIndexRow, TaskConversation, TaskState } from '@pimote/shared';

  import type { TreeTasks } from '#lib/home/workspace-tree.js';

  export interface HomeTaskState extends TreeTasks {
    counts: Record<TaskState, number>;
    selectTab: (tab: HomeTaskState['tab']) => void;
    taskRow: Snippet<[TaskIndexRow, boolean, () => void, HTMLButtonAttributes]>;
    taskConversation: Snippet<[TaskIndexRow, TaskConversation, HTMLButtonAttributes]>;
    archives: Snippet;
    loading: boolean;
    revealId?: string;
  }
</script>

<script lang="ts">
  import { getAbortSignal, onMount, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { MAX_TASK_GOAL_LENGTH } from '@pimote/shared';
  import type { ConversationInfo, TaskIndex, TaskIndexRequest, TaskRequest, TaskResult, TaskWorkspace } from '@pimote/shared';
  import X from '@lucide/svelte/icons/x';
  import ConversationItem from '#lib/components/ConversationItem.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { showWorkspaces, type HomeTarget } from '#lib/home/navigation.svelte.js';
  import { openUsersLabel } from '#lib/home/open-users.js';
  import { isConversationOpenCancelledResponse } from '#lib/conversation-open-response.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openNewConversation } from '#lib/stores/conversation-registry.svelte.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { taskWorkspace } from '#lib/task-workspaces.js';
  import CheckoutForm from './CheckoutForm.svelte';
  import ArchiveList from './ArchiveList.svelte';
  import TaskArchive from './TaskArchive.svelte';
  import TaskDialog from './TaskDialog.svelte';
  import TaskRow from './TaskRow.svelte';
  import { keepTaskOrder, readTaskIndex } from './task-index.js';

  let {
    search = $bindable(''),
    tab = $bindable('all'),
    target,
    expandedIds = [],
    onHandled,
    onSearchState,
    children,
  }: {
    search: string;
    tab?: HomeTaskState['tab'];
    target?: HomeTarget;
    expandedIds?: string[];
    onHandled?: () => void;
    onSearchState?: (state: { loading: boolean; count: number }) => void;
    children: Snippet<[HomeTaskState]>;
  } = $props();

  type Details = NonNullable<TaskResult['tasks']>[number];
  type Dialog =
    { view: 'archive'; primary: string; id: string } | { view: 'goal'; task: TaskIndexRow } | { view: 'checkout'; task: TaskWorkspace; member?: string; openUsers?: string[] };

  let archiveTarget = $state<string>();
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
  const request = $derived<TaskIndexRequest | undefined>(
    tab === 'archived'
      ? undefined
      : {
          op: 'index',
          tab: tab === 'all' && !query ? 'active' : tab,
          query: query || undefined,
          includeArchived: workspaceStore.showArchived,
        },
  );
  const rows = $derived(index?.rows ?? []);
  const counts = $derived(index?.counts ?? { active: 0, archived: 0 });
  const destination = $derived(target?.kind === 'task' ? target : undefined);

  $effect(() => {
    void request;
    index = undefined;
    listError = '';
  });

  $effect(() => {
    void revision;
    void destination;
    if (!connected || !request) return;
    const signal = getAbortSignal();
    const previous = untrack(() => (expandedIds.length ? index : undefined));
    loading = true;
    listError = '';
    void readTaskIndex(request, signal)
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
    if (tab === 'archived') return;
    const state = { loading: loading || !connected, count: rows.length };
    untrack(() => onSearchState?.(state));
  });

  $effect(() => {
    if (!connected) {
      details.clear();
      return;
    }
    const expanded = new Set(expandedIds);
    const selected: Pick<TaskWorkspace, 'primary' | 'id'>[] = rows.filter((task) => expanded.has(task.id) && !task.matchedConversations);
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
      if (details.get(id) === pending) details.set(id, { revision, error: reason instanceof Error ? reason.message : 'Could not load conversations.' });
    }
  }

  function conversations(task: TaskIndexRow) {
    return task.matchedConversations ?? details.get(task.id)?.task?.conversations;
  }

  function conversationInfo(conversation: TaskConversation): ConversationInfo {
    const modified = new Date(conversation.updatedAt).toISOString();
    return { ...conversation, created: modified, modified, messageCount: conversation.messageCount ?? 0 };
  }

  onMount(() => {
    let refresh: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = connection.onEvent((event) => {
      if (refresh) return;
      if (
        event.type !== 'workspaces_changed' &&
        event.type !== 'conversation_opened' &&
        event.type !== 'conversation_replaced' &&
        event.type !== 'conversation_renamed' &&
        event.type !== 'conversation_deleted' &&
        event.type !== 'conversation_archived' &&
        event.type !== 'conversation_state_changed'
      )
        return;
      if (tab === 'archived') {
        if (event.type !== 'workspaces_changed' && event.type !== 'conversation_archived' && event.type !== 'conversation_renamed' && event.type !== 'conversation_deleted') return;
      } else if ('workspacePath' in event && !query && !rows.some((task) => task.path === event.workspacePath)) return;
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
  const revealId = $derived(!loading && connected && !query && tab === 'all' && reveal?.task && rows.some((row) => row.id === reveal.task?.id) ? reveal.task.id : undefined);

  $effect(() => {
    if (!destination || !connected || !reveal || query) return;
    if (reveal.error) {
      error = reveal.error;
      onHandled?.();
      return;
    }
    if (!reveal.task) return;
    if (reveal.task.state === 'archived') {
      selectTab('archived');
      search = reveal.task.name;
      archiveTarget = reveal.task.id;
      onHandled?.();
      return;
    }
    if (tab !== 'all') {
      selectTab('all');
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
    archiveTarget = undefined;
    report = [];
    error = '';
  }

  function closeDialog() {
    dialog = undefined;
    error = '';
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

  function update(request: Extract<TaskRequest, { op: 'restore' | 'isolate' | 'set_goal' }>) {
    void perform(async () => {
      const { task } = await taskWorkspace(request);
      if (!task) throw new Error('The updated task was not returned.');
      closeDialog();
      if (request.op === 'restore' || request.op === 'isolate') {
        showWorkspaces({ kind: 'task', primary: task.primary, id: task.id });
      }
      revision++;
    });
  }

  function start(task: TaskWorkspace) {
    void perform(async () => {
      const response = await openNewConversation(task.path);
      if (isConversationOpenCancelledResponse(response)) return;
      if (!response.success) throw new Error(response.error ?? 'Could not start a conversation.');
    });
  }
</script>

{#snippet taskRow(task: TaskIndexRow, expanded: boolean, toggle: () => void, control: HTMLButtonAttributes)}
  <TaskRow
    {task}
    {expanded}
    {toggle}
    {control}
    loading={!conversations(task)}
    detailError={task.matchedConversations ? undefined : details.get(task.id)?.error}
    disabled={!connected || busy}
    onArchive={() => {
      error = '';
      dialog = { view: 'archive', primary: task.primary, id: task.id };
    }}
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

{#snippet taskConversation(task: TaskIndexRow, conversation: TaskConversation, control: HTMLButtonAttributes)}
  <ConversationItem {control} conversation={conversationInfo(conversation)} workspacePath={task.path} readOnly={task.state === 'archived'} hideDelete compact />
{/snippet}

{#snippet archives()}
  <ArchiveList
    {query}
    {revision}
    {onSearchState}
    revealId={archiveTarget}
    onRevealed={() => (archiveTarget = undefined)}
    onRestore={(task) => {
      error = '';
      dialog = { view: 'checkout', task };
    }}
  />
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

{@render children({ rows, counts, tab, selectTab, taskRow, taskConversation, conversations, archives, loading: loading || !connected, revealId })}

{#if dialog?.view === 'archive'}
  <TaskArchive
    primary={dialog.primary}
    id={dialog.id}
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
        placeholder="What should all conversations work toward?"></textarea>
    </label>
    {#if task.openUsers.length}
      <p class="text-muted-foreground mt-2 text-sm">Open conversations will pick up the change on their next turn.</p>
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
      <p class="text-status-reconnecting mb-2">Open: {openUsersLabel(dialog.openUsers)}. Close active conversations before creating a dedicated checkout.</p>
    {/if}
    <CheckoutForm task={dialog.task} member={dialog.member} submit={update} cancel={closeDialog} />
  </TaskDialog>
{/if}
