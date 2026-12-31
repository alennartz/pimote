<script lang="ts">
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import { conversationEntry } from '#lib/agents/directory.js';
  import { UserRound, Users } from '@lucide/svelte';
  import Folder from '@lucide/svelte/icons/folder';
  import { getAppName } from '#lib/branding.js';
  import { getSessionDisplayName, getWorkingDirectoryName } from '#lib/session-summary.js';
  import { getHarnessLabel } from '#lib/session-harness.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import SessionRenameDialog from './SessionRenameDialog.svelte';

  let child = $derived(sessionRegistry.viewedSubagentAttachment);
  let childNode = $derived.by(() => {
    const rootId = sessionRegistry.viewedSessionId;
    const path = rootId ? sessionRegistry.getSelectedSubagentPath?.(rootId) : null;
    return rootId && path ? sessionRegistry.getSubagentNode?.(rootId, path) : null;
  });
  let title = $derived(childNode ? childNode.path.join('/') : (getSessionDisplayName(sessionRegistry.viewed) ?? getAppName()));
  let rootTitle = $derived(child ? getSessionDisplayName(sessionRegistry.viewed) : null);
  let cwd = $derived(sessionRegistry.viewedConversation?.cwd);
  const entry = $derived(!child && conversationEntry(sessionRegistry.viewedSessionId));
  let directoryName = $derived(connection.managerLabel(sessionRegistry.viewedConversation?.workspacePath) ?? getWorkingDirectoryName(cwd, sessionRegistry.viewed?.workspace));
  const harnessLabel = $derived(
    !entry && sessionRegistry.viewedConversation && !sessionRegistry.viewedConversation.durable ? getHarnessLabel(sessionRegistry.viewedConversation) : null,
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
          <UserRound class="size-3 shrink-0" /><span class="truncate">{entry.description || '@' + entry.handle}</span>
        {/if}
      </span>
    </button>
  {:else if sessionRegistry.viewedSessionId && sessionRegistry.viewed && !sessionRegistry.viewed.durable && !child}
    <SessionRenameDialog
      sessionId={sessionRegistry.viewed.sessionId}
      workspacePath={sessionRegistry.viewed.workspacePath}
      sessionName={sessionRegistry.viewed.sessionName}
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
    </SessionRenameDialog>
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
