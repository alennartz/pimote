<script lang="ts">
  import { getAppName } from '#lib/branding.js';
  import { showManager } from '#lib/home/navigation.svelte.js';
  import { desktopPanes } from '#lib/desktop-panes.svelte.js';
  import PaneToggle from './PaneToggle.svelte';
  import NewMenu from './NewMenu.svelte';
  import QueueDrawer from './QueueDrawer.svelte';
  import { rotationView } from './rotation-view.js';
  import WorkspacePane from './WorkspacePane.svelte';
  import Settings from '@lucide/svelte/icons/settings';
  import { globalSettingsStore } from '#lib/stores/global-settings.svelte.js';
  import LayoutGrid from '@lucide/svelte/icons/layout-grid';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { Button } from '#lib/components/ui/button/index.js';

  const appName = getAppName();
  const pinned = $derived(desktopPanes.leftOpen);
  let preview = $state(false);
  const compact = $derived(!pinned && !preview);
  const overlay = $derived(preview && !pinned);

  $effect(() => {
    if (pinned || rotation.idle) preview = false;
  });

  function previewNavigation(event: PointerEvent) {
    if (compact && event.pointerType === 'mouse') preview = true;
  }
</script>

<aside
  data-rotation-rail
  aria-label="Navigation"
  class="relative flex min-h-0 flex-1 flex-col"
  class:compact
  class:overlay
  style:width={overlay ? `${desktopPanes.widths.preview}px` : undefined}
  style:--rail-width="{desktopPanes.widths.left}px"
  onpointerleave={() => (preview = false)}
>
  <div class="surface bg-sidebar flex min-h-0 flex-1 flex-col pt-[env(safe-area-inset-top)]">
    <div class="toolbar flex shrink-0 gap-0.5 px-1">
      <PaneToggle onpointerenter={previewNavigation} />
      <div class="flex min-w-0 flex-1 gap-0.5">
        <Button
          variant="ghost"
          class={compact ? 'size-10 p-0' : 'mr-auto h-10 min-w-0 shrink gap-1.5 pr-0 pl-1 text-[21px] font-[680] tracking-[-0.05em]'}
          aria-label="Ask Manager"
          title="Ask Manager"
          onclick={showManager}
        >
          <img src="/pwa/icon-192.png" alt="" width="30" height="30" class="shrink-0 rounded-[9px]" />
          {#if !compact}<span class="truncate">{appName}</span>{/if}
        </Button>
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
    </div>
    <div role="presentation" class="flex min-h-0 flex-1 flex-col" onpointerenter={previewNavigation}>
      <div class="tree flex min-h-0 flex-1 flex-col" inert={compact} aria-hidden={compact ? 'true' : undefined}>
        <WorkspacePane />
      </div>
    </div>
    {#if rotation.idle}
      <div class="shrink-0 pl-1 [&>button]:mb-2">
        <QueueDrawer view={rotationView()} rail />
      </div>
    {/if}
  </div>
</aside>

<style>
  .overlay {
    z-index: 40;
    border-right: 1px solid var(--sidebar-border);
  }

  .overlay .surface {
    box-shadow: 8px 0 20px rgb(0 0 0 / 0.1);
  }

  .toolbar {
    padding-block: 8px 7px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 8px;
  }

  .compact .toolbar,
  .compact .toolbar > div {
    flex-direction: column;
    gap: 4px;
  }

  .compact .toolbar {
    min-height: 0;
    flex-shrink: 1;
    overflow-y: auto;
    scrollbar-width: none;
    border: none;
    padding-right: 0;
    margin: 0;
  }

  .compact .tree {
    display: none;
  }

  @media (prefers-reduced-motion: no-preference) {
    .overlay .surface {
      animation: expand 160ms ease-out;
    }
    @keyframes expand {
      from {
        clip-path: inset(0 calc(100% - var(--rail-width)) 0 0);
      }
      to {
        clip-path: inset(0);
      }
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
