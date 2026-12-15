<script lang="ts">
  import { onMount } from 'svelte';
  import { connection } from '#lib/stores/connection.svelte.js';
  import type { TeamBoard } from '#lib/stores/team-boards.svelte.js';
  import { mentionRoute, type Tile } from './mention-route.js';

  let { board, parent, group }: { board: TeamBoard; parent: HTMLElement; group: HTMLElement } = $props();
  type Trace = ReturnType<typeof mentionRoute> & { source?: Tile; target: Tile };
  let traces = $state.raw<Trace[]>([]);

  // Listen to live deliveries only. Reconnect history arrives inside buffered_events.
  onMount(() => {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    return connection.onEvent((event) => {
      if (event.type !== 'subagent_board_post' || event.sessionId !== board.sessionId || event.post.boardId !== board.boardId) return;
      const { post } = event;
      if (post.kind !== 'post' || !post.mentions.length || post.author === 'user' || document.hidden || reduced?.matches) return;

      const origin = parent.getBoundingClientRect();
      const region = group.getBoundingClientRect();
      if (origin.top >= window.innerHeight || region.bottom <= 0) return;
      function box(rect: DOMRect): Tile {
        return { x: rect.x - origin.x, y: rect.y - origin.y, width: rect.width, height: rect.height };
      }
      const children = Array.from(group.children);
      function member(name: string) {
        if (name === 'parent') return box(origin);
        const child = children.find((element) => element.getAttribute('data-member') === name);
        if (child) return box(child.getBoundingClientRect());
      }
      const source = member(post.author);
      if (!source) return;
      const area = box(region);
      const gap = parseFloat(getComputedStyle(group).columnGap) / 2;
      const arrivals: Trace[] = [];
      for (const name of post.mentions) {
        if (name === post.author) continue;
        const target = member(name);
        if (target) arrivals.push({ source: arrivals.length ? undefined : source, target, ...mentionRoute(source, target, area, gap) });
      }
      if (!arrivals.length) return;
      traces = [...traces, ...arrivals];
    });
  });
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
