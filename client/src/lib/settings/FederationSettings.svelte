<script lang="ts">
  import { onMount } from 'svelte';
  import Network from '@lucide/svelte/icons/network';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import Route from '@lucide/svelte/icons/route';
  import Server from '@lucide/svelte/icons/server';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import CopyButton from '#lib/components/CopyButton.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import SettingsGroup from './SettingsGroup.svelte';
  import { fetchFederationStatus, type FederationStatus } from './federation.js';

  const controller = new AbortController();
  let status = $state.raw<FederationStatus | null>();
  let checking = $state(false);
  let failed = $state(false);
  let checkedAt = $state('');
  const names = $derived(new Map(status?.peers.map((peer) => [peer.id, peer.name])));
  const sharing = { none: 'Nothing', local: 'Local only', everything: 'Local and eligible origins' };

  onMount(() => {
    void refresh();
    return () => controller.abort();
  });

  async function refresh() {
    checking = true;
    failed = false;
    try {
      status = await fetchFederationStatus(controller.signal);
      checkedAt = new Date().toLocaleTimeString();
    } catch {
      status = undefined;
      failed = true;
    } finally {
      checking = false;
    }
  }

  function pathLabel(path: string[]) {
    return path
      .map((id) => {
        if (id === status?.id) return 'Local';
        const name = names.get(id);
        if (!name || name === 'Local' || status?.peers.some((peer) => peer.id !== id && peer.name === name)) return id;
        return name;
      })
      .join(' → ');
  }
</script>

{#snippet identity(id: string, online: boolean)}
  {@const name = names.get(id)}
  <div class="flex flex-wrap items-center justify-between gap-2">
    <h4 class="font-medium">
      {#if name && name !== id}{name}{:else}<code class="text-xs select-all">{id}</code>{/if}
    </h4>
    <span class="inline-flex items-center gap-1.5 text-xs font-medium {online ? 'text-status-connected' : 'text-status-reconnecting'}">
      <span class="size-1.5 rounded-full bg-current"></span>{online ? 'Online' : 'Offline'}
    </span>
  </div>
  {#if name && name !== id}<code class="text-muted-foreground mt-0.5 block text-xs select-all">{id}</code>{/if}
{/snippet}

<div class="settings-list text-sm wrap-anywhere">
  <SettingsGroup title="This server" icon={Server}>
    <div class="flex flex-wrap items-center justify-between gap-3 py-4">
      <div aria-live="polite">
        {#if status}
          <p class="font-medium">Local ID</p>
          <div class="my-1 flex items-center gap-2">
            <code class="text-xs select-all">{status.id}</code>
            <CopyButton text={status.id} title="Copy local ID" />
          </div>
          <p class="text-muted-foreground text-xs">Checked at {checkedAt}</p>
        {:else if status === null}
          <p>Federation is disabled on this server.</p>
        {:else if failed}
          <p role="alert" class="text-destructive">Couldn’t load federation status.</p>
        {:else}
          <p class="text-muted-foreground">Checking federation status…</p>
        {/if}
      </div>
      <Button variant="outline" size="sm" class="max-md:min-h-11" disabled={checking} onclick={refresh}>
        <RefreshCw class={checking ? 'motion-safe:animate-spin' : ''} />{failed ? 'Try again' : 'Refresh'}
      </Button>
    </div>
  </SettingsGroup>

  {#if status}
    {#if status.issues.length}
      <SettingsGroup title="Rejected paths and other issues" icon={TriangleAlert}>
        {#each status.issues as issue, i (i)}
          <p class="text-status-reconnecting py-3">{issue}</p>
        {/each}
      </SettingsGroup>
    {/if}

    <SettingsGroup title="Peers" icon={Network}>
      {#each status.peers as peer (peer.id)}
        <section class="py-4">
          {@render identity(peer.id, peer.online)}
          <dl class="mt-3 grid grid-cols-2 gap-3 text-[0.8rem] @lg:grid-cols-4">
            <div>
              <dt>Connection</dt>
              <dd>{peer.connection === 'dial' ? 'Outbound' : 'Inbound'}</dd>
            </div>
            <div>
              <dt>Import from peer</dt>
              <dd>{peer.import ? 'On' : 'Off'}</dd>
            </div>
            <div>
              <dt>Share with peer</dt>
              <dd>{sharing[peer.share]}</dd>
            </div>
            <div>
              <dt>Peer may reshare</dt>
              <dd>{peer.allowReshare ? 'Yes' : 'No'}</dd>
            </div>
            {#if peer.shareManager !== undefined}
              <div>
                <dt>Share Manager</dt>
                <dd>{peer.shareManager ? 'On' : 'Off'}</dd>
              </div>
            {/if}
            {#if peer.allowMessages !== undefined}
              <div>
                <dt>Allow messages</dt>
                <dd>{peer.allowMessages ? 'On' : 'Off'}</dd>
              </div>
            {/if}
          </dl>
        </section>
      {:else}
        <p class="text-muted-foreground py-4">No peers configured.</p>
      {/each}
    </SettingsGroup>

    <SettingsGroup title="Origins" icon={Route}>
      {#each status.origins as origin (origin.id)}
        <section class="py-4">
          {@render identity(origin.id, origin.path !== null)}
          <dl class="mt-3 grid gap-2 text-[0.8rem]">
            <div>
              <dt>Active path</dt>
              <dd>{origin.path ? pathLabel(origin.path) : 'None'}</dd>
            </div>
            {#if origin.alternatives.length}
              <div>
                <dt>{origin.alternatives.length === 1 ? 'Alternative' : 'Alternatives'}</dt>
                {#each origin.alternatives as path, i (i)}<dd>{pathLabel(path)}</dd>{/each}
              </div>
            {/if}
          </dl>
        </section>
      {:else}
        <p class="text-muted-foreground py-4">No known remote origins.</p>
      {/each}
    </SettingsGroup>
  {/if}
</div>

<style>
  dt {
    color: var(--settings-quiet);
    margin-bottom: 2px;
    font-size: 0.75rem;
  }
</style>
