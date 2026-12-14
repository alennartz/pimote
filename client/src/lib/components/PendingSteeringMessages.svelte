<script lang="ts">
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { SvelteSet } from 'svelte/reactivity';
  import type { ChatPendingMessage } from '@pimote/shared';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import AgentChip from './AgentChip.svelte';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import Undo2 from '@lucide/svelte/icons/undo-2';

  let loading = $state(false);
  const session = $derived(sessionRegistry.viewedConversation);
  const showUsernames = $derived((session?.chat?.participants.length ?? 0) > 1);
  const pending = $derived(session?.pendingSteeringMessages ?? []);
  const steering = $derived(session?.chat?.pending.filter((message) => message.delivery === 'steer') ?? []);
  const followUps = $derived(session?.chat?.pending.filter((message) => message.delivery === 'followUp') ?? []);
  const recalling = new SvelteSet<string>();
  let failure = $state<{ sessionId: string; message: string }>();

  async function recall(message: ChatPendingMessage) {
    const sessionId = session?.sessionId;
    if (!sessionId || recalling.has(message.submissionId)) return;
    failure = undefined;
    recalling.add(message.submissionId);
    try {
      await sessionRegistry.recallChatMessage(sessionId, message);
    } catch (error) {
      failure = { sessionId, message: error instanceof Error ? error.message : 'Could not recall message' };
    } finally {
      recalling.delete(message.submissionId);
    }
  }

  async function dequeue() {
    const sessionId = session?.sessionId;
    if (!sessionId || loading) return;
    loading = true;
    try {
      await sessionRegistry.sendSurfaceCommand(sessionId, { type: 'dequeue_steering' });
    } catch (error) {
      console.error('Failed to dequeue steering messages:', error);
    } finally {
      loading = false;
    }
  }
</script>

{#snippet pendingGroup(label: string, timing: string, messages: readonly ChatPendingMessage[])}
  {#if messages.length}
    <div role="group" aria-label={label} class="grid min-w-0 gap-1 md:grid-cols-[86px_minmax(0,1fr)] md:items-baseline">
      <p class="text-muted-foreground text-xs md:text-[13px]">
        <span class="font-medium">{label}</span>{#if isMobileViewport()}
          · {timing}{/if}
      </p>
      {#each messages as message (message.submissionId)}
        <div class="pending-message flex min-w-0 items-center gap-2 text-xs md:col-start-2 md:min-h-6 md:gap-2.5 md:text-sm">
          {#if showUsernames}<AgentChip leading="user" path={[]} name={message.username} title={message.username} />{/if}
          <span class="min-w-0 flex-1 truncate" title={message.message}>{message.message || 'Image attachment'}</span>
          {#if message.username === userIdentity.connectionName}
            <button
              type="button"
              class="text-muted-foreground hover:bg-accent hover:text-foreground flex size-8 shrink-0 items-center justify-center rounded-md disabled:opacity-50"
              title="Recall message"
              aria-label={message.message ? `Recall message: ${message.message}` : 'Recall image attachment'}
              disabled={!connection.ready || recalling.has(message.submissionId)}
              onclick={() => void recall(message)}
            >
              <Undo2 class="size-4" aria-hidden="true" />
            </button>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
{/snippet}

{#if session?.chat}
  {#if steering.length || followUps.length || (failure && failure.sessionId === session.sessionId)}
    <section aria-label="Pending messages" class="border-border bg-background max-h-36 shrink-0 overflow-y-auto max-md:border-t">
      <div class="mx-auto grid grid-cols-1 gap-2 max-md:max-w-3xl max-md:px-4 max-md:py-2 md:pb-3">
        {@render pendingGroup('Steers', 'After the current turn', steering)}
        {@render pendingGroup('Follow-ups', 'When current work ends', followUps)}
        {#if failure && failure.sessionId === session.sessionId}<p class="text-destructive text-xs" role="alert">{failure.message}</p>{/if}
      </div>
    </section>
  {/if}
{:else if pending.length > 0}
  <button
    class="border-border bg-background hover:bg-accent/50 active:bg-accent w-full transition-colors max-md:border-t md:max-h-36 md:overflow-y-auto"
    onclick={dequeue}
    disabled={loading}
    title="Pull back pending steering messages for editing"
  >
    <div class="mx-auto flex items-start gap-2 px-4 py-2 max-md:max-w-3xl">
      <Undo2 class="text-muted-foreground mt-0.5 size-3.5 shrink-0" />
      <div class="flex min-w-0 flex-1 flex-col gap-0.5">
        {#each pending as msg, i (i)}
          <p class="text-muted-foreground truncate text-left text-xs">{msg}</p>
        {/each}
      </div>
      <span class="text-muted-foreground/60 mt-0.5 shrink-0 text-[10px]">tap to edit</span>
    </div>
  </button>
{/if}

<style>
  @media (width >= 48rem) {
    .pending-message :global([data-agent-chip]) {
      max-width: 35%;
      color: var(--primary);
      background: color-mix(in oklab, var(--primary) 15%, transparent);
      border: none;
    }
  }
</style>
