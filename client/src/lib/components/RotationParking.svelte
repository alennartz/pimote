<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import { archivePark, type RotationPark } from '@pimote/shared';
  import Folder from '@lucide/svelte/icons/folder';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import Search from '@lucide/svelte/icons/search';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { getSessionDisplayName } from '#lib/session-summary.js';
  import CustomParking from './CustomParking.svelte';
  import type { Entry } from './rotation-view.js';

  let { entry, dismiss }: { entry: Entry; dismiss: () => void } = $props();
  let calendar = $state(false);
  let query = $state('');
  const selectedTasks = new SvelteSet<string>();
  const selectedSessions = new SvelteSet<string>();
  const tasks = $derived(rotation.snapshot.tasks.filter((task) => task.id !== entry.row?.task?.id && task.path !== entry.session.workspacePath));
  const parents = $derived(new Set(tasks.map((task) => task.id)));
  const sessions = $derived(
    rotation.snapshot.rows.flatMap((row) => {
      const session = sessionRegistry.sessions[row.sessionId];
      if (!session || row.durable || session.durable || row.sessionId === entry.id) return [];
      return [
        {
          id: row.sessionId,
          name: getSessionDisplayName(session) ?? session.workspaceName,
          primary: row.task?.name ?? row.workspacePath,
          parent: row.task && parents.has(row.task.id) ? row.task.id : undefined,
        },
      ];
    }),
  );
  type Session = (typeof sessions)[number];
  const groups = $derived(Map.groupBy(sessions, (session) => session.parent));
  const taskIds = $derived(tasks.filter((task) => selectedTasks.has(task.id)).map((task) => task.id));
  const sessionIds = $derived(sessions.filter((session) => selectedSessions.has(session.id) && !inherited(session)).map((session) => session.id));
  const dependencies = $derived(archivePark(sessionIds, taskIds));
  const rowClass = 'hover:bg-accent has-checked:bg-muted flex h-11 cursor-pointer items-center gap-2.5 rounded-md px-2 md:h-9';
  const summary = $derived(
    [
      taskIds.length ? `${taskIds.length} task${taskIds.length === 1 ? '' : 's'}` : '',
      sessionIds.length ? `${sessionIds.length} conversation${sessionIds.length === 1 ? '' : 's'}` : '',
    ]
      .filter(Boolean)
      .join(' + '),
  );
  const search = $derived(query.trim().toLowerCase());
  function clearSearch(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !query) return;
    event.preventDefault();
    event.stopPropagation();
    query = '';
  }
  function matches(item: { name: string; primary: string }) {
    return item.name.toLowerCase().includes(search) || item.primary.toLowerCase().includes(search);
  }
  function inherited(session: Session) {
    return session.parent !== undefined && selectedTasks.has(session.parent);
  }
  function toggleSession(session: Session, checked: boolean) {
    if (session.parent && inherited(session)) {
      selectedTasks.delete(session.parent);
      for (const sibling of groups.get(session.parent) ?? []) selectedSessions.add(sibling.id);
    }
    if (checked) selectedSessions.add(session.id);
    else selectedSessions.delete(session.id);
  }
  function toggleTask(id: string, checked: boolean) {
    for (const child of groups.get(id) ?? []) selectedSessions.delete(child.id);
    if (checked) selectedTasks.add(id);
    else selectedTasks.delete(id);
  }
  function park(park: RotationPark) {
    void rotation.act({ op: 'park', sessionId: entry.id, park });
    dismiss();
  }
</script>

{#snippet sessionRow(session: Session)}
  <label title={session.primary} class={rowClass}>
    <input
      type="checkbox"
      checked={inherited(session) || selectedSessions.has(session.id)}
      class="accent-primary size-4 shrink-0"
      class:opacity-65={inherited(session)}
      onchange={(event) => toggleSession(session, event.currentTarget.checked)}
    />
    <MessageSquare class="text-muted-foreground size-4 shrink-0" />
    <span class="truncate">{session.name}</span>
  </label>
{/snippet}

{#if !calendar && (tasks.length || sessions.length)}
  <div class="border-border mb-1 flex min-h-0 flex-col gap-2 border-b pb-3 max-md:mb-3">
    <div class="relative shrink-0">
      <Search class="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
      <Input type="search" aria-label="Find a task or conversation" placeholder="Find a task or conversation" class="h-11 pl-9 md:h-9" bind:value={query} onkeydown={clearSearch} />
    </div>
    <div
      style:--rows={tasks.length + sessions.length}
      class="h-[calc(var(--rows)*2.75rem)] max-h-[min(50dvh,24rem)] min-h-11 overflow-y-auto overscroll-contain md:h-[calc(var(--rows)*2.25rem)] md:max-h-84"
    >
      {#each tasks as task (task.id)}
        {@const children = groups.get(task.id) ?? []}
        {@const visible = matches(task) ? children : children.filter(matches)}
        {#if visible.length || matches(task)}
          <label title={task.primary} class="{rowClass} font-medium">
            <input
              type="checkbox"
              class="accent-primary size-4 shrink-0"
              checked={selectedTasks.has(task.id)}
              indeterminate={!selectedTasks.has(task.id) && children.some((child) => selectedSessions.has(child.id))}
              onchange={(event) => toggleTask(task.id, event.currentTarget.checked)}
            />
            <Folder class="text-primary size-4 shrink-0" />
            <span class="truncate">{task.name}</span>
          </label>
          {#if visible.length}
            <div class="border-border ml-4 border-l pl-2">
              {#each visible as session (session.id)}{@render sessionRow(session)}{/each}
            </div>
          {/if}
        {/if}
      {/each}
      {#each (groups.get(undefined) ?? []).filter(matches) as session (session.id)}{@render sessionRow(session)}{/each}
      {#if !tasks.some(matches) && !sessions.some(matches)}<p class="text-muted-foreground p-2 text-center">No matches</p>{/if}
    </div>
    <div class="flex shrink-0 items-center justify-between gap-2">
      <span class="text-muted-foreground text-sm" aria-live="polite">
        Until all selected are archived{#if summary}<span class="block text-xs">{summary}</span>{/if}
      </span>
      <Button class="h-12 px-6 md:h-9" disabled={!dependencies} onclick={() => dependencies && park(dependencies)}>Park</Button>
    </div>
  </div>
{/if}
<CustomParking bind:calendar onpark={park} />
