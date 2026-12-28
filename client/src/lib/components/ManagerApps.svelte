<script lang="ts">
  import Apps from '@lucide/svelte/icons/blocks';
  import Search from '@lucide/svelte/icons/search';
  import { showWorkspaces } from '#lib/home/navigation.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { appsStore } from '#lib/stores/apps-store.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import AppTiles from './AppTiles.svelte';
  import HomeDrawer from './HomeDrawer.svelte';
  import * as Dialog from './ui/dialog/index.js';

  let dialogOpen = $state(false);

  function searchApps() {
    dialogOpen = false;
    showWorkspaces({ kind: 'search', query: '' });
  }
</script>

{#snippet appLinks()}
  <AppTiles />
  <button type="button" class="hover:bg-accent text-muted-foreground mt-2 flex min-h-10 w-full items-center gap-2 rounded-md px-3 text-sm" onclick={searchApps}>
    <Search class="size-4" />Search apps
  </button>
{/snippet}

{#if serverCapabilities.apps && appsStore.loaded && appsStore.apps.length}
  {#if isMobileViewport()}
    <Dialog.Root bind:open={dialogOpen}>
      <Dialog.Trigger
        class="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md focus-visible:ring-2"
        title="Apps"
        aria-label="Apps"
      >
        <Apps class="size-4" />
      </Dialog.Trigger>
      <Dialog.Content class="top-auto bottom-0 w-full max-w-full translate-y-0 rounded-b-none pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-w-full">
        <Dialog.Title>Apps</Dialog.Title>{@render appLinks()}
      </Dialog.Content>
    </Dialog.Root>
  {:else}
    <HomeDrawer title="Apps" icon={Apps} class="ml-auto" width="w-[22rem]">
      <div class="[scrollbar-width:thin] overflow-y-auto overscroll-contain p-2">{@render appLinks()}</div>
    </HomeDrawer>
  {/if}
{/if}
