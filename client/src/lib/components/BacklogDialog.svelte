<script lang="ts">
  import { onMount } from 'svelte';
  import { isWorkItemState, type BacklogItem, type WorkItemAction } from '@pimote/shared';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { groupStatus } from './rotation-view.js';
  import { parkingShortcut } from './parking-duration.js';

  const states = ['new', 'active', 'blocked', 'done'] as const;
  let items = $state.raw<BacklogItem[]>();
  let selected = $state(rotation.workPanel?.id);
  let title = $state('');
  let description = $state('');
  let error = $state('');
  let busy = $state(false);
  const item = $derived((items ?? rotation.snapshot.workItems)?.find((entry) => entry.id === selected));
  const shortcut = $derived(parkingShortcut(rotation.snapshot.parkMinutes));
  const field = 'bg-background border-input h-10 w-full rounded-md border px-3 text-sm';
  let version = 0;
  let pendingLock: string | undefined;

  function leaveItem() {
    const id = pendingLock ?? (item?.locked ? item.id : undefined);
    if (id) {
      void connection.send({ type: 'work_item_action', action: { op: 'lock', id, locked: false } }).catch(() => void rotation.refresh());
    }
    selected = undefined;
  }

  async function load() {
    const request = ++version;
    try {
      const response = await connection.send({ type: 'get_backlog' });
      const data = response.data as { items: BacklogItem[] } | undefined;
      if (!response.success || !Array.isArray(data?.items)) throw new Error(response.error || 'Could not load backlog.');
      if (request === version) items = data.items;
    } catch (cause) {
      if (request === version) error = cause instanceof Error ? cause.message : 'Could not load backlog.';
    }
  }

  onMount(() => {
    void load();
    return connection.onEvent((event) => {
      if (event.type === 'rotation_changed' && !busy) void load();
    });
  });

  async function act(action: WorkItemAction) {
    if (busy) return;
    error = '';
    busy = true;
    const locked = item?.locked;
    if (action.op === 'lock' && action.locked) pendingLock = action.id;
    try {
      const response = await connection.send({ type: 'work_item_action', action });
      if (!response.success) throw new Error(response.error || 'Could not update work item.');
      if (action.op === 'create') {
        title = description = '';
        selected = (response.data as { id?: string } | undefined)?.id;
      }
      if ((action.op === 'remove' || (action.op === 'park' && action.park)) && rotation.completeWorkVisit(action.id, locked)) return;
      void rotation.refresh();
      await load();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Could not update work item.';
    } finally {
      pendingLock = undefined;
      busy = false;
    }
  }
</script>

<Dialog.Root
  open
  onOpenChange={(open) => {
    if (!open) {
      leaveItem();
      rotation.workPanel = null;
    }
  }}
>
  <Dialog.Content class="max-h-[85dvh] overflow-y-auto text-sm">
    <Dialog.Header><Dialog.Title class="pr-8 wrap-anywhere">{item?.title ?? 'Backlog'}</Dialog.Title></Dialog.Header>
    {#if error}<p role="alert" class="text-destructive">{error}</p>{/if}
    {#if item}
      {@const id = item.id}
      <p class="text-muted-foreground wrap-anywhere">
        {item.source} · {groupStatus[item.state].title}
        {#if item.priority != null}
          · Priority {item.priority}{/if}
        {#if item.park}
          · {item.park.kind === 'until' ? `Parked until ${new Date(item.park.at).toLocaleString()}` : 'Parked'}{/if}
      </p>
      {#if item.description}<p class="wrap-anywhere whitespace-pre-wrap">{item.description}</p>{/if}
      {#if item.url && /^https?:\/\//i.test(item.url)}<Button variant="link" class="justify-self-start px-0" href={item.url} target="_blank" rel="noopener noreferrer">
          Open source
        </Button>{/if}
      {#if item.queued}
        <label>
          State
          <select
            class={field}
            disabled={busy}
            value={item.state}
            onchange={(event) => {
              const state = event.currentTarget.value;
              if (isWorkItemState(state)) void act({ op: 'state', id, state });
            }}
          >
            {#each states as state (state)}
              <option value={state}>{groupStatus[state].title}</option>
            {/each}
          </select>
        </label>
        <label>
          Task
          <select class={field} disabled={busy} value={item.taskId ?? ''} onchange={(event) => void act({ op: 'task', id, taskId: event.currentTarget.value || null })}>
            <option value="">No task</option>
            {#if item.taskId && !rotation.snapshot.tasks.some((task) => task.id === item.taskId)}
              <option value={item.taskId} disabled>Archived or unavailable task</option>
            {/if}
            {#each rotation.snapshot.tasks.filter(({ id }) => !id.includes('~')) as task (task.id)}<option value={task.id}>{task.name}</option>{/each}
          </select>
        </label>
        <div class="flex flex-wrap gap-2">
          <Button variant="outline" disabled={busy} onclick={() => act({ op: 'lock', id, locked: !item.locked })}>{item.locked ? 'Unlock' : 'Lock'}</Button>
          <Button variant="outline" disabled={busy} onclick={() => act({ op: 'park', id, park: item.park ? null : { kind: 'manual' } })}>{item.park ? 'Unpark' : 'Park'}</Button>
          {#if !item.park}<Button variant="outline" disabled={busy} onclick={() => act({ op: 'park', id, park: shortcut.park() })}>{shortcut.label}</Button>{/if}
        </div>
      {/if}
      <Dialog.Footer>
        <Button
          variant="ghost"
          disabled={busy}
          onclick={() => {
            leaveItem();
            rotation.openWork();
          }}
        >
          Backlog
        </Button>
        <Button disabled={busy} variant={item.queued ? 'outline' : 'default'} onclick={() => act({ op: item.queued ? 'remove' : 'pull', id })}>
          {item.queued ? 'Remove from queue' : 'Pull into queue'}
        </Button>
      </Dialog.Footer>
    {:else if items}
      <form
        class="grid gap-2"
        onsubmit={(event) => {
          event.preventDefault();
          if (title.trim()) void act({ op: 'create', title: title.trim(), ...(description.trim() && { description: description.trim() }) });
        }}
      >
        <input class={field} aria-label="Title" placeholder="New work item" maxlength="512" bind:value={title} disabled={busy} />
        {#if title || description}
          <textarea class="{field} min-h-20 py-2" aria-label="Description" placeholder="Description" maxlength="32000" bind:value={description} disabled={busy}></textarea>
          <Button type="submit" disabled={busy || !title.trim()}>Create</Button>
        {/if}
      </form>
      <div class="grid gap-1">
        {#each items as entry (entry.id)}
          <button type="button" class="hover:bg-accent rounded-lg p-2 text-left wrap-anywhere" disabled={busy} onclick={() => (selected = entry.id)}>
            <span class="font-medium">{entry.title}</span>
            <span class="text-muted-foreground block text-xs">{entry.source} · {groupStatus[entry.state].title}{entry.queued ? ' · In queue' : ''}</span>
          </button>
        {:else}
          <p class="text-muted-foreground">No work items.</p>
        {/each}
      </div>
    {:else if !error}
      <p role="status">Loading…</p>
    {/if}
  </Dialog.Content>
</Dialog.Root>
