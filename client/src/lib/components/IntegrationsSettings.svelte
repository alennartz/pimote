<script lang="ts">
  import Plug from '@lucide/svelte/icons/plug';
  import SettingsGroup from '#lib/settings/SettingsGroup.svelte';
  import { onMount } from 'svelte';
  import type { GetIntegrationsResponseData, OpenConversationResponseData } from '@pimote/shared';
  import { Button } from '#lib/components/ui/button/index.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openNewConversation, conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';

  let { dirty, onopen }: { dirty: boolean; onopen: () => void } = $props();
  let integrations = $state<GetIntegrationsResponseData>();
  let error = $state('');
  let checking = $state(false);
  let opening = $state(false);
  const canAsk = $derived(connection.ready && !!connection.managerRoot && !dirty && !opening && !checking);

  onMount(() => void refresh());

  async function refresh() {
    checking = true;
    error = '';
    try {
      const response = await connection.send({ type: 'get_integrations' });
      const data = response.data as GetIntegrationsResponseData | undefined;
      if (!response.success || !data?.browser || !data.subagents) throw new Error(response.error || 'Could not check integrations.');
      integrations = data;
    } catch (cause) {
      integrations = undefined;
      error = cause instanceof Error ? cause.message : 'Could not check integrations.';
    } finally {
      checking = false;
    }
  }

  async function askManager(request: string) {
    if (!canAsk || !connection.managerRoot) return;
    opening = true;
    error = '';
    try {
      const response = await openNewConversation(connection.managerRoot);
      const conversationId = (response.data as OpenConversationResponseData | undefined)?.conversationId;
      const conversation = conversationId && conversationRegistry.conversations[conversationId];
      if (!response.success || !conversation) throw new Error(response.error || 'Could not open Manager.');
      conversationRegistry.setDraftText(conversation.conversationId, conversation.draftText ? `${conversation.draftText}\n\n${request}` : request);
      onopen();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Could not open Manager.';
    } finally {
      opening = false;
    }
  }
</script>

<div class="settings-list">
  <SettingsGroup title="Integration status" icon={Plug}>
    {#if integrations}
      {@const { browser, subagents } = integrations}
      <section class="flex flex-wrap items-center justify-between gap-2 py-5">
        <div>
          <h3 class="font-medium">agent-browser CLI</h3>
          <p class="text-muted-foreground mt-1 text-[0.8rem]">
            {browser.status === 'available' ? 'Available' : browser.status === 'missing' ? 'Not installed' : 'Incompatible'}{browser.version ? ` · ${browser.version}` : ''}
          </p>
        </div>
        {#if browser.status !== 'available'}
          {@const action = browser.status === 'missing' ? 'Install' : 'Update'}
          <Button
            size="sm"
            variant="outline"
            disabled={!canAsk}
            onclick={() =>
              askManager(
                `${action} Vercel's agent-browser CLI and its companion skill on the Pimote server. Preserve existing configuration, verify that Chromium launches, and check that Pimote detects the integration.`,
              )}
          >
            {action} via Manager
          </Button>
        {/if}
      </section>
      <section class="flex flex-wrap items-center justify-between gap-2 py-5">
        <div>
          <h3 class="font-medium">Interactive subagents</h3>
          <p class="text-muted-foreground mt-1 text-[0.8rem]">
            {#if subagents === 'available'}Provider available in an open conversation.
            {:else if subagents === 'missing'}No provider detected in open conversations. Try the my-pi subagents extension.
            {:else}Open a conversation and refresh to check for a provider.{/if}
          </p>
        </div>
        {#if subagents !== 'available'}
          <Button
            size="sm"
            variant="outline"
            disabled={!canAsk}
            onclick={() =>
              askManager(
                'Check for an interactive subagents provider for Pimote. If missing, install and enable the subagents extension from my-pi (https://github.com/alennartz/my-pi). Verify it works in a new conversation.',
              )}
          >
            Install via Manager
          </Button>
        {/if}
      </section>
      {#if browser.status !== 'available' || subagents !== 'available'}
        <p class="text-muted-foreground py-4 text-xs leading-normal">
          {#if dirty}Save your changes before opening Manager.
          {:else if !connection.ready || !connection.managerRoot}Manager is unavailable.
          {:else}Manager opens with a draft request. Review and send it to proceed.{/if}
        </p>
      {/if}
    {/if}
    {#if error}<p class="text-destructive py-4 text-sm" role="alert">{error}</p>{/if}
  </SettingsGroup>
  <div class="mt-3 flex justify-end">
    <Button variant="outline" size="sm" class="max-md:min-h-11" disabled={checking || opening} onclick={refresh}>{checking ? 'Checking…' : 'Refresh'}</Button>
  </div>
</div>
