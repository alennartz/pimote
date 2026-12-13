<script lang="ts">
  import { SvelteDate } from 'svelte/reactivity';
  import type { RotationPark } from '@pimote/shared';
  import Clock from '@lucide/svelte/icons/clock';
  import { Button } from '#lib/components/ui/button/index.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { getSessionDisplayName } from '#lib/session-summary.js';
  import type { Entry } from './rotation-view.js';

  let { entry, dismiss }: { entry: Entry; dismiss: () => void } = $props();
  let selected = $state<string[]>([]);
  let when = $state('');
  const tasks = $derived(rotation.snapshot.tasks.filter((task) => task.id !== entry.row?.task?.id && task.path !== entry.session.workspacePath));
  const sessions = $derived(
    rotation.snapshot.rows.flatMap((row) => {
      const session = sessionRegistry.sessions[row.sessionId];
      if (!session || row.sessionId === entry.id) return [];
      return [{ id: row.sessionId, name: getSessionDisplayName(session) ?? session.workspaceName, primary: row.task?.name ?? row.workspacePath }];
    }),
  );
  const scopes = ['sessions', 'tasks'] as const;
  let scope = $state<(typeof scopes)[number]>('sessions');
  const bySession = $derived(sessions.length > 0 && (!tasks.length || scope === 'sessions'));
  const choices = $derived(bySession ? sessions : tasks);
  const dependencies = $derived(choices.filter((choice) => selected.includes(choice.id)).map((choice) => choice.id));

  function park(park: RotationPark) {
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
{#if choices.length}
  <fieldset class="border-border mt-3 border-t px-2 pt-1">
    <legend class="text-muted-foreground pr-2 text-xs">Until all selected {bySession ? 'sessions' : 'tasks'} are archived</legend>
    {#if sessions.length && tasks.length}
      <div class="my-2 flex gap-1">
        {#each scopes as kind (kind)}
          <Button
            type="button"
            class="flex-1"
            variant={scope === kind ? 'secondary' : 'ghost'}
            aria-pressed={scope === kind}
            onclick={() => {
              if (scope !== kind) {
                selected = [];
                scope = kind;
              }
            }}
          >
            {kind === 'tasks' ? 'Tasks' : 'Sessions'}
          </Button>
        {/each}
      </div>
    {/if}
    {#each choices as choice (choice.id)}
      <label class="hover:bg-accent flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-1">
        <input type="checkbox" value={choice.id} class="accent-primary size-4 shrink-0" bind:group={selected} />
        <span class="min-w-0">
          <span class="block truncate">{choice.name}</span><span class="text-muted-foreground block truncate text-xs" title={choice.primary}>{choice.primary}</span>
        </span>
      </label>
    {/each}
    <Button
      class="mt-1 h-11 w-full"
      disabled={!dependencies.length}
      onclick={() => park(bySession ? { kind: 'sessions', sessionIds: dependencies } : { kind: 'tasks', taskIds: dependencies })}
    >
      Park until archived
    </Button>
  </fieldset>
{/if}
