<script lang="ts">
  import { SvelteDate } from 'svelte/reactivity';
  import type { RotationPark } from '@pimote/shared';
  import Clock from '@lucide/svelte/icons/clock';
  import { Button } from '#lib/components/ui/button/index.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import type { Entry } from './rotation-view.js';

  let { entry, dismiss }: { entry: Entry; dismiss: () => void } = $props();
  let selected = $state<string[]>([]);
  let when = $state('');
  const tasks = $derived(rotation.snapshot.tasks.filter((task) => task.id !== entry.row?.task?.id && task.path !== entry.session.workspacePath));
  const dependencies = $derived(tasks.filter((task) => selected.includes(task.id)).map((task) => task.id));

  function park(park: RotationPark | null) {
    void rotation.act({ op: 'park', sessionId: entry.id, park });
    dismiss();
  }

  function tomorrow() {
    const date = new SvelteDate();
    date.setDate(date.getDate() + 1);
    date.setHours(9, 0, 0, 0);
    return date.getTime();
  }
</script>

{#if entry.row?.park}
  <p class="text-muted-foreground px-2 py-2 break-words">{entry.name} · {entry.subtitle}</p>
  <Button variant="ghost" class="h-11 w-full justify-start gap-3" onclick={() => park(null)}><Clock /> Return to rotation</Button>
{:else}
  <p class="text-muted-foreground px-2 py-2 break-words">{entry.name} stays open but leaves your rotation.</p>
  <Button variant="ghost" class="h-11 w-full justify-start gap-3" onclick={() => park({ kind: 'manual' })}><Clock /> Until I unpark</Button>
  <Button variant="ghost" class="h-11 w-full justify-start gap-3" onclick={() => park({ kind: 'until', at: Date.now() + 3_600_000 })}><Clock /> In 1 hour</Button>
  <Button variant="ghost" class="h-11 w-full justify-start gap-3" onclick={() => park({ kind: 'until', at: tomorrow() })}><Clock /> Tomorrow at 9:00</Button>
  <form
    class="flex flex-wrap items-center gap-2 px-2 py-1"
    onsubmit={(event) => {
      event.preventDefault();
      park({ kind: 'until', at: Date.parse(when) });
    }}
  >
    <input
      type="datetime-local"
      aria-label="Park until date and time"
      class="border-input min-h-10 min-w-0 flex-1 rounded-md border bg-transparent px-2 text-base md:text-sm"
      required
      bind:value={when}
    />
    <Button variant="outline" class="h-10" type="submit" disabled={!(Date.parse(when) > Date.now())}>Park until</Button>
  </form>
  {#if tasks.length}
    <fieldset class="border-border mt-3 border-t px-2 pt-1">
      <legend class="text-muted-foreground pr-2 text-xs">Until all selected tasks are archived</legend>
      {#each tasks as task (task.id)}
        <label class="hover:bg-accent flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-1">
          <input type="checkbox" value={task.id} class="accent-primary size-4 shrink-0" bind:group={selected} />
          <span class="min-w-0">
            <span class="block truncate">{task.name}</span><span class="text-muted-foreground block truncate text-xs" title={task.primary}>{task.primary}</span>
          </span>
        </label>
      {/each}
      <Button class="mt-1 h-11 w-full" disabled={!dependencies.length} onclick={() => park({ kind: 'tasks', taskIds: dependencies })}>Park until archived</Button>
    </fieldset>
  {/if}
{/if}
