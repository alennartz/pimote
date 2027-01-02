<script lang="ts">
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  import { ChevronRight, MessageSquare, Pencil } from '@lucide/svelte';
  import { untrack } from 'svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { openConversation, type DirectoryEntry } from './directory.js';
  import TeamEditor from './TeamEditor.svelte';

  let { id, onClose }: { id?: string; onClose: () => void } = $props();
  let editing = $state(untrack(() => !id));
  let busy = $state(false);
  let error = $state('');
  const team = $derived(conversationDirectory.teams.find((team) => team.id === id));
  const title = $derived(!id ? 'New team' : !team ? 'Team' : editing ? 'Edit team' : team.name);

  async function open(entry: DirectoryEntry) {
    busy = true;
    error = '';
    try {
      await openConversation(entry);
      onClose();
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not open conversation.';
    } finally {
      busy = false;
    }
  }
</script>

<Dialog.Root
  open
  onOpenChange={(value) => {
    if (!value) onClose();
  }}
>
  <Dialog.Content
    class="max-md:top-auto max-md:bottom-0 max-md:max-w-full max-md:translate-y-0 max-md:rounded-b-none max-md:pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-w-md"
  >
    <Dialog.Header class="flex-row items-center gap-3 pr-10">
      <Dialog.Title class="wrap-anywhere">{title}</Dialog.Title>
    </Dialog.Header>
    {#if id && !team}
      <p role="alert">{conversationDirectory.error || 'This conversation is unavailable.'}</p>
    {:else if editing}
      <TeamEditor {team} {onClose} />
    {:else if team}
      {#if error}<p class="text-destructive" role="alert">{error}</p>{/if}
      <div>
        {#if connection.publicConversationId(team.id) !== conversationRegistry.viewedConversationId}
          <Button variant="ghost" class="min-h-10 w-full justify-start" disabled={busy} onclick={() => void open(team)}><MessageSquare />Open conversation</Button>
        {/if}
      </div>
      <section>
        <div class="flex items-center justify-between border-b pl-2 font-semibold">
          Members
          <Button variant="ghost" size="icon" aria-label="Edit members" title="Edit members" onclick={() => (editing = true)}><Pencil /></Button>
        </div>
        {#each team.members as member (member.kind + ':' + member.id)}
          <button
            type="button"
            class="enabled:hover:bg-accent flex min-h-10 w-full items-center gap-2 rounded-lg px-2 text-left"
            disabled={member.kind !== 'agent' || !conversationDirectory.agents.some((agent) => agent.id === member.id)}
            onclick={() => (homeNavigation.dialog = { kind: 'agent', id: member.id })}
          >
            <ParticipantIcon kind={member.kind} id={member.id} />
            <span class="min-w-0 flex-1 truncate">{member.name}</span>
            <span class="text-muted-foreground max-w-1/2 truncate">@{member.handle}</span>
            {#if member.kind === 'agent'}<ChevronRight class="text-muted-foreground size-4 shrink-0" />{/if}
          </button>
        {/each}
      </section>
      <section>
        <div class="flex items-center justify-between border-b pl-2 font-semibold">
          Workspace affinity
          <Button variant="ghost" size="icon" aria-label="Edit workspace affinity" title="Edit workspace affinity" onclick={() => (editing = true)}><Pencil /></Button>
        </div>
        {#each team.workspaces as glob, i (i)}
          <div class="p-2 font-mono text-xs wrap-anywhere">{glob}</div>
        {:else}
          <Button variant="ghost" class="text-muted-foreground mt-1" onclick={() => (editing = true)}>Add workspace glob</Button>
        {/each}
      </section>
    {/if}
  </Dialog.Content>
</Dialog.Root>
