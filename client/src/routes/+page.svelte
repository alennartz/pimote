<script lang="ts">
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import ActiveSessionBar from '#lib/components/ActiveSessionBar.svelte';
  import ManagerDraft from '#lib/components/ManagerDraft.svelte';
  import ManagerToolbar from '#lib/components/ManagerToolbar.svelte';
  import WorkspacePane from '#lib/components/WorkspacePane.svelte';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { appsStore } from '#lib/stores/apps-store.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
</script>

<ManagerToolbar />
{#if !serverCapabilities.apps && appsStore.loaded && appsStore.sync.status === 'error'}
  <div class="border-destructive/40 bg-destructive/10 text-destructive mx-4 mt-3 flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-sm" role="alert">
    <AlertTriangle class="mt-0.5 size-4 shrink-0" />
    <span>Apps are disabled, but existing routes can still be reachable. Cleanup will retry.</span>
  </div>
{/if}
{#if isMobileViewport()}
  <WorkspacePane />
{:else}
  <ManagerDraft />
{/if}
<div class="pb-[env(safe-area-inset-bottom)] md:px-3 md:pb-2"><ActiveSessionBar desktopQueue="draft" /></div>
