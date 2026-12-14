<script lang="ts">
  import Cpu from '@lucide/svelte/icons/cpu';
  import Folder from '@lucide/svelte/icons/folder';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import Users from '@lucide/svelte/icons/users';
  import { watchBranchPreview } from '#lib/change-history/branch-preview.svelte.js';
  import { gitLabel } from '#lib/change-history/git-label.js';
  import { formatTokenCount, getContextTone } from '#lib/session-summary.js';
  import type { SubagentNodeSnapshot } from '@pimote/shared';
  import { sessionRegistry, type PerSessionState } from '#lib/stores/session-registry.svelte.js';
  import { formatCacheHitRate, usageBreakdownForNode, usageTokensForNode } from '#lib/usage-summary.js';
  import CostBreakdownDetails from './CostBreakdownDetails.svelte';
  import type { Entry } from './rotation-view.js';

  let { entry, node, conversation, compact }: { entry: Entry; node?: SubagentNodeSnapshot; conversation?: PerSessionState; compact: boolean } = $props();
  const rootId = $derived(entry.id);
  const childId = $derived(node?.sessionId);
  const root = $derived(sessionRegistry.subagentRoots[rootId]);
  const cwd = $derived(node?.cwd ?? conversation?.cwd ?? conversation?.workspacePath);
  const model = $derived(conversation?.model?.name ?? node?.model);
  const thinking = $derived(conversation?.thinkingLevel ?? node?.thinkingLevel);
  const checkout = $derived(conversation ?? (cwd && cwd === entry.session.cwd ? entry.session : null));
  const gitScope = $derived(checkout?.gitScope);
  const branch = $derived(gitLabel(checkout?.gitBranch, gitScope));
  const changes = watchBranchPreview(
    () => ({ sessionId: rootId, childSessionId: childId }),
    () => gitScope !== 'none',
  );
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
  const percent = $derived(conversation?.contextUsage?.percent ?? node?.contextFill);
  const capacity = $derived(conversation?.contextUsage?.contextWindow);
  const total = $derived(node ? node.usage?.cost : entry.session.lifetimeCostUsd);
  const breakdown = $derived(node ? node.usage && usageBreakdownForNode(node.usage) : entry.session.usageBreakdown);
  const tokens = $derived(breakdown?.tokens ?? (node?.usage && usageTokensForNode(node.usage)));
  const cache = $derived(tokens && formatCacheHitRate(tokens));
  const participants = $derived(entry.session.chat?.participants ?? []);
</script>

<span class="facts" class:compact>
  <span class="min-w-0">
    <span class="caption">
      {node ? 'Subagent' : 'Session'}
      {#if node?.usage}<span>{node.usage.turns} {node.usage.turns === 1 ? 'turn' : 'turns'}</span>
      {:else if conversation?.messageCount}<span>{conversation.messageCount} {conversation.messageCount === 1 ? 'message' : 'messages'}</span>{/if}
    </span>
    {#if model}
      <span class="fact">
        <Cpu /><span class="truncate" title={model}>{model}</span>{#if thinking && thinking !== 'off'}<span class="text-muted-foreground">· {thinking}</span>{/if}
      </span>
    {/if}
    {#if cwd}<span class="fact" title={cwd}><Folder /><span class="truncate">{cwd}</span></span>{/if}
    {#if !node && participants.length > 1}<span class="fact"><Users /><span class="truncate">{participants.join(', ')}</span></span>{/if}
    {#if !node && root?.nodes.length}
      <span class="fact">
        <Users />{root.nodes.length}
        {root.nodes.length === 1 ? 'subagent' : 'subagents'}{#if root.boards.unread}
          · {root.boards.unread} unread{/if}
      </span>
    {/if}
    {#if branch || files}
      <span class="fact"><GitBranch /><span class="truncate" title={branch ?? undefined}>{branch ?? 'Session changes'}</span></span>
      <span title={files ? `Recorded file changes since the session baseline: ${files}` : undefined} class="text-muted-foreground block h-[1lh] truncate pl-[22px]">{files}</span>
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
    border-top: 1px solid var(--border);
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
  @container (width >= 940px) {
    .facts {
      grid-template-columns: minmax(0, 1fr);
      align-content: start;
      grid-column: 2;
      grid-row: 3;
      border-top: none;
      margin-top: clamp(5px, 2.5cqh, 24px);
      border-left: 1px solid var(--border);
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
  }
</style>
