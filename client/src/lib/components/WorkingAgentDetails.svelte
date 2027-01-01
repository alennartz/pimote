<script lang="ts">
  import Cpu from '@lucide/svelte/icons/cpu';
  import Folder from '@lucide/svelte/icons/folder';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import InlineUser from './InlineUser.svelte';
  import { watchBranchPreview } from '#lib/change-history/branch-preview.svelte.js';
  import { gitLabel } from '#lib/change-history/git-label.js';
  import { formatTokenCount, getContextTone } from '#lib/conversation-summary.js';
  import type { SubagentNodeSnapshot } from '@pimote/shared';
  import type { PerConversationState } from '#lib/stores/conversation-registry.svelte.js';
  import { hasConversationFeature } from '#lib/conversation-harness.js';
  import { conversationUsage, formatCacheHitRate, usageBreakdownForNode, usageTokensForNode } from '#lib/usage-summary.js';
  import CostBreakdownDetails from './CostBreakdownDetails.svelte';
  import type { Entry } from './rotation-view.js';

  let { entry, node, conversation, sidebar, compact }: { entry: Entry; node?: SubagentNodeSnapshot; conversation?: PerConversationState; sidebar: boolean; compact: boolean } =
    $props();
  const rootId = $derived(entry.id);
  const childId = $derived(node?.conversationId);
  const cwd = $derived(node?.cwd ?? conversation?.cwd ?? conversation?.workspacePath);
  const model = $derived(conversation?.model?.name ?? node?.model);
  const thinking = $derived(conversation?.thinkingLevel ?? node?.thinkingLevel);
  const checkout = $derived(conversation ?? (cwd && cwd === entry.conversation.cwd ? entry.conversation : null));
  const gitScope = $derived(checkout?.gitScope);
  const showChanges = $derived(gitScope !== 'none' && hasConversationFeature(conversation ?? entry.conversation, 'changeHistory'));
  const branch = $derived(showChanges ? gitLabel(checkout?.gitBranch, gitScope) : null);
  const changes = watchBranchPreview(() => (showChanges ? { conversationId: rootId, childConversationId: childId } : null));
  const files = $derived.by(() => {
    const repos = changes.preview?.repositories;
    if (!repos?.length) return null;
    const counts = repos.flatMap(({ counts }) => (counts ? [counts] : []));
    if (!counts.length) return 'Capture unavailable';
    const parts = [];
    for (const [field, label] of [
      ['addedFiles', 'added'],
      ['modifiedFiles', 'modified'],
      ['deletedFiles', 'deleted'],
      ['renamedFiles', 'renamed'],
    ] as const) {
      const count = counts.reduce((sum, repo) => sum + repo[field], 0);
      if (count) parts.push(`${count} ${label}`);
    }
    if (counts.length < repos.length || counts.some((repo) => repo.unknownContents)) parts.push('Partial capture');
    return parts.join(' · ') || 'No recorded changes';
  });
  const usage = $derived(conversationUsage(entry.conversation, null));
  const percent = $derived(node ? (conversation?.contextUsage?.percent ?? node.contextFill) : usage.percent);
  const capacity = $derived((node ? conversation?.contextUsage : usage.context)?.contextWindow);
  const total = $derived(node ? node.usage?.cost : usage.totalCostUsd);
  const breakdown = $derived(node ? node.usage && usageBreakdownForNode(node.usage) : usage.breakdown);
  const tokens = $derived(node ? node.usage && usageTokensForNode(node.usage) : usage.tokenBreakdown);
  const cache = $derived(tokens && formatCacheHitRate(tokens));
  const participants = $derived(hasConversationFeature(entry.conversation, 'sharedChat') ? (entry.conversation.chat?.participants ?? []) : []);
</script>

<span class="facts" class:sidebar class:compact>
  <span class="min-w-0">
    <span class="caption">
      {node ? 'Subagent' : 'Conversation'}
      {#if node?.usage}<span>{node.usage.turns} {node.usage.turns === 1 ? 'turn' : 'turns'}</span>
      {:else if conversation?.messageCount}<span>{conversation.messageCount} {conversation.messageCount === 1 ? 'message' : 'messages'}</span>{/if}
    </span>
    {#if model}
      <span class="fact">
        <Cpu /><span class="truncate" title={model}>{model}</span>{#if thinking && thinking !== 'off'}<span class="text-muted-foreground">· {thinking}</span>{/if}
      </span>
    {/if}
    {#if cwd}<span class="fact" title={cwd}><Folder /><span class="truncate">{cwd}</span></span>{/if}
    {#if !node && participants.length > 1}<span class="fact">
        <span class="truncate">
          {#each participants as username, i (username)}{i ? ', ' : ''}<InlineUser {username} conversationId={rootId} />{/each}
        </span>
      </span>{/if}
    {#if branch || files}
      <span class="fact"><GitBranch /><span class="truncate" title={branch ?? undefined}>{branch ?? 'Conversation changes'}</span></span>
      <span title={files ? `Recorded file changes since the conversation baseline: ${files}` : undefined} class="text-muted-foreground block h-[1lh] truncate pl-[22px]">
        {files}
      </span>
    {/if}
    {#if percent != null}
      <span class="context" data-tone={getContextTone(percent)}>
        <span class="flex items-baseline justify-between gap-1">
          <span class="text-muted-foreground">Context</span><span class="text-base font-semibold">{Math.round(percent)}%{capacity ? ` of ${formatTokenCount(capacity)}` : ''}</span>
        </span>
        <span class="bg-border block h-1.5 overflow-hidden rounded-full">
          <span class="block h-full rounded-full bg-current" style:width={`${Math.min(percent, 100)}%`}></span>
        </span>
      </span>
    {/if}
  </span>
  {#if tokens && compact}
    <span class="text-muted-foreground flex justify-between gap-2">
      <span title="Input and output tokens">↑{formatTokenCount(tokens.input)} ↓{formatTokenCount(tokens.output)}</span>
      {#if cache}<span>{cache} cache hit</span>{/if}
    </span>
  {:else if tokens}
    <span class="min-w-0">
      <span class="caption">
        Usage {#if cache}<span>{cache} cache hit</span>{/if}
      </span>
      <CostBreakdownDetails totalCostUsd={total} {breakdown} tokenBreakdown={tokens} />
    </span>
  {/if}
</span>

<style>
  .facts {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(230px, 1fr);
    gap: clamp(16px, 4cqw, 42px);
    margin-top: 12px;
    padding-top: clamp(14px, 2.5cqh, 26px);
    font-size: clamp(12px, 1.7cqmin, 14px);
  }
  .caption {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
    font-size: 14px;
    font-weight: 600;
    margin-bottom: 10px;
  }
  .caption span {
    color: var(--quiet);
    font-size: 12px;
    font-weight: 450;
  }
  .fact {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 26px;
    white-space: nowrap;
  }
  .fact :global(svg) {
    flex: none;
    color: var(--quiet);
    width: 14px;
  }
  .context {
    display: grid;
    gap: 6px;
    margin-top: 14px;
    color: var(--status-streaming);
  }
  .context[data-tone='warning'] {
    color: var(--status-reconnecting);
  }
  .context[data-tone='critical'] {
    color: var(--error-foreground);
  }
  .sidebar {
    grid-template-columns: minmax(0, 1fr);
    align-content: start;
    grid-column: 2;
    grid-row: 3;
    margin-top: clamp(5px, 2.5cqh, 24px);
    padding: 0 0 0 var(--pad);
    gap: 26px;
  }
  .compact {
    gap: 10px;
  }
  .compact .caption {
    margin-bottom: 4px;
  }
  .compact .fact {
    height: 22px;
  }
  .compact .context {
    margin-top: 8px;
  }
</style>
