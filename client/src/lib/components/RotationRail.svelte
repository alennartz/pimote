<script lang="ts">
  import { getAppName } from '#lib/branding.js';
  import PanelLeftOpen from '@lucide/svelte/icons/panel-left-open';
  import PanelLeftClose from '@lucide/svelte/icons/panel-left-close';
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
  let collapsed = $derived(rotation.idle);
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
  <aside
    data-rotation-rail
    aria-label="Sessions"
    class={['bg-sidebar border-border flex shrink-0 flex-col border-r', collapsed ? 'w-13' : 'w-[clamp(232px,22vw,294px)] max-[960px]:w-[214px]']}
  >
    <div class={['flex min-h-12 items-center py-1', collapsed ? 'flex-col gap-1' : 'border-border border-b pr-1.5 pl-2.5']}>
      <Button
        variant="ghost"
        class={collapsed ? 'size-10 p-1' : 'mr-auto h-10 min-w-0 shrink gap-2 px-2 text-[21px] font-[680] tracking-[-0.05em]'}
        aria-label="{appName} Home"
        title="{appName} Home"
        onclick={() => sessionRegistry.goHome()}
      >
        <img src="/pwa/icon-192.png" alt="" width="32" height="32" class="shrink-0 rounded-[9px]" />
        {#if !collapsed}<span class="truncate">{appName}</span>{/if}
      </Button>
      {#if rotation.idle}
        {@const label = collapsed ? 'Show work queue' : 'Hide work queue'}
        <Button variant="ghost" size="icon" class={icon} aria-label={label} title={label} aria-expanded={!collapsed} onclick={() => (collapsed = !collapsed)}>
          {#if collapsed}<PanelLeftOpen />{:else}<PanelLeftClose />{/if}
        </Button>
      {:else}
        <Button variant="ghost" size="icon" class={icon} aria-label="Live overview" title="Live overview" onclick={() => rotation.openOverview()}><LayoutGrid /></Button>
      {/if}
      <Button variant="ghost" size="icon" class={icon} aria-label="New…" title="New…" onclick={openRotationLauncher}><Plus /></Button>
    </div>
    {#if !collapsed}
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
    {/if}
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
