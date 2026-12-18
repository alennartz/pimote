<script lang="ts">
  import { getAppName } from '#lib/branding.js';
  import { homeNavigation, showManager } from '#lib/home/navigation.svelte.js';
  import { ListTodo, FolderTree } from '@lucide/svelte';
  import { desktopPanes } from '#lib/desktop-panes.svelte.js';
  import PaneToggle from './PaneToggle.svelte';
  import NewMenu from './NewMenu.svelte';
  import WorkspacePane from './WorkspacePane.svelte';
  import LayoutGrid from '@lucide/svelte/icons/layout-grid';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { queuePhases, rotationView, type Panel } from './rotation-view.js';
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

  const pinned = $derived(desktopPanes.leftOpen);
  let preview = $state(false);
  const hidden = $derived(!pinned && !preview);
  $effect(() => {
    if (pinned) preview = false;
  });

  function selectView(view: 'queue' | 'tree') {
    homeNavigation.view = view;
    if (hidden) desktopPanes.showLeft();
  }

  const tab = $derived(
    'text-muted-foreground hover:text-foreground aria-pressed:text-foreground inline-flex items-center justify-center gap-1.5 rounded-md text-[13px] font-medium ' +
      (pinned ? 'min-h-8 flex-1 aria-pressed:bg-background aria-pressed:shadow-sm' : 'size-10 hover:bg-accent aria-pressed:bg-sidebar-accent'),
  );
</script>

<aside
  data-rotation-rail
  aria-label="Navigation"
  class="bg-sidebar relative flex min-h-0 w-full min-w-0 flex-1 flex-col pt-[env(safe-area-inset-top)]"
  class:compact={!pinned}
  onpointerenter={(event) => {
    if (!pinned && event.pointerType === 'mouse') preview = true;
  }}
  onpointerleave={() => (preview = false)}
>
  <div class={pinned ? 'shrink-0' : 'bg-sidebar relative z-10 flex min-h-0 flex-1 [scrollbar-width:none] flex-col items-center overflow-y-auto'}>
    <div class={pinned ? 'border-border flex min-h-14 items-center gap-0.5 border-b px-1' : 'flex flex-col items-center gap-1 pt-2'}>
      <PaneToggle />
      <Button
        variant="ghost"
        class={pinned ? 'mr-auto h-10 min-w-0 shrink gap-2 px-2 text-[21px] font-[680] tracking-[-0.05em]' : 'size-10 p-0'}
        aria-label="Ask Manager"
        title="Ask Manager"
        onclick={showManager}
      >
        <img src="/pwa/icon-192.png" alt="" width="30" height="30" class="shrink-0 rounded-[9px]" />
        {#if pinned}<span class="truncate">{appName}</span>{/if}
      </Button>
      {#if !rotation.idle}
        <Button variant="ghost" size="icon" class="text-muted-foreground size-10" aria-label="Live overview" title="Live overview" onclick={() => rotation.openOverview()}>
          <LayoutGrid />
        </Button>
      {/if}
      <NewMenu />
    </div>
    <div role="group" aria-label="Navigation view" class={pinned ? 'bg-muted mx-2 my-2 flex rounded-lg p-0.5' : 'border-border mt-2 flex flex-col gap-1 border-t py-2'}>
      <button type="button" class={tab} title="Work queue" aria-label="Work queue" aria-pressed={!tree} onclick={() => selectView('queue')}>
        <ListTodo class="size-4" />{#if pinned}Work queue{/if}
      </button>
      <button type="button" class={tab} title="Workspaces" aria-label="Workspaces" aria-pressed={tree} onclick={() => selectView('tree')}>
        <FolderTree class="size-4" />{#if pinned}Workspaces{/if}
      </button>
    </div>
  </div>
  <div class="drawer flex min-h-0 flex-1 flex-col" style:width={pinned ? undefined : `${desktopPanes.widths.preview}px`} inert={hidden} aria-hidden={hidden ? 'true' : undefined}>
    <div class="content flex min-h-0 flex-1 flex-col">
      {#if !pinned}
        <div class="border-border mb-2 flex min-h-14 shrink-0 items-center border-b px-4 text-sm font-semibold">{tree ? 'Workspaces' : 'Work queue'}</div>
      {/if}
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
            groups={[...queuePhases, 'working', 'parked']}
            surface="bg-sidebar"
            menu={(entry, anchor) => (panel = { kind: 'actions', id: entry.id, anchor })}
          />
        </div>
        <RotationPanel {view} bind:panel />
      {/if}
    </div>
  </div>
</aside>

<style>
  .compact {
    z-index: 40;
  }

  .compact .drawer {
    position: absolute;
    inset: 0 auto 0 100%;
  }

  .compact .content {
    background: var(--sidebar);
    border-inline: 1px solid var(--sidebar-border);
    box-shadow: 8px 0 20px rgb(0 0 0 / 0.1);
  }

  .compact .drawer[aria-hidden='true'] .content {
    transform: translateX(-100%);
    box-shadow: none;
  }

  @media (prefers-reduced-motion: no-preference) {
    .compact .content {
      transition:
        transform 160ms ease-out,
        box-shadow 160ms;
    }
  }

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
