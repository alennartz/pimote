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
      if (event.type !== 'subagent_board_post' || event.conversationId !== board.conversationId || event.post.boardId !== board.boardId) return;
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
    <svg
      style:left="{trace.x}px"
      style:top="{trace.y}px"
      width={trace.width}
      height={trace.height}
      viewBox="{trace.x} {trace.y} {trace.width} {trace.height}"
      fill="none"
      stroke="currentColor"
      stroke-linecap="round"
    >
      <g stroke="var(--halo)">
        <path d={trace.d} pathLength="1000" stroke-dasharray="{trace.tail * 800} 2000" stroke-width="18" opacity="0.08" />
        <path d={trace.d} pathLength="1000" stroke-dasharray="{trace.tail * 550} 2000" stroke-width="13" opacity="0.15" />
        <path d={trace.d} pathLength="1000" stroke-dasharray="{trace.tail * 320} 2000" stroke-width="9" opacity="0.28" />
      </g>
      {#each [1, 0.8, 0.6, 0.4, 0.2] as size (size)}
        <path d={trace.d} pathLength="1000" stroke-dasharray="{size * trace.tail * 1000} 2000" stroke-width={4.5 - size * 3} opacity={0.62 - size * 0.48} />
      {/each}
      <g stroke-dasharray="0.1 2000">
        <path d={trace.d} pathLength="1000" stroke-width="24" stroke="var(--halo)" opacity="0.18" />
        <path d={trace.d} pathLength="1000" stroke-width="12" opacity="0.5" />
        <path d={trace.d} pathLength="1000" stroke-width="7" stroke="var(--card-foreground)" />
      </g>
    </svg>
    {@render glow(trace.target, trace)}
  </div>
{/each}

<style>
  .trace {
    position: absolute;
    inset: 0;
    overflow: clip;
    pointer-events: none;
    color: color-mix(in oklab, var(--status-active) 55%, var(--card-foreground));
    --halo: var(--status-active);
  }
  svg {
    position: absolute;
    animation:
      travel var(--travel) linear both,
      dissolve 260ms var(--travel) forwards;
  }
  .glow {
    position: absolute;
    border-radius: calc(var(--radius) + 3px);
    box-shadow:
      inset 0 0 0 2px currentColor,
      inset 0 0 28px color-mix(in oklab, var(--halo) 38%, transparent),
      0 0 14px color-mix(in oklab, var(--halo) 65%, transparent);
    animation: flash 880ms ease-out var(--travel) both;
    --peak: 1;
  }
  .send {
    animation-duration: 520ms;
    animation-delay: 0ms;
    --peak: 0.5;
  }
  @keyframes travel {
    from {
      stroke-dashoffset: -1000px;
    }
    to {
      stroke-dashoffset: 0;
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
