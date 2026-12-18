<script lang="ts">
  import { getAppName } from '#lib/branding.js';
  import { homeNavigation, showManager } from '#lib/home/navigation.svelte.js';
  import { ListTodo, FolderTree } from '@lucide/svelte';
  import NewMenu from './NewMenu.svelte';
  import WorkspacePane from './WorkspacePane.svelte';
  import LayoutGrid from '@lucide/svelte/icons/layout-grid';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { rotationView, type Panel } from './rotation-view.js';
  import RotationGroups from './RotationGroups.svelte';
  import RotationPanel from './RotationPanel.svelte';

  const appName = getAppName();
  const view = $derived(rotationView());
  const tree = $derived(homeNavigation.view ? homeNavigation.view === 'tree' : !view.entries.size);

  let visitedTree = $state(false);
  $effect(() => {
    if (tree) visitedTree = true;
  });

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

  const tab =
    'text-muted-foreground hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground inline-flex min-h-8 flex-1 items-center justify-center gap-1.5 rounded-md text-[13px] font-medium aria-pressed:shadow-sm';
</script>

<aside data-rotation-rail aria-label="Navigation" class="bg-sidebar flex min-h-0 w-full min-w-0 flex-1 flex-col pt-[env(safe-area-inset-top)]">
  <div class="border-border flex min-h-14 shrink-0 items-center gap-0.5 border-b px-2">
    <Button
      variant="ghost"
      class="mr-auto h-10 min-w-0 shrink gap-2 px-2 text-[21px] font-[680] tracking-[-0.05em]"
      aria-label="Ask Manager"
      title="Ask Manager"
      onclick={showManager}
    >
      <img src="/pwa/icon-192.png" alt="" width="30" height="30" class="shrink-0 rounded-[9px]" />
      <span class="truncate">{appName}</span>
    </Button>
    {#if !rotation.idle}
      <Button variant="ghost" size="icon" class="text-muted-foreground size-10" aria-label="Live overview" title="Live overview" onclick={() => rotation.openOverview()}>
        <LayoutGrid />
      </Button>
    {/if}
    <NewMenu />
  </div>
  <div role="group" aria-label="Navigation view" class="bg-muted mx-2 my-2 flex shrink-0 rounded-lg p-0.5">
    <button type="button" class={tab} aria-pressed={!tree} onclick={() => (homeNavigation.view = 'queue')}><ListTodo class="size-4" />Work queue</button>
    <button type="button" class={tab} aria-pressed={tree} onclick={() => (homeNavigation.view = 'tree')}><FolderTree class="size-4" />Workspaces</button>
  </div>
  {#if visitedTree}
    <div class={tree ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
      <WorkspacePane onSessionSelect={() => (homeNavigation.view = 'tree')} />
    </div>
  {/if}
  {#if !tree}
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
