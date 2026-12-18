<script lang="ts">
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import ListTodo from '@lucide/svelte/icons/list-todo';
  import ActiveSessionBar from '#lib/components/ActiveSessionBar.svelte';
  import DesktopQueueList from '#lib/components/DesktopQueueList.svelte';
  import HomeDrawer from '#lib/components/HomeDrawer.svelte';
  import ManagerApps from '#lib/components/ManagerApps.svelte';
  import ManagerDraft from '#lib/components/ManagerDraft.svelte';
  import ManagerToolbar from '#lib/components/ManagerToolbar.svelte';
  import RotationDecision from '#lib/components/RotationDecision.svelte';
  import { rotationView } from '#lib/components/rotation-view.js';
  import WorkspacePane from '#lib/components/WorkspacePane.svelte';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { appsStore } from '#lib/stores/apps-store.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';

  let queue = $state<DesktopQueueList>();
  const mobile = $derived(isMobileViewport());
</script>

{#if mobile}<ManagerToolbar />{/if}
{#if !serverCapabilities.apps && appsStore.loaded && appsStore.sync.status === 'error'}
  <div class="border-destructive/40 bg-destructive/10 text-destructive mx-4 mt-3 flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-sm" role="alert">
    <AlertTriangle class="mt-0.5 size-4 shrink-0" />
    <span>Apps are disabled, but existing routes can still be reachable. Cleanup will retry.</span>
  </div>
{/if}
{#if mobile}
  <WorkspacePane />
  <div class="pb-[env(safe-area-inset-bottom)]"><ActiveSessionBar /></div>
{:else}
  {@const view = rotationView()}
  <ManagerDraft>
    {#if view.entries.size}
      <HomeDrawer title="Work queue" icon={ListTodo} width="w-[268px]" onopen={() => queue?.focus()}>
        <DesktopQueueList bind:this={queue} {view} />
      </HomeDrawer>
    {/if}
    <ManagerApps />
  </ManagerDraft>
  <div class="px-3"><RotationDecision {view} /></div>
{/if}
