<script lang="ts">
  import { getAppName } from '#lib/branding.js';
  import LayoutGrid from '@lucide/svelte/icons/layout-grid';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import Plus from '@lucide/svelte/icons/plus';
  import { Button } from '#lib/components/ui/button/index.js';
  import { openRotationLauncher } from '#lib/launcher/rotation-launcher.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { rotationView, type Panel } from './rotation-view.js';
  import RotationGroups from './RotationGroups.svelte';
  import RotationPanel from './RotationPanel.svelte';

  const appName = getAppName();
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

  const icon = 'text-muted-foreground size-10 max-[960px]:size-8';
</script>

{#if !isMobileViewport()}
  <aside data-rotation-rail aria-label="Sessions" class="bg-sidebar border-border flex w-[clamp(232px,22vw,294px)] shrink-0 flex-col border-r max-[960px]:w-[214px]">
    <div class="border-border flex min-h-12 items-center border-b py-1 pr-1.5 pl-2.5">
      <Button
        variant="ghost"
        class="mr-auto h-10 min-w-0 shrink gap-2 px-2 text-[21px] font-[680] tracking-[-0.05em]"
        aria-label="{appName} Home"
        title="{appName} Home"
        onclick={() => sessionRegistry.goHome()}
      >
        <img src="/pwa/icon-192.png" alt="" width="32" height="32" class="shrink-0 rounded-[9px]" />
        <span class="truncate">{appName}</span>
      </Button>
      {#if !rotation.idle}
        <Button variant="ghost" size="icon" class={icon} aria-label="Live overview" title="Live overview" onclick={() => rotation.openOverview()}><LayoutGrid /></Button>
      {/if}
      <Button variant="ghost" size="icon" class={icon} aria-label="New…" title="New…" onclick={openRotationLauncher}><Plus /></Button>
    </div>
    <div {@attach navigateRows} class="min-h-0 flex-1 [scrollbar-width:thin] overflow-y-auto px-2 pb-3">
      {#if !view.entries.size}<p class="text-muted-foreground px-2.5 py-4 text-sm">No open sessions</p>{/if}
      <RotationGroups
        {view}
        groups={['waiting', 'done', 'draft', 'working', 'parked']}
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
