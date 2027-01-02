<script lang="ts">
  import InlineUser from '#lib/components/InlineUser.svelte';
  import InlineMention from '#lib/components/InlineMention.svelte';
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  import { ChevronRight, UserMinus, Users } from '@lucide/svelte';
  import { hasConversationFeature } from '#lib/conversation-harness.js';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { conversationEntry, manageEntry, type DirectoryEntry } from './directory.js';

  let { onClose, desktop }: { onClose: () => void; desktop: boolean } = $props();
  const current = $derived(conversationRegistry.viewed);
  const destination = $derived(conversationEntry(current?.conversationId));
  const members = $derived(
    destination && 'members' in destination ? destination.members : conversationDirectory.conversationId === current?.conversationId ? conversationDirectory.members : [],
  );
  const coding = $derived(members.some((member) => member.kind === 'coding'));
  let confirming = $state<string>();
  let busy = $state(false);
  let error = $state('');

  async function remove(agentId: string) {
    if (!current || busy) return;
    busy = true;
    error = '';
    try {
      await conversationDirectory.removeGuest(current.conversationId, agentId);
      confirming = undefined;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      busy = false;
    }
  }

  const names = $derived(
    hasConversationFeature(current, 'sharedChat')
      ? (current?.chat?.participants ?? []).filter((name) => !members.some((member) => member.kind === 'human' && member.id === name))
      : [],
  );
  function manage(entry: DirectoryEntry) {
    onClose();
    manageEntry(entry);
  }
</script>

{#if destination}
  <button type="button" class="hover:bg-accent flex min-h-11 w-full items-center gap-2 rounded-md text-left font-medium md:min-h-9" onclick={() => manage(destination)}>
    {#if 'members' in destination}<Users class="text-muted-foreground size-4 shrink-0" />{:else}<ParticipantIcon id={destination.id} />{/if}
    <span class="min-w-0 flex-1 truncate">Manage {destination.name}</span>
    <ChevronRight class="text-muted-foreground size-4 shrink-0" />
  </button>
{/if}
{#if members.length || names.length}
  <div class="flex flex-col gap-1 py-1.5" class:text-xs={desktop}>
    <span class="text-muted-foreground">In this conversation</span>
    {#each members as member (member.kind + ':' + member.id)}
      {@const agent = member.kind === 'agent' && conversationDirectory.agents.find((agent) => agent.id === member.id)}
      <div class="flex items-center gap-1">
        {#if coding && agent && confirming === member.id}
          <span class="min-w-0 flex-1 truncate">Remove <InlineMention {member} handle={member.handle} />?</span>
          <button type="button" class="hover:bg-accent min-h-11 rounded-md px-2 md:min-h-8" disabled={busy} onclick={() => (confirming = undefined)}>Cancel</button>
          <button type="button" class="text-destructive hover:bg-accent min-h-11 rounded-md px-2 md:min-h-8" disabled={busy} onclick={() => void remove(member.id)}>Remove</button>
        {:else}
          <button
            type="button"
            disabled={!agent}
            class="enabled:hover:bg-accent flex min-w-0 flex-1 items-center gap-2 rounded-md text-left enabled:min-h-11 md:enabled:min-h-8"
            onclick={() => manage(member)}
          >
            <ParticipantIcon kind={member.kind} id={member.id} />
            <span class="truncate">{member.name}</span>
            <span class="text-muted-foreground ml-auto truncate">@{member.handle}</span>
            {#if agent}<ChevronRight class="text-muted-foreground size-4 shrink-0" />{/if}
          </button>
          {#if coding && agent}
            <button
              type="button"
              class="text-muted-foreground hover:text-destructive hover:bg-accent grid size-11 shrink-0 place-items-center rounded-md md:size-8"
              aria-label="Remove {member.name} from chat"
              title="Remove {member.name} from chat"
              disabled={busy}
              onclick={() => {
                error = '';
                confirming = member.id;
              }}
            >
              <UserMinus class="size-4" />
            </button>
          {/if}
        {/if}
      </div>
      {#if error && confirming === member.id}<span class="text-destructive" role="alert">{error}</span>{/if}
    {/each}
    {#if names.length}<span class="wrap-anywhere">
        {#each names as username, i (username)}{i ? ' · ' : ''}<InlineUser {username} conversationId={current?.conversationId} />{/each}
      </span>{/if}
  </div>
{/if}
