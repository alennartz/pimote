<script lang="ts">
  import type { InlineVisual } from '@pimote/shared';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';

  let { visual }: { visual: InlineVisual } = $props();
  const gradientId = $props.id();
  const chartColor = (index: number) => `var(--chart-${(index % 5) + 1})`;
  const pointColor = (x: number) => `color-mix(in srgb, var(--chart-1), var(--chart-2) ${x}%)`;
  let expanded = $state(true);
  let showValues = $state(false);
  let selected = $state<number>();

  function format(value: number | string) {
    if (typeof value === 'string') return value;
    return `${value}${visual.unit ? (visual.unit === '%' ? '%' : ` ${visual.unit}`) : ''}`;
  }

  const chart = $derived.by(() => {
    if (visual.type === 'metrics') return;
    const items = visual.items;
    const values = items.map((item) => item.value);
    const low = Math.min(...values);
    const high = Math.max(...values);
    const min = visual.type === 'bar' ? Math.min(0, low) : low;
    const max = visual.type === 'bar' ? Math.max(0, high) : high;
    // Normalize first so the span of two extreme finite values cannot overflow.
    const scale = Math.max(Math.abs(min), Math.abs(max)) || 1;
    const position = (value: number) => (min === max ? 50 : (100 * (value / scale - min / scale)) / (max / scale - min / scale));
    const points = items.map((item, i) => ({ ...item, x: (100 * i) / Math.max(1, items.length - 1), y: 100 - position(item.value) }));
    return { min, max, points, zero: visual.type === 'bar' ? position(0) : 0 };
  });
</script>

<figure class="border-border bg-card text-card-foreground my-2 min-w-0 rounded-xl border text-sm">
  <figcaption class="flex items-center gap-2 px-3">
    <button type="button" class="flex min-w-0 flex-1 items-center gap-2 py-3 text-left font-medium" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
      <ChevronRight size={15} class={expanded ? 'shrink-0 rotate-90' : 'shrink-0'} aria-hidden="true" />
      <span class="wrap-anywhere">{visual.title}</span>
    </button>
    {#if expanded && visual.type === 'line'}
      <button type="button" class="text-muted-foreground hover:text-foreground py-2 text-xs" onclick={() => (showValues = !showValues)}>{showValues ? 'Chart' : 'Values'}</button>
    {/if}
  </figcaption>
  {#if expanded}
    <div class="px-4 pb-4 wrap-anywhere tabular-nums">
      {#if visual.type === 'metrics'}
        <dl class="metrics grid gap-2">
          {#each visual.items as item, i (i)}
            <div class="metric rounded-lg p-3" style:--tint={chartColor(i + 3)}>
              <dt class="text-muted-foreground text-xs">{item.label}</dt>
              <dd class="mt-1 text-xl font-semibold tracking-tight">{format(item.value)}</dd>
              {#if item.delta}<dd class="text-muted-foreground mt-1 text-xs">{item.delta}</dd>{/if}
            </div>
          {/each}
        </dl>
      {:else if chart && visual.type === 'line' && !showValues}
        {@const active = chart.points[selected ?? -1] ?? chart.points[chart.points.length - 1]}
        <div class="flex flex-wrap items-baseline gap-x-2" aria-live="polite">
          <strong class="text-xl">{format(active.value)}</strong>
          <span class="text-muted-foreground">{active.label}</span>
        </div>
        <div class="mt-4 grid grid-cols-[fit-content(30%)_1fr] gap-3">
          <div class="text-muted-foreground flex flex-col justify-between text-xs">
            {#if chart.min === chart.max}<span class="my-auto">{format(chart.min)}</span>
            {:else}<span>{format(chart.max)}</span><span>{format(chart.min)}</span>{/if}
          </div>
          <div class="plot relative my-2 mr-2 h-32">
            <svg class="absolute inset-0 h-full w-full overflow-visible" aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
              <defs>
                <linearGradient id={gradientId} gradientUnits="userSpaceOnUse" x1="0" x2="100">
                  <stop stop-color="var(--chart-1)" />
                  <stop offset="1" stop-color="var(--chart-2)" />
                </linearGradient>
              </defs>
              <polyline
                points={chart.points.map((p) => `${p.x},${p.y}`).join(' ')}
                stroke={`url(#${gradientId})`}
                stroke-width="2.5"
                vector-effect="non-scaling-stroke"
                stroke-linejoin="round"
                fill="none"
              />
            </svg>
            {#if chart.points.length > 24}
              <span class="point pointer-events-none" style:--tint={pointColor(active.x)} aria-hidden="true" style:left={`${active.x}%`} style:top={`${active.y}%`}></span>
              <input
                type="range"
                class="absolute inset-0 h-full w-full cursor-crosshair opacity-0"
                aria-label="Inspect data point"
                aria-valuetext={`${active.label}: ${format(active.value)}`}
                min="0"
                max={chart.points.length - 1}
                value={selected ?? chart.points.length - 1}
                oninput={(event) => (selected = event.currentTarget.valueAsNumber)}
              />
            {:else}
              {#each chart.points as point, i (i)}
                <button
                  type="button"
                  aria-label={`${point.label}: ${format(point.value)}`}
                  aria-pressed={point === active}
                  onclick={() => (selected = i)}
                  class="point"
                  style:--tint={pointColor(point.x)}
                  style:left={`${point.x}%`}
                  style:top={`${point.y}%`}
                  style:width={`min(32px, ${100 / (chart.points.length - 1)}%)`}
                ></button>
              {/each}
            {/if}
          </div>
          <div class="text-muted-foreground col-start-2 flex justify-between gap-3 text-xs">
            <span>{chart.points[0].label}</span><span class="text-right">{chart.points[chart.points.length - 1].label}</span>
          </div>
        </div>
      {:else if chart}
        <dl class="grid max-h-96 gap-3 overflow-y-auto">
          {#each chart.points as point, i (i)}
            <div class="grid grid-cols-[1fr_auto] items-baseline gap-x-2 gap-y-1">
              <dt>{point.label}</dt>
              <dd class="font-medium">{format(point.value)}</dd>
              {#if visual.type === 'bar'}
                {@const end = 100 - point.y}
                <div class="bg-muted relative col-span-2 h-2 rounded-sm" aria-hidden="true">
                  <div
                    class="absolute h-full rounded-sm"
                    style:background={chartColor(i)}
                    style:left={`${Math.min(chart.zero, end)}%`}
                    style:width={`${Math.abs(end - chart.zero)}%`}
                  ></div>
                  {#if chart.min < 0 && chart.max > 0}<div class="bg-muted-foreground absolute -top-0.5 h-3 w-px" style:left={`${chart.zero}%`}></div>{/if}
                </div>
              {/if}
            </div>
          {/each}
        </dl>
      {/if}
    </div>
  {/if}
</figure>

<style>
  .plot:has(input:focus-visible) {
    outline: 2px solid var(--ring);
  }
  .metrics {
    grid-template-columns: repeat(auto-fit, minmax(min(8rem, 100%), 1fr));
  }
  .metric {
    background: color-mix(in srgb, var(--tint) 11%, var(--card));
    box-shadow: inset 0 2px var(--tint);
  }
  .plot {
    background: linear-gradient(var(--border) 1px, transparent 1px) 0 0 / 100% 25%;
    border-bottom: 1px solid var(--border);
  }
  .point {
    position: absolute;
    transform: translate(-50%, -50%);
    height: 32px;
    display: grid;
    place-items: center;
  }
  .point::after {
    content: '';
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--tint);
  }
  .point[aria-pressed='true']::after,
  .point:hover::after {
    box-shadow:
      0 0 0 2px var(--card),
      0 0 0 4px var(--tint);
  }
</style>
