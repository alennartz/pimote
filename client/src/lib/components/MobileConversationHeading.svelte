<script lang="ts">
  import AgentIcon from '#lib/agents/AgentIcon.svelte';
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import { conversationEntry } from '#lib/agents/directory.js';
  import { Users } from '@lucide/svelte';
  import Folder from '@lucide/svelte/icons/folder';
  import { getAppName } from '#lib/branding.js';
  import { getConversationDisplayName, getWorkingDirectoryName } from '#lib/conversation-summary.js';
  import { getHarnessLabel } from '#lib/conversation-harness.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import ConversationRenameDialog from './ConversationRenameDialog.svelte';

  let child = $derived(conversationRegistry.viewedSubagentAttachment);
  let childNode = $derived.by(() => {
    const rootId = conversationRegistry.viewedConversationId;
    const path = rootId ? conversationRegistry.getSelectedSubagentPath?.(rootId) : null;
    return rootId && path ? conversationRegistry.getSubagentNode?.(rootId, path) : null;
  });
  let title = $derived(childNode ? childNode.path.join('/') : (getConversationDisplayName(conversationRegistry.viewed) ?? getAppName()));
  let rootTitle = $derived(child ? getConversationDisplayName(conversationRegistry.viewed) : null);
  let cwd = $derived(conversationRegistry.viewedConversation?.cwd);
  const entry = $derived(!child && conversationEntry(conversationRegistry.viewedConversationId));
  let directoryName = $derived(
    connection.managerLabel(conversationRegistry.viewedConversation?.workspacePath) ?? getWorkingDirectoryName(cwd, conversationRegistry.viewed?.workspace),
  );
  const harnessLabel = $derived(
    !entry && conversationRegistry.viewedConversation && !conversationRegistry.viewedConversation.durable ? getHarnessLabel(conversationRegistry.viewedConversation) : null,
  );
</script>

<div class="min-w-0 flex-1 leading-tight">
  {#if entry}
    <button type="button" class="block w-full text-left" aria-label="Manage {entry.name}" onclick={() => (homeNavigation.dialog = { kind: 'manage', id: entry.id })}>
      <span class="block truncate text-sm leading-4 font-semibold">{entry.name}</span>
      <span class="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1 text-[11px] leading-3">
        {#if 'members' in entry}
          <Users class="size-3 shrink-0" />{entry.members.length} {entry.members.length === 1 ? 'member' : 'members'}
        {:else}
          <AgentIcon id={entry.id} class="size-3.5 shrink-0" /><span class="truncate">{entry.description || '@' + entry.handle}</span>
        {/if}
      </span>
    </button>
  {:else if conversationRegistry.viewedConversationId && conversationRegistry.viewed && !conversationRegistry.viewed.durable && !child}
    <ConversationRenameDialog
      conversationId={conversationRegistry.viewed.conversationId}
      workspacePath={conversationRegistry.viewed.workspacePath}
      conversationName={conversationRegistry.viewed.conversationName}
      displayName={title}
    >
      {#snippet children({ openRenameDialog })}
        <button
          type="button"
          class="text-foreground hover:text-foreground block w-full truncate text-left text-sm leading-4 font-semibold select-none"
          title={`Rename conversation: ${title}`}
          onclick={openRenameDialog}
        >
          {title}
        </button>
      {/snippet}
    </ConversationRenameDialog>
  {:else}
    <div class="text-foreground truncate text-sm leading-4 font-semibold">{title}</div>
  {/if}
  {#if !entry && directoryName}
    <div class="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1 text-[11px] leading-3" title={cwd}>
      <Folder class="size-3 shrink-0" aria-hidden="true" />
      <span class="min-w-0 truncate">
        <span class="sr-only">Working directory: </span>{directoryName}{#if harnessLabel}
          · {harnessLabel}{/if}{#if child}
          · Child view{#if rootTitle}
            · {rootTitle}{/if}{/if}
      </span>
    </div>
  {:else if harnessLabel || rootTitle}
    <div class="text-muted-foreground mt-0.5 truncate text-[11px] leading-3">
      {harnessLabel}{#if rootTitle}{harnessLabel ? ' · ' : ''}Child view · {rootTitle}{/if}
    </div>
  {/if}
</div>
