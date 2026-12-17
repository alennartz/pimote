<script lang="ts">
  import { formatForDisplay } from '@tanstack/svelte-hotkeys';
  import Apps from '@lucide/svelte/icons/blocks';
  import Search from '@lucide/svelte/icons/search';
  import Settings from '@lucide/svelte/icons/settings';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import Terminal from '@lucide/svelte/icons/terminal';
  import { getAppName } from '#lib/branding.js';
  import { homeNavigation, showWorkspaces } from '#lib/home/navigation.svelte.js';
  import { launchWorkspace } from '#lib/launcher/rotation-launcher.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { globalSettingsStore } from '#lib/stores/global-settings.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import { appsStore } from '#lib/stores/apps-store.svelte.js';
  import * as Dialog from './ui/dialog/index.js';
  import * as Popover from './ui/popover/index.js';
  import AppTiles from './AppTiles.svelte';
  import ManagerDraft from './ManagerDraft.svelte';
  import NewMenu from './NewMenu.svelte';
  import PaneToggle from './PaneToggle.svelte';

  const mobile = $derived(isMobileViewport());
  let managerOpen = $state(false);
  let appsOpen = $state(false);

  $effect(() => {
    if (!mobile) managerOpen = false;
    else if (homeNavigation.focusManager) {
      homeNavigation.focusManager = false;
      managerOpen = true;
    }
  });

  const appName = getAppName();
  const launcherShortcut = formatForDisplay('Mod+K');
  const button =
    'inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring md:size-10';

  function afterApps() {
    appsOpen = false;
    showWorkspaces({ kind: 'search' });
  }
</script>

{#snippet appLinks()}
  <AppTiles />
  <button type="button" class="hover:bg-accent text-muted-foreground mt-2 flex min-h-10 w-full items-center gap-2 rounded-md px-3 text-sm" onclick={afterApps}>
    <Search class="size-4" />Search apps
  </button>
{/snippet}

<header class="border-border flex min-h-12 shrink-0 items-center gap-1 border-b px-2 pt-[env(safe-area-inset-top)] md:min-h-14 md:px-3 md:pt-0">
  {#if !mobile}
    <PaneToggle side="left" />
    <span class="min-w-0 flex-1 truncate px-1 text-sm font-semibold">{appName} Manager</span>
  {/if}
  <button type="button" class="{button} md:order-last" title="Open Settings" aria-label="Open Settings" onclick={() => void globalSettingsStore.loadManifest()}>
    <Settings class="size-5 md:size-4" />
  </button>
  {#if mobile}
    <span class="min-w-0 flex-1 truncate text-sm font-semibold">{appName}</span>
    <Dialog.Root bind:open={managerOpen}>
      <Dialog.Trigger class="{button} w-auto gap-1.5 px-2 text-sm font-medium" aria-label="Ask Manager">
        <Sparkles class="size-4" />Ask Manager
      </Dialog.Trigger>
      <Dialog.Content class="top-auto bottom-0 w-full max-w-full translate-y-0 gap-0 rounded-b-none px-0 pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-w-full">
        <Dialog.Title class="px-4">Ask Manager</Dialog.Title>
        <ManagerDraft />
      </Dialog.Content>
    </Dialog.Root>
  {:else}
    <button
      type="button"
      class="{button} gap-2 md:w-auto md:px-2"
      title="Command palette ({launcherShortcut})"
      aria-label="Command palette"
      onclick={() => launchWorkspace({ view: 'global' })}
    >
      <Terminal class="size-4" /><kbd class="border-border hidden rounded border px-1.5 text-xs lg:inline">{launcherShortcut}</kbd>
    </button>
  {/if}
  {#if serverCapabilities.apps && appsStore.loaded && appsStore.apps.length}
    {#if mobile}
      <Dialog.Root bind:open={appsOpen}>
        <Dialog.Trigger class={button} title="Apps" aria-label="Apps"><Apps class="size-4" /></Dialog.Trigger>
        <Dialog.Content class="top-auto bottom-0 w-full max-w-full translate-y-0 rounded-b-none pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-w-full">
          <Dialog.Title>Apps</Dialog.Title>{@render appLinks()}
        </Dialog.Content>
      </Dialog.Root>
    {:else}
      <Popover.Root bind:open={appsOpen}>
        <Popover.Trigger class={button} title="Apps" aria-label="Apps"><Apps class="size-4" /></Popover.Trigger>
        <Popover.Content align="end" aria-label="Apps" class="max-h-[75dvh] w-[min(34rem,90vw)] overflow-y-auto p-2">{@render appLinks()}</Popover.Content>
      </Popover.Root>
    {/if}
  {/if}
  {#if mobile}<NewMenu />{/if}
</header>
