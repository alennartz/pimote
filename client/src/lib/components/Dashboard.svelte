<script lang="ts">
  import { untrack, onMount } from 'svelte';
  import { globalSettingsStore } from '#lib/stores/global-settings.svelte.js';
  import { themeRuntime } from '#lib/stores/theme-store-runtime.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import Settings from '@lucide/svelte/icons/settings';
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';

  let viewport = $state<'desktop' | 'mobile'>('desktop');
  onMount(() => {
    const query = window.matchMedia('(max-width: 767px)');
    const updateViewport = () => {
      viewport = query.matches ? 'mobile' : 'desktop';
    };
    updateViewport();
    query.addEventListener('change', updateViewport);
    return () => query.removeEventListener('change', updateViewport);
  });
  import HomeToolbar from '#lib/components/HomeToolbar.svelte';
  import AppTiles from '#lib/components/AppTiles.svelte';
  import WorkspaceList from '#lib/components/WorkspaceList.svelte';
  import { isPlaceholderSessionId, submitManagerMessage, type ManagerSubmitPorts } from '#lib/manager-composer.js';
  import { closeOpenSwipeCard } from '#lib/components/SwipeableCard.svelte';
  import { appsStore } from '#lib/stores/apps-store.svelte.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openNewSession, sessionRegistry, switchToSession } from '#lib/stores/session-registry.svelte.js';

  let search = $state('');
  let scrollElement = $state<HTMLDivElement | null>(null);
  let managerMode = $state(false);
  let managerDraft = $state('');
  let managerBusy = $state(false);
  let managerReady = $derived(connection.ready && connection.managerRoot !== null);
  let globalSettingsDialogModule = $state<typeof import('./GlobalSettingsDialog.svelte') | null>(null);
  let globalSettingsDialogLoading = false;

  $effect(() => {
    if (!globalSettingsStore.open || globalSettingsDialogModule || globalSettingsDialogLoading) return;
    globalSettingsDialogLoading = true;
    void import('./GlobalSettingsDialog.svelte')
      .then((mod) => {
        globalSettingsDialogModule = mod;
      })
      .catch((error: unknown) => {
        console.error('Failed to load GlobalSettingsDialog:', error);
      })
      .finally(() => {
        globalSettingsDialogLoading = false;
      });
  });

  const managerPorts: ManagerSubmitPorts = {
    openManagerSession: async (managerRoot) => {
      const response = await openNewSession(managerRoot);
      const sessionId = (response.data as { sessionId?: string } | undefined)?.sessionId;
      return { success: response.success, ...(sessionId !== undefined ? { sessionId } : {}) };
    },
    sendMessage: async (sessionId, message) => {
      try {
        return (await connection.send({ type: 'submit_chat_message', sessionId, message, delivery: 'steer' })).success;
      } catch (e) {
        console.error('Failed to send Manager message:', e);
        return false;
      }
    },
    switchToSession,
  };

  async function submitManagerDraft(text: string): Promise<void> {
    const managerRoot = connection.managerRoot;
    if (!managerRoot || !managerReady) return;
    managerBusy = true;
    try {
      const viewed = sessionRegistry.viewed;
      const sent = await submitManagerMessage(
        {
          viewed: viewed ? { sessionId: viewed.sessionId } : undefined,
          viewedIsManager: viewed != null && !isPlaceholderSessionId(viewed.sessionId) && viewed.workspacePath === managerRoot,
          managerRoot,
          text,
        },
        managerPorts,
      );
      if (sent) managerDraft = '';
    } finally {
      managerBusy = false;
    }
  }

  $effect(() => {
    if (connection.status === 'connected') {
      untrack(() => {
        void workspaceStore.ensureLoaded();
      });
    }
  });
</script>

{#if globalSettingsDialogModule}
  <globalSettingsDialogModule.default store={globalSettingsStore} {viewport} themeStore={themeRuntime.store} />
{/if}

<Button
  variant="ghost"
  size="icon"
  class="settings-gear settings-gear-desktop hidden md:flex"
  aria-label="Open Settings"
  title="Open Settings"
  onclick={() => void globalSettingsStore.loadManifest()}
>
  <Settings class="size-7" />
</Button>

<div class="flex min-h-0 flex-1">
  <div class="flex min-h-0 flex-1 flex-col overflow-y-auto" bind:this={scrollElement} onscroll={closeOpenSwipeCard}>
    <div class="mx-auto flex w-full max-w-2xl flex-col gap-10 px-5 pt-12 pb-28 md:max-w-4xl md:pt-16">
      <div class="flex flex-col items-center gap-1.5">
        <div class="flex items-center gap-2.5">
          <img src="/pwa/icon-192.png" alt="" width="90" height="90" class="border-border size-[90px] rounded-xl border object-cover" />
          <span class="text-foreground text-4xl font-semibold tracking-tight">Pimote</span>
        </div>
      </div>

      <HomeToolbar bind:search bind:managerMode bind:managerDraft {managerReady} busy={managerBusy} onSubmitManager={submitManagerDraft} />

      {#if !serverCapabilities.apps && appsStore.loaded && appsStore.sync.status === 'error'}
        <div class="border-destructive/40 bg-destructive/10 text-destructive flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-sm" role="alert">
          <AlertTriangle class="mt-0.5 size-4 shrink-0" />
          <span>Apps are disabled, but existing routes can still be reachable. Cleanup will retry.</span>
        </div>
      {:else if serverCapabilities.apps && appsStore.loaded && appsStore.apps.length > 0}
        <AppTiles {search} />
      {/if}

      <section>
        <WorkspaceList {search} {scrollElement} />
      </section>
    </div>
  </div>
</div>

<style>
  :global(.settings-gear) {
    position: fixed;
    z-index: 20;
    border-radius: 50%;
  }
  :global(.settings-gear-desktop) {
    width: 3.5rem;
    height: 3.5rem;
    left: max(1.5rem, env(safe-area-inset-left));
    bottom: max(1.5rem, env(safe-area-inset-bottom));
  }
</style>
