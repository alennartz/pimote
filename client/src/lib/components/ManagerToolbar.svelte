<script lang="ts">
  import AgentIcon from '#lib/agents/AgentIcon.svelte';
  import Settings from '@lucide/svelte/icons/settings';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import { getAppName } from '#lib/branding.js';
  import { managerDraft } from '#lib/home/manager-draft.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { globalSettingsStore } from '#lib/stores/global-settings.svelte.js';

  import ManagerApps from './ManagerApps.svelte';

  import NewMenu from './NewMenu.svelte';

  const appName = getAppName();
  const button =
    'inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring';
</script>

<header class="border-border flex min-h-12 shrink-0 items-center gap-1 border-b px-2 pt-[env(safe-area-inset-top)]">
  <button type="button" class={button} title="Open Settings" aria-label="Open Settings" onclick={() => void globalSettingsStore.loadManifest()}>
    <Settings class="size-5" />
  </button>
  <span class="min-w-0 flex-1 truncate text-sm font-semibold">{appName}</span>
  <button
    type="button"
    class="{button} w-auto gap-1.5 px-2 text-sm font-medium"
    disabled={!connection.ready || !connection.managerRoot || managerDraft.busy}
    onclick={() => void managerDraft.open()}
  >
    {#if connection.managerRoot}
      <AgentIcon workspacePath={connection.managerRoot}>
        {#snippet fallback()}<Sparkles class="size-4" />{/snippet}
      </AgentIcon>
    {:else}
      <Sparkles class="size-4" />
    {/if}Ask Manager
  </button>
  <ManagerApps />
  <NewMenu />
</header>
{#if managerDraft.error}<p class="text-destructive p-2 text-sm" role="alert">{managerDraft.error}</p>{/if}
