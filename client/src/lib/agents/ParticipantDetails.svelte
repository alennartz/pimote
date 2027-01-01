<script lang="ts">
  import { ChevronRight, Users } from '@lucide/svelte';
  import { hasConversationFeature } from '#lib/conversation-harness.js';
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { conversationEntry } from './directory.js';

  let { onClose, desktop }: { onClose: () => void; desktop: boolean } = $props();
  const current = $derived(conversationRegistry.viewed);
  const destination = $derived(conversationEntry(current?.conversationId));
  const members = $derived(
    destination && 'members' in destination ? destination.members : conversationDirectory.conversationId === current?.conversationId ? conversationDirectory.members : [],
  );
  const names = $derived(
    hasConversationFeature(current, 'sharedChat')
      ? (current?.chat?.participants ?? []).filter((name) => !members.some((member) => member.kind === 'human' && member.id === name))
      : [],
  );
  function manage(id: string) {
    onClose();
    homeNavigation.dialog = { kind: 'manage', id };
  }
</script>

{#if destination}
  <button type="button" class="hover:bg-accent flex min-h-11 w-full items-center gap-2 rounded-md text-left font-medium md:min-h-9" onclick={() => manage(destination.id)}>
    <Users class="text-muted-foreground size-4 shrink-0" />
    <span class="min-w-0 flex-1 truncate">Manage {destination.name}</span>
    <ChevronRight class="text-muted-foreground size-4 shrink-0" />
  </button>
{/if}
{#if members.length || names.length}
  <div class="flex flex-col gap-1 py-1.5" class:text-xs={desktop}>
    <span class="text-muted-foreground">In this conversation</span>
    {#each members as member (member.kind + ':' + member.id)}
      {@const agent = member.kind === 'agent' && conversationDirectory.agents.find((agent) => agent.id === member.id)}
      <button
        type="button"
        disabled={!agent}
        class="enabled:hover:bg-accent flex w-full min-w-0 items-center gap-2 rounded-md text-left enabled:min-h-11 md:enabled:min-h-8"
        onclick={() => manage(member.id)}
      >
        <span class="truncate">{member.name}</span>
        <span class="text-muted-foreground ml-auto truncate">@{member.handle}</span>
        {#if agent}<ChevronRight class="text-muted-foreground size-4 shrink-0" />{/if}
      </button>
    {/each}
    {#if names.length}<span class="wrap-anywhere">{names.join(' · ')}</span>{/if}
  </div>
{/if}
