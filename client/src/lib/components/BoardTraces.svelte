<script lang="ts">
  import { onMount } from 'svelte';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { sessionRegistry, subagentPathKey } from '#lib/stores/session-registry.svelte.js';
  import { mentionRoute, type Tile } from './mention-route.js';

  let { sessionId, parentPath, parent, group }: { sessionId: string; parentPath: readonly string[]; parent: HTMLElement; group: HTMLElement } = $props();
  type Trace = ReturnType<typeof mentionRoute> & { source?: Tile; target: Tile };
  let traces = $state.raw<Trace[]>([]);

  onMount(() =>
    connection.onEvent((event) => {
      if (event.type !== 'subagent_board_post' || event.sessionId !== sessionId || document.hidden) return;
      const { post } = event;
      if (post.kind !== 'post' || !post.mentions.length || post.author === 'user' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      const board = sessionRegistry.subagentRoots[sessionId]?.boards.teams.find((team) => team.boardId === post.boardId);
      if (!board || subagentPathKey(board.parentPath) !== subagentPathKey(parentPath)) return;

      const origin = parent.getBoundingClientRect();
      if (origin.top >= window.innerHeight || group.getBoundingClientRect().bottom <= 0) return;
      function box(element: Element): Tile {
        const rect = element.getBoundingClientRect();
        return { x: rect.x - origin.x, y: rect.y - origin.y, width: rect.width, height: rect.height };
      }
      const children = Array.from(group.children);
      function member(name: string) {
        const element = name === 'parent' ? parent : children.find((child) => child.getAttribute('data-member') === name);
        if (element) return box(element);
      }
      const source = member(post.author);
      if (!source) return;
      const area = box(group);
      const gap = parseFloat(getComputedStyle(group).columnGap) / 2;
      const arrivals: Trace[] = [];
      for (const name of post.mentions) {
        if (name === post.author) continue;
        const target = member(name);
        if (target) arrivals.push({ source: arrivals.length ? undefined : source, target, ...mentionRoute(source, target, area, gap) });
      }
      if (!arrivals.length) return;
      traces = [...traces, ...arrivals];
    }),
  );
</script>

{#snippet glow(tile: Tile, arrival?: Trace)}
  <div
    class="glow"
    class:send={!arrival}
    style:left="{tile.x}px"
    style:top="{tile.y}px"
    style:width="{tile.width}px"
    style:height="{tile.height}px"
    onanimationend={arrival ? () => (traces = traces.filter((item) => item !== arrival)) : undefined}
  ></div>
{/snippet}

{#each traces as trace (trace)}
  <div class="trace" aria-hidden="true" style:--travel="{trace.duration}ms">
    {#if trace.source}{@render glow(trace.source)}{/if}
    <svg width="100%" height="100%" fill="none" stroke="currentColor" stroke-linecap="round">
      <g>
        {#each [1, 0.85, 0.7, 0.56, 0.43, 0.31, 0.2, 0.1] as size (size)}
          <path d={trace.d} pathLength="1000" style:--dash={size * trace.tail * 1000} stroke-width={2.6 - size} opacity={0.35 - size * 0.28} />
        {/each}
        <path d={trace.d} pathLength="1000" style:--dash={0.1} stroke-width="6" />
        <path d={trace.d} pathLength="1000" style:--dash={0.1} stroke-width="3.5" stroke="var(--card-foreground)" />
      </g>
    </svg>
    {@render glow(trace.target, trace)}
  </div>
{/each}

<style>
  .trace {
    position: absolute;
    inset: 0;
    pointer-events: none;
    color: color-mix(in oklab, var(--status-active) 65%, var(--card-foreground));
    --halo: color-mix(in oklab, var(--status-active) 85%, var(--muted-foreground));
  }
  g {
    filter: drop-shadow(0 0 3px var(--halo)) drop-shadow(0 0 7px var(--halo));
    animation: dissolve 220ms var(--travel) forwards;
  }
  path {
    stroke-dasharray: var(--dash) 2000;
    animation: travel var(--travel) linear both;
  }
  .glow {
    position: absolute;
    border-radius: calc(var(--radius) + 3px);
    box-shadow:
      inset 0 0 0 1.5px currentColor,
      inset 0 0 24px color-mix(in oklab, var(--halo) 23%, transparent),
      0 0 10px color-mix(in oklab, var(--halo) 45%, transparent);
    animation: flash 880ms ease-out var(--travel) both;
    --peak: 0.75;
  }
  .send {
    animation-duration: 520ms;
    animation-delay: 0ms;
    --peak: 0.35;
  }
  @keyframes travel {
    from {
      stroke-dashoffset: calc(var(--dash) * 1px);
    }
    to {
      stroke-dashoffset: calc(var(--dash) * 1px - 1000px);
    }
  }
  @keyframes flash {
    0%,
    100% {
      opacity: 0;
    }
    12% {
      opacity: var(--peak);
    }
  }
  @keyframes dissolve {
    to {
      opacity: 0;
    }
  }
</style>
