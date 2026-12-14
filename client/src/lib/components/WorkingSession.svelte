<script lang="ts">
  import { SvelteMap } from 'svelte/reactivity';
  import type { SubagentNodeSnapshot } from '@pimote/shared';
  import type { Entry } from './rotation-view.js';
  import { agentGrid } from './agent-grid.js';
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

  const narrow = $derived(width < 554);
  const side = $derived(width >= 800 && width > height * 1.5);
  const layout = $derived.by(() => {
    const n = children.length;
    if (!n || width < 158) return { columns: 0, visible: 0 };
    if (narrow) {
      // Reserve a readable parent and include the gaps and outer padding in the chip budget.
      const columns = Math.min(n, Math.floor((width - 6) / 152));
      const rows = Math.floor((Math.min(height - 144, height * 0.4) - 6) / 84);
      return { columns, visible: Math.max(0, Math.min(n, columns * rows)) };
    }
    const w = width * (side ? 0.3 : 1) - 6;
    const h = height * (side ? 1 : 0.3) - 6;
    const rows = Math.floor(h / 84);
    const cols = Math.floor(w / 172);
    if (rows < 1 || cols < 1 || rows * cols < n) return { columns: 0, visible: 0 };
    const ideal = Math.round(Math.sqrt((n * w) / (2 * h)));
    return { columns: Math.min(n, cols, Math.max(Math.ceil(n / rows), ideal)), visible: n };
  });
  const shown = $derived(children.slice(0, layout.visible));
  const grid = $derived(shown.length ? agentGrid(shown.length, Math.ceil(shown.length / layout.columns), 78) : null);
  const hidden = $derived(nodes.length - shown.reduce((sum, child) => sum + 1 + (deeper.get(child.path[0]) ?? 0), 0));
</script>

<div class="session" class:side class:expanded={shown.length > 0} class:narrow bind:clientWidth={width} bind:clientHeight={height}>
  <WorkingAgent {entry} descendants={hidden} />
  {#if grid}
    <section aria-label={`Subagents of ${entry.name}`} style:grid-template={grid.tracks}>
      {#each shown as node, i (JSON.stringify([node.path, node.incarnation]))}
        <div class="tile" style:grid-column={`span ${grid.spans[i]}`}>
          <WorkingAgent {entry} {node} descendants={deeper.get(node.path[0])} />
        </div>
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
  .expanded.narrow {
    grid-template-rows: minmax(0, 1fr) minmax(30%, max-content);
  }
  .tile {
    min-width: 0;
    min-height: 0;
  }
  section {
    display: grid;
    padding: 6px;
    gap: 6px;
  }
</style>
