<script lang="ts">
  import { getAppName } from '#lib/branding.js';
  import { showManager } from '#lib/home/navigation.svelte.js';
  import { desktopPanes } from '#lib/desktop-panes.svelte.js';
  import PaneToggle from './PaneToggle.svelte';
  import NewMenu from './NewMenu.svelte';
  import WorkspacePane from './WorkspacePane.svelte';
  import Settings from '@lucide/svelte/icons/settings';
  import { globalSettingsStore } from '#lib/stores/global-settings.svelte.js';
  import LayoutGrid from '@lucide/svelte/icons/layout-grid';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { Button } from '#lib/components/ui/button/index.js';

  const appName = getAppName();
  const pinned = $derived(desktopPanes.leftOpen);
  let preview = $state(false);
  const hidden = $derived(!pinned && !preview);
  $effect(() => {
    if (pinned || rotation.idle) preview = false;
  });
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
  <div
    class={pinned
      ? 'border-border mb-2 flex min-h-14 shrink-0 items-center gap-0.5 border-b px-1'
      : 'bg-sidebar relative z-10 flex min-h-0 flex-1 [scrollbar-width:none] flex-col items-center gap-1 overflow-y-auto pt-2'}
  >
    {#if pinned}<PaneToggle />{/if}
    <Button
      variant="ghost"
      class={pinned ? 'mr-auto h-10 min-w-0 shrink gap-1.5 pr-0 pl-1 text-[21px] font-[680] tracking-[-0.05em]' : 'size-10 p-0'}
      aria-label="Ask Manager"
      title="Ask Manager"
      onclick={showManager}
    >
      <img src="/pwa/icon-192.png" alt="" width="30" height="30" class="shrink-0 rounded-[9px]" />
      {#if pinned}<span class="truncate">{appName}</span>{/if}
    </Button>
    {#if !pinned}<PaneToggle />{/if}
    {#if !rotation.idle}
      <Button variant="ghost" size="icon" class="text-muted-foreground size-10" aria-label="Live overview" title="Live overview" onclick={() => rotation.openOverview()}>
        <LayoutGrid />
      </Button>
    {/if}
    <NewMenu />
    <Button
      variant="ghost"
      size="icon"
      class="text-muted-foreground size-10"
      aria-label="Open Settings"
      title="Open Settings"
      onclick={() => void globalSettingsStore.loadManifest()}
    >
      <Settings />
    </Button>
  </div>
  <div class="drawer flex min-h-0 flex-1 flex-col" style:width={pinned ? undefined : `${desktopPanes.widths.preview}px`} inert={hidden} aria-hidden={hidden ? 'true' : undefined}>
    <div class="content flex min-h-0 flex-1 flex-col">
      {#if !pinned}
        <div class="border-border mb-2 flex min-h-14 shrink-0 items-center border-b px-4 text-sm font-semibold">Workspaces</div>
      {/if}
      <WorkspacePane />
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
