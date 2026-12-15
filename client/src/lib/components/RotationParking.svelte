<script lang="ts">
  import { SvelteDate, SvelteSet } from 'svelte/reactivity';
  import { archivePark, type RotationPark } from '@pimote/shared';
  import Clock from '@lucide/svelte/icons/clock';
  import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
  import Timer from '@lucide/svelte/icons/timer';
  import Sunrise from '@lucide/svelte/icons/sunrise';
  import { Button, buttonVariants } from '#lib/components/ui/button/index.js';
  import * as Popover from '#lib/components/ui/popover/index.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { getSessionDisplayName } from '#lib/session-summary.js';
  import CustomParking from './CustomParking.svelte';
  import type { Entry } from './rotation-view.js';

  let { entry, dismiss }: { entry: Entry; dismiss: () => void } = $props();
  let custom = $state(false);
  let shortcuts = $state(false);
  const selected = { sessions: new SvelteSet<string>(), tasks: new SvelteSet<string>() };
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
  const active = $derived(!sessions.length ? 'tasks' : !tasks.length ? 'sessions' : scope);
  const choices = $derived(active === 'sessions' ? sessions : tasks);
  const ids = $derived({
    sessions: sessions.filter(({ id }) => selected.sessions.has(id)).map(({ id }) => id),
    tasks: tasks.filter(({ id }) => selected.tasks.has(id)).map(({ id }) => id),
  });
  const dependencies = $derived(archivePark(ids.sessions, ids.tasks));
  const summary = $derived(
    scopes
      .flatMap((kind) => {
        const count = ids[kind].length;
        return count ? [`${count} ${count === 1 ? kind.slice(0, -1) : kind}`] : [];
      })
      .join(' and '),
  );

  function park(park: RotationPark) {
    void rotation.act({ op: 'park', sessionId: entry.id, park });
    dismiss();
  }

  function tomorrow() {
    const date = new SvelteDate(Date.now());
    date.setDate(date.getDate() + 1);
    date.setHours(9, 0, 0, 0);
    return date.getTime();
  }
</script>

{#if custom}
  <CustomParking
    onpark={(at) => park({ kind: 'until', at })}
    back={() => {
      custom = false;
      shortcuts = true;
    }}
  />
{:else}
  <div class="flex min-h-0 flex-col">
    {#if sessions.length && tasks.length}
      <div class="bg-muted mb-2 flex gap-1 rounded-lg p-1">
        {#each scopes as kind (kind)}
          <Button
            class="aria-pressed:bg-popover aria-pressed:text-foreground text-muted-foreground h-10 flex-1 aria-pressed:shadow-sm md:h-9"
            variant="ghost"
            aria-pressed={scope === kind}
            onclick={() => (scope = kind)}
          >
            {kind === 'tasks' ? 'Tasks' : 'Sessions'}{ids[kind].length ? ` (${ids[kind].length})` : ''}
          </Button>
        {/each}
      </div>
    {/if}
    {#if choices.length}
      <p class="text-muted-foreground px-1 py-1 text-sm" aria-live="polite">
        {#if summary}
          Unpark after archiving: {summary}.
        {:else}
          Unpark when all selected {sessions.length && tasks.length ? 'sessions and tasks' : active} are archived.
        {/if}
      </p>
      <div class="max-h-70 overflow-y-auto overscroll-contain md:max-h-65">
        {#each choices as choice (choice.id)}
          <label class="hover:bg-accent has-checked:bg-muted flex h-14 cursor-pointer items-center gap-3 rounded-md px-2 md:h-13">
            <input
              type="checkbox"
              class="accent-primary size-4.5 shrink-0"
              checked={selected[active].has(choice.id)}
              onchange={(event) => (event.currentTarget.checked ? selected[active].add(choice.id) : selected[active].delete(choice.id))}
            />
            <span class="min-w-0">
              <span class="block truncate">{choice.name}</span><span class="text-muted-foreground block truncate text-xs" title={choice.primary}>{choice.primary}</span>
            </span>
          </label>
        {/each}
      </div>
    {/if}
    <div class="border-border mt-1 flex shrink-0 border-t pt-3">
      <Button class="h-12 flex-1 rounded-r-none" onclick={() => park(dependencies ?? { kind: 'manual' })}>{dependencies ? 'Park until archived' : 'Park'}</Button>
      <Popover.Root bind:open={shortcuts}>
        <Popover.Trigger aria-label="Timed parking" class={buttonVariants({ class: 'border-l-primary-foreground/25 h-12 w-13 rounded-l-none' })}><Clock /></Popover.Trigger>
        <Popover.Content portalProps={{ disabled: isMobileViewport() }} side={isMobileViewport() ? 'top' : 'bottom'} align="end" class="w-auto p-1" aria-label="Timed parking">
          <Button variant="ghost" class="flex h-11 w-full justify-start gap-3" onclick={() => park({ kind: 'until', at: Date.now() + 3_600_000 })}><Timer /> For 1 hour</Button>
          <Button variant="ghost" class="flex h-11 w-full justify-start gap-3" onclick={() => park({ kind: 'until', at: tomorrow() })}><Sunrise /> Until tomorrow at 9:00</Button>
          <div class="border-border my-1 border-t"></div>
          <Button variant="ghost" class="flex h-11 w-full justify-start gap-3" onclick={() => (custom = true)}><SlidersHorizontal /> Custom…</Button>
        </Popover.Content>
      </Popover.Root>
    </div>
  </div>
{/if}
