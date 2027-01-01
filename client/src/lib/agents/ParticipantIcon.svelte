<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { ConversationMember } from '@pimote/shared';
  import User from '@lucide/svelte/icons/user';
  import Bot from '@lucide/svelte/icons/bot';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import UserRound from '@lucide/svelte/icons/user-round';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';

  let {
    id,
    kind = 'agent',
    workspacePath,
    class: className = 'size-4 shrink-0',
    fallback,
    defaultOnly = false,
  }: ({ id: string; workspacePath?: never } | { workspacePath: string; id?: never }) & {
    kind?: ConversationMember['kind'];
    class?: string;
    fallback?: Snippet;
    defaultOnly?: boolean;
  } = $props();
  const agent = $derived.by(() => {
    if (kind !== 'agent') return;
    return conversationDirectory.agents.find((entry) =>
      workspacePath !== undefined ? entry.workspacePath === workspacePath : entry.id === id || connection.publicConversationId(entry.id) === id,
    );
  });
  const custom = $derived.by(() => {
    if (defaultOnly) return;
    if (kind === 'human' && id) return conversationDirectory.icon('human', id);
    if (agent) return conversationDirectory.icon('agent', agent.id);
  });
  let failed = $state<string>();
</script>

{#snippet icon(src?: string)}
  {#if src && src !== failed}
    <img class="object-contain {className}" alt="" {src} draggable="false" onerror={() => (failed = src)} />
  {:else if kind === 'human'}
    <User class={className} aria-hidden="true" />
  {:else if kind === 'coding'}
    <Bot class={className} aria-hidden="true" />
  {:else if connection.managerLabel(workspacePath ?? agent?.workspacePath)}
    <Sparkles class={className} aria-hidden="true" />
  {:else if fallback}
    {@render fallback()}
  {:else}
    <UserRound class={className} aria-hidden="true" />
  {/if}
{/snippet}

{#if custom}
  {#await custom}
    {@render icon()}
  {:then src}
    {@render icon(src)}
  {/await}
{:else}
  {@render icon()}
{/if}
