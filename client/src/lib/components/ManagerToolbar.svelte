<script lang="ts">
  import Settings from '@lucide/svelte/icons/settings';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import { getAppName } from '#lib/branding.js';
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import { globalSettingsStore } from '#lib/stores/global-settings.svelte.js';
  import * as Dialog from './ui/dialog/index.js';
  import ManagerApps from './ManagerApps.svelte';
  import ManagerDraft from './ManagerDraft.svelte';
  import NewMenu from './NewMenu.svelte';

  let managerOpen = $state(false);

  $effect(() => {
    if (homeNavigation.focusManager) {
      homeNavigation.focusManager = false;
      managerOpen = true;
    }
  });

  const appName = getAppName();
  const button =
    'inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring';
</script>

<header class="border-border flex min-h-12 shrink-0 items-center gap-1 border-b px-2 pt-[env(safe-area-inset-top)]">
  <button type="button" class={button} title="Open Settings" aria-label="Open Settings" onclick={() => void globalSettingsStore.loadManifest()}>
    <Settings class="size-5" />
  </button>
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
  <ManagerApps />
  <NewMenu />
</header>
