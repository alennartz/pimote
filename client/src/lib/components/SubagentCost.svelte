<script lang="ts">
  import type { AgentPath, SubagentUsage } from '@pimote/shared';
  import { formatCacheHitRate, usageBreakdownForNode, usageTokensForNode } from '#lib/usage-summary.js';
  import { formatCostUsd } from '#lib/cost-disclosure.js';
  import CostBreakdownDetails from './CostBreakdownDetails.svelte';
  import * as Popover from './ui/popover/index.js';

  let { agents }: { agents: readonly { path: AgentPath; usage?: SubagentUsage }[] } = $props();
  const entries = $derived(agents.flatMap(({ path, usage }) => (usage ? [{ path, usage }] : [])));
  const cost = $derived(formatCostUsd(entries.reduce((sum, entry) => sum + entry.usage.cost, 0)));
</script>

{#if entries.length && cost}
  <Popover.Root>
    <Popover.Trigger
      class="subagent-usage hover:bg-background hover:text-foreground shrink-0 cursor-pointer rounded-md px-1.5 py-1 text-xs tabular-nums"
      aria-label={`Agent usage: ${cost}`}
    >
      {cost}
    </Popover.Trigger>
    <Popover.Content align="end" role="dialog" aria-label="Agent usage" class="max-h-[65dvh] w-72 max-w-[calc(100vw-1rem)] space-y-4 overflow-x-hidden overflow-y-auto p-3">
      {#each entries as { path, usage } (path.join('/'))}
        {@const cache = formatCacheHitRate(usage)}
        <section>
          <h3 class="text-sm font-medium [overflow-wrap:anywhere]">{path.join('/') || 'Root'}</h3>
          <div class="text-muted-foreground mb-2 text-xs">{usage.turns} {usage.turns === 1 ? 'turn' : 'turns'}{cache ? ` · cache: ${cache}` : ''}</div>
          <CostBreakdownDetails totalCostUsd={usage.cost} breakdown={usageBreakdownForNode(usage)} tokenBreakdown={usageTokensForNode(usage)} />
        </section>
      {/each}
    </Popover.Content>
  </Popover.Root>
{/if}
