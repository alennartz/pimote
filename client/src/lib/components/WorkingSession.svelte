<script lang="ts">
  import { SvelteMap } from 'svelte/reactivity';
  import type { SubagentNodeSnapshot } from '@pimote/shared';
  import type { Entry } from './rotation-view.js';
  import WorkingAgent from './WorkingAgent.svelte';

  let { entry, nodes }: { entry: Entry; nodes: SubagentNodeSnapshot[] } = $props();
  let width = $state(0);
  let height = $state(0);
  const children = $derived(nodes.filter((node) => node.path.length === 1));
  const deeper = $derived.by(() => {
    const counts = new SvelteMap<string, number>();
    for (const { path } of nodes) {
      if (path.length > 1) counts.set(path[0], (counts.get(path[0]) ?? 0) + 1);
    }
    return counts;
  });

  // Keep the shorter dimension intact. Only expand if every child can show a compact snapshot.
  const side = $derived(width >= 800 && width > height * 1.5);
  const columns = $derived.by(() => {
    const n = children.length;
    if (!n) return 0;
    const w = width * (side ? 0.3 : 1) - 6;
    const h = height * (side ? 1 : 0.3) - 6;
    const rows = Math.floor(h / 84);
    const cols = Math.floor(w / 172);
    if (rows < 1 || cols < 1 || rows * cols < n) return 0;
    const ideal = Math.round(Math.sqrt((n * w) / (2 * h)));
    return Math.min(n, cols, Math.max(Math.ceil(n / rows), ideal));
  });
  const hidden = $derived(columns ? nodes.length - children.reduce((sum, child) => sum + 1 + (deeper.get(child.path[0]) ?? 0), 0) : nodes.length);
</script>

<div class="session" class:side class:expanded={columns > 0} bind:clientWidth={width} bind:clientHeight={height}>
  <WorkingAgent {entry} descendants={hidden} />
  {#if columns}
    <section aria-label={`Subagents of ${entry.name}`} style:grid-template-columns={`repeat(${columns}, minmax(0, 1fr))`}>
      {#each children as node (JSON.stringify([node.path, node.incarnation]))}
        <WorkingAgent {entry} {node} descendants={deeper.get(node.path[0])} />
      {/each}
    </section>
  {/if}
</div>

<style>
  .session {
    width: 100%;
    height: 100%;
  }
  .expanded {
    display: grid;
    grid-template: 70% 30% / 100%;
    border-radius: calc(var(--radius) + 3px);
    background: color-mix(in oklab, var(--border) 55%, var(--card));
    box-shadow: 0 0 0 1px var(--border);
  }
  .expanded.side {
    grid-template: 100% / 70% 30%;
  }
  section {
    display: grid;
    grid-auto-rows: minmax(0, 1fr);
    padding: 6px;
    gap: 6px;
  }
</style>
