<script lang="ts">
  import Clock from '@lucide/svelte/icons/clock';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import House from '@lucide/svelte/icons/house';
  import Lock from '@lucide/svelte/icons/lock';
  import LockOpen from '@lucide/svelte/icons/lock-open';
  import Plus from '@lucide/svelte/icons/plus';
  import { Button } from '#lib/components/ui/button/index.js';
  import { openRotationLauncher } from '#lib/launcher/rotation-launcher.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { rotationView, type Panel } from './rotation-view.js';
  import RotationGroups from './RotationGroups.svelte';
  import RotationPanel from './RotationPanel.svelte';

  const view = $derived(rotationView());
  let panel = $state<Panel | null>(null);
  function navigateRows(list: HTMLElement) {
    function move(event: KeyboardEvent) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !(event.target instanceof HTMLButtonElement)) return;
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      const rows = Array.from(list.querySelectorAll<HTMLButtonElement>('[data-rotation-row]'));
      const row = event.target.parentElement?.querySelector<HTMLButtonElement>('[data-rotation-row]');
      if (!row) return;
      event.preventDefault();
      const index = rows.indexOf(row);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1);
      rows[next]?.focus();
    }
    list.addEventListener('keydown', move);
    return () => list.removeEventListener('keydown', move);
  }

  const icon = 'text-muted-foreground size-10 max-[960px]:size-8 aria-pressed:bg-secondary aria-pressed:text-foreground';
</script>

{#if !isMobileViewport()}
  <aside data-rotation-rail aria-label="Sessions" class="bg-sidebar border-border flex w-[clamp(232px,22vw,294px)] shrink-0 flex-col border-r max-[960px]:w-[214px]">
    <div class="border-border flex min-h-12 items-center border-b py-1 pr-1.5 pl-4">
      <h2 class="flex-1 text-sm font-semibold">Sessions</h2>
      {#if view.current}
        {@const id = view.current.id}
        {@const row = view.current.row}
        {#if row}
          {@const label = row.locked ? 'Unlock session' : 'Lock session'}
          <Button
            variant="ghost"
            size="icon"
            class={icon}
            aria-label={label}
            title={label}
            aria-pressed={!!row.locked}
            onclick={() => void rotation.act({ op: 'lock', sessionId: id, locked: !row.locked })}
          >
            {#if row.locked}<Lock />{:else}<LockOpen />{/if}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            class={icon}
            aria-pressed={!!row.park}
            aria-label={row.park ? 'Unpark session' : 'Park session'}
            title={row.park ? 'Unpark session' : 'Park session'}
            onclick={() => {
              if (row.park) void rotation.act({ op: 'park', sessionId: id, park: null });
              else panel = { kind: 'park', id };
            }}
          >
            <Clock />
          </Button>
        {/if}
        <Button
          variant="ghost"
          size="icon"
          class={icon}
          aria-label="Session options"
          title="Session options"
          aria-haspopup="dialog"
          onclick={(event) => (panel = panel?.kind === 'actions' && panel.anchor === event.currentTarget ? null : { kind: 'actions', id, anchor: event.currentTarget })}
        >
          <Ellipsis />
        </Button>
      {:else}
        <Button variant="ghost" size="icon" class={icon} aria-label="Back to dashboard" title="Back to dashboard" onclick={() => sessionRegistry.goHome()}><House /></Button>
        <Button variant="ghost" size="icon" class={icon} aria-label="New…" title="New…" onclick={openRotationLauncher}><Plus /></Button>
      {/if}
    </div>
    <div {@attach navigateRows} class="min-h-0 flex-1 [scrollbar-width:thin] overflow-y-auto px-2 pb-3">
      {#if !view.entries.size}<p class="text-muted-foreground px-2.5 py-4 text-sm">No open sessions</p>{/if}
      <RotationGroups
        {view}
        groups={['waiting', 'done', 'working', 'parked', 'draft']}
        surface="bg-sidebar"
        menu={(entry, anchor) => (panel = { kind: 'actions', id: entry.id, anchor })}
      />
    </div>
    <RotationPanel {view} bind:panel />
  </aside>
{/if}

<style>
  aside :global(button:not(:disabled)) {
    cursor: pointer;
    transition:
      background-color 120ms,
      color 120ms;
  }

  aside :global(button:focus-visible) {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
</style>
