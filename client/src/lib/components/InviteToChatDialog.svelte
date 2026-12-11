<script lang="ts">
  import { onMount } from 'svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { connection } from '#lib/stores/connection.svelte.js';

  let { sessionId, onClose }: { sessionId: string; onClose: () => void } = $props();
  let users = $state<string[]>([]);
  let sent = $state<string[]>([]);
  let loading = $state(true);
  let sending = $state<string | null>(null);
  let error = $state('');

  async function load() {
    loading = true;
    error = '';
    users = [];
    try {
      const response = await connection.send({ type: 'list_session_invitees', sessionId });
      if (!response.success) throw new Error(response.error || 'Could not load connected users.');
      const data = response.data;
      if (!data || typeof data !== 'object' || !('users' in data) || !Array.isArray(data.users) || !data.users.every((user) => typeof user === 'string')) {
        throw new Error('Could not load connected users.');
      }
      users = data.users;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Could not load connected users.';
    } finally {
      loading = false;
    }
  }

  async function invite(user: string) {
    if (sending !== null || sent.includes(user)) return;
    sending = user;
    error = '';
    try {
      const response = await connection.send({ type: 'invite_to_session', sessionId, user });
      if (!response.success) throw new Error(response.error || 'Could not send the invitation.');
      sent = [...sent, user];
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Could not send the invitation.';
    } finally {
      sending = null;
    }
  }

  onMount(() => {
    void load();
  });
</script>

<Dialog.Root
  open
  onOpenChange={(open) => {
    if (!open) onClose();
  }}
>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title>Invite to chat</Dialog.Title>
      <Dialog.Description>Choose a connected user who is not in this chat.</Dialog.Description>
    </Dialog.Header>
    {#if loading}
      <p role="status" class="text-muted-foreground text-sm">Looking for connected users…</p>
    {:else if users.length}
      <ul class="max-h-[50dvh] space-y-1 overflow-y-auto">
        {#each users as user (user)}
          <li class="flex items-center justify-between gap-3">
            <span class="min-w-0 text-sm break-all">{user}</span>
            <Button variant="outline" disabled={sending !== null || sent.includes(user)} aria-label={`Invite ${user}`} onclick={() => void invite(user)}>
              {sent.includes(user) ? 'Invited' : sending === user ? 'Sending…' : 'Invite'}
            </Button>
          </li>
        {/each}
      </ul>
    {:else if !error}
      <p class="text-muted-foreground text-sm">No connected users to invite.</p>
    {/if}
    {#if error}<p role="alert" class="text-destructive text-sm">{error}</p>{/if}
    <Dialog.Footer>
      <Button variant="outline" disabled={loading || sending !== null} onclick={() => void load()}>Refresh</Button>
      <Button onclick={onClose}>Done</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
