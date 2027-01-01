<script lang="ts">
  import InlineUser from './InlineUser.svelte';
  import { onMount } from 'svelte';
  import type { ConversationInvitationEvent } from '@pimote/shared';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openExistingConversation } from '#lib/stores/conversation-registry.svelte.js';
  import { Button } from '#lib/components/ui/button/index.js';

  let invitations = $state<ConversationInvitationEvent[]>([]);
  const current = $derived(invitations[0]);
  let joining = $state(false);
  let error = $state('');

  onMount(() =>
    connection.onEvent((event) => {
      if (event.type !== 'conversation_invitation' || invitations.some((invitation) => invitation.conversationId === event.conversationId)) return;
      invitations.push(event);
    }),
  );

  function dismiss() {
    invitations.shift();
    error = '';
  }

  async function join() {
    if (!current || joining) return;
    joining = true;
    error = '';
    try {
      if (await openExistingConversation(current.conversationId, current.workspacePath, { switchTo: true })) dismiss();
      else error = 'Could not open this chat.';
    } finally {
      joining = false;
    }
  }
</script>

{#if current}
  <div data-mobile-layout-banner class="border-border bg-muted flex flex-wrap items-center gap-2 border-b px-4 py-2">
    <p role="status" class="text-foreground min-w-32 flex-1 text-sm break-words">
      <strong><InlineUser username={current.fromUser} conversationId={current.conversationId} /></strong> invited you to join <strong>{current.conversationName}</strong>.
    </p>
    <Button size="sm" disabled={joining || !connection.ready} onclick={() => void join()}>{joining ? 'Joining…' : 'Join'}</Button>
    <Button size="sm" variant="outline" disabled={joining} onclick={dismiss}>Dismiss</Button>
    {#if error}<p role="alert" class="text-destructive w-full text-sm">{error}</p>{/if}
  </div>
{/if}
