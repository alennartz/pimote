<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import { replyPreview } from '#lib/rich/interactive/replies.js';
  import type { ChatPendingMessage } from '@pimote/shared';
  import { hasSessionFeature } from '#lib/session-harness.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import AgentChip from './AgentChip.svelte';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import Undo2 from '@lucide/svelte/icons/undo-2';

  let loading = $state(false);
  const session = $derived(sessionRegistry.viewedConversation);
  const showUsernames = $derived(hasSessionFeature(session, 'sharedChat') && (session?.chat?.participants.length ?? 0) > 1);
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

{#snippet pendingGroup(label: string, messages: readonly ChatPendingMessage[])}
  {#if messages.length}
    <div role="group" aria-label={label} class="grid min-w-0 grid-cols-[5rem_minmax(0,1fr)] items-baseline gap-1">
      <p class="text-muted-foreground text-[13px] font-medium">{label}</p>
      {#each messages as message (message.submissionId)}
        {@const preview = replyPreview(message.message)}
        <div class="pending-message col-start-2 flex min-h-6 min-w-0 items-center gap-2 text-sm md:gap-2.5">
          {#if showUsernames}<AgentChip leading="user" path={[]} name={message.username} title={message.username} />{/if}
          <span class="min-w-0 flex-1 truncate" title={preview}>{preview || 'Image attachment'}</span>
          {#if message.username === userIdentity.connectionName}
            <button
              type="button"
              class="text-muted-foreground hover:bg-accent hover:text-foreground flex size-8 shrink-0 items-center justify-center rounded-md disabled:opacity-50"
              title="Recall message"
              aria-label={preview ? `Recall message: ${preview}` : 'Recall image attachment'}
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
    <section aria-label="Pending messages" class="bg-background max-h-36 shrink-0 overflow-y-auto">
      <div class="mx-auto grid grid-cols-1 gap-2 max-md:max-w-3xl max-md:px-4 max-md:py-2 md:pb-3">
        {@render pendingGroup('Steers', steering)}
        {@render pendingGroup('Follow-ups', followUps)}
        {#if failure && failure.sessionId === session.sessionId}<p class="text-destructive text-xs" role="alert">{failure.message}</p>{/if}
      </div>
    </section>
  {/if}
{:else if session?.durable && pending.length}
  <section aria-label="Pending messages" class="text-muted-foreground max-h-36 shrink-0 overflow-y-auto px-4 py-2 text-xs">
    {#each pending as message, index (index)}
      <p class="truncate" title={replyPreview(message)}>Queued · {replyPreview(message)}</p>
    {/each}
  </section>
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
          <p class="text-muted-foreground truncate text-left text-xs">{replyPreview(msg)}</p>
        {/each}
      </div>
      <span class="text-muted-foreground/60 mt-0.5 shrink-0 text-[10px]">tap to edit</span>
    </div>
  </button>
{/if}

<style>
  .pending-message :global([data-agent-chip]) {
    max-width: 35%;
    color: var(--primary);
    background: color-mix(in oklab, var(--primary) 15%, transparent);
    border: none;
  }
</style>
