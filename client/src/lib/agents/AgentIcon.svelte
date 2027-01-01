<script lang="ts">
  import type { Snippet } from 'svelte';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import UserRound from '@lucide/svelte/icons/user-round';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';

  let {
    id,
    workspacePath,
    class: className = 'size-4 shrink-0',
    fallback,
    defaultOnly = false,
  }: ({ id: string; workspacePath?: never } | { workspacePath: string; id?: never }) & {
    class?: string;
    fallback?: Snippet;
    defaultOnly?: boolean;
  } = $props();
  const agent = $derived(
    conversationDirectory.agents.find((entry) =>
      workspacePath !== undefined ? entry.workspacePath === workspacePath : entry.id === id || connection.publicConversationId(entry.id) === id,
    ),
  );
  const custom = $derived(!defaultOnly && agent && conversationDirectory.agentIcon(agent.id));
  let failed = $state<string>();
</script>

{#snippet icon(src?: string)}
  {#if src && src !== failed}
    <img class="object-contain {className}" alt="" {src} draggable="false" onerror={() => (failed = src)} />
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
