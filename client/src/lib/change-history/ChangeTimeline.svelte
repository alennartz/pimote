<script lang="ts">
  import { ArrowRight, ChevronDown, ChevronLeft, ChevronRight, GitCompareArrows, TriangleAlert } from '@lucide/svelte';
  import type { ChangeHistoryReview } from './review.svelte.js';
  import { timelineRows, type TimelineRange, type TimelineRow } from './timeline.js';
  import TimelinePicker from './TimelinePicker.svelte';

  let { review, compact = false, onShowTranscript }: { review: ChangeHistoryReview; compact?: boolean; onShowTranscript?: (pointId: number) => void } = $props();
  const projection = $derived(review.state.projection);
  const rows = $derived(projection ? timelineRows(review.state.history?.points ?? [], projection, review.state.repoIds) : []);
  const start = $derived(rows.find((row) => row.id === review.state.from));
  const end = $derived(rows.find((row) => row.id === review.state.to));
  const first = $derived(projection?.baseline?.id);
  const last = $derived(projection?.latest?.id);
  const stops = $derived(projection?.stops ?? []);
  const previous = $derived(review.state.mode === 'summary' ? stops.at(-1) : stops.findLast((stop) => end && stop.point.id < end.id));
  const next = $derived(stops.find((stop) => end && stop.point.id > end.id));
  const markers = $derived(rows.filter((row) => row.change || row === start || row === end || row.id === first || row.id === last));
  const maximum = $derived(stops.reduce((max, { summary }) => Math.max(max, summary.addedLines, summary.removedLines), 1));
  const position = $derived(review.state.mode === 'summary' ? 'All changes' : review.state.mode === 'seek' && end?.change ? `${end.change.index + 1} of ${stops.length}` : 'Range');
  const gaps = $derived(projection?.gaps.length ?? 0);
  const warning = $derived(gaps ? `${gaps} unavailable ${gaps === 1 ? 'capture' : 'captures'}` : projection?.unknownDeltas.length ? 'Some timeline changes are unknown' : '');
  let rail = $state<HTMLDivElement>();
  let trigger = $state<HTMLButtonElement>();
  let picker = $state<{ initial: TimelineRange; focusId: number }>();
  const intervalId = $props.id();
  let suppressClick = false;

  $effect(() => {
    if (!rail || !end) return;
    const current = rail.querySelector<HTMLElement>(`[data-point-id="${end.id}"]`);
    if (!current) return;
    const x = current.offsetLeft - rail.scrollLeft;
    if (x < 0 || x + current.offsetWidth > rail.clientWidth) rail.scrollLeft += x + (current.offsetWidth - rail.clientWidth) / 2;
  });

  export function cancelLongPress(): void {
    suppressClick = true;
  }

  function openPicker(focusId = end?.id): void {
    if (start && end && focusId !== undefined) picker = { initial: { from: start.id, to: end.id, mode: review.state.mode }, focusId };
  }

  function selectMarker(row: TimelineRow): void {
    if (row.id === first) void review.showSummary();
    else if (row.change) void review.seekChange(row.id);
    else openPicker(row.id);
  }

  function seekKeys(event: KeyboardEvent): void {
    if (picker || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const inTimeline = event.target instanceof Element && event.target.closest('[data-timeline]');
    if (!inTimeline && event.target !== document.body && event.target !== document) return;
    let stop;
    if (event.key === 'ArrowLeft') stop = previous;
    else if (event.key === 'ArrowRight') stop = next;
    else if (inTimeline && event.key === 'Home') stop = stops[0];
    else if (inTimeline && event.key === 'End') stop = stops.at(-1);
    if (!stop) return;
    event.preventDefault();
    void review.seekChange(stop.point.id);
    if (event.target instanceof Element && event.target.closest('[data-point-id]')) rail?.querySelector<HTMLButtonElement>(`[data-point-id="${stop.point.id}"]`)?.focus();
  }

  function height(lines: number): string {
    return `${lines ? Math.max(4, (lines / maximum) * 16) : 0}px`;
  }
</script>

<svelte:window onkeydown={seekKeys} />

<div
  role="toolbar"
  tabindex="-1"
  aria-label="Change timeline"
  data-timeline
  class="dock"
  class:compact
  onpointerdown={() => (suppressClick = false)}
  onclickcapture={(event) => {
    if (suppressClick && event.detail) event.stopPropagation();
    suppressClick = false;
  }}
>
  <button
    bind:this={trigger}
    class="range"
    type="button"
    aria-label="Compare snapshots"
    aria-describedby={intervalId}
    title={start && end ? `Snapshot ${start.id} → snapshot ${end.id}` : 'Compare snapshots'}
    aria-haspopup="dialog"
    aria-expanded={!!picker}
    disabled={!start || !end}
    data-review-focus="compare-snapshots"
    data-transcript-end
    onclick={() => openPicker()}
  >
    <GitCompareArrows class="compare-icon" size={18} />
    <strong>{start?.id === first ? 'Start' : start?.label}</strong>
    <ArrowRight size={14} />
    <strong>{end?.id === last ? 'Latest' : end?.label}</strong>
    <ChevronDown size={14} class={compact ? '' : 'rotate-180'} />
  </button>
  <span class="sr-only" id={intervalId}>Selected interval: snapshot {start?.id} to snapshot {end?.id}</span>
  {#if !compact && start && end}
    <div class="rail" bind:this={rail}>
      {#each markers as row (row.id)}
        {@const inside = row.id >= Math.min(start.id, end.id) && row.id <= Math.max(start.id, end.id)}
        <button
          type="button"
          class="marker"
          class:inside
          class:cap={row === start || row === end}
          title={row.title}
          aria-label={row.title}
          aria-pressed={row === end}
          tabindex={row === end ? 0 : -1}
          data-review-focus={`point:${row.id}`}
          data-point-id={row.id}
          onclick={() => selectMarker(row)}
        >
          {#if row.change}
            <span class="plus" style:height={height(row.change.stop.summary.addedLines)}></span>
            <span class="minus" style:height={height(row.change.stop.summary.removedLines)}></span>
          {/if}
          <span class="dot"></span>
          <time datetime={row.point.timestamp}>{row.label}</time>
          <span class="sr-only">{row.description} {row.metrics?.added ?? ''} {row.metrics?.removed ?? ''}</span>
        </button>
      {/each}
    </div>
  {/if}
  <div class="navigation">
    <button type="button" aria-label="Previous change" title="Previous change (←)" disabled={!previous} onclick={() => previous && review.seekChange(previous.point.id)}>
      <ChevronLeft size={17} />
    </button>
    <button
      type="button"
      class="position"
      aria-label="Browse timeline"
      aria-haspopup="dialog"
      aria-expanded={!!picker}
      disabled={!start || !end}
      data-review-focus="browse-timeline"
      onclick={() => openPicker()}
    >
      <span aria-live="polite">{position}</span>
      {#if warning}<span class="warning" role="status" title={warning}><TriangleAlert size={11} />{warning}</span>{/if}
    </button>
    <button type="button" aria-label="Next change" title="Next change (→)" disabled={!next} onclick={() => next && review.seekChange(next.point.id)}>
      <ChevronRight size={17} />
    </button>
  </div>
</div>

{#if picker && start && end && trigger}
  <TimelinePicker {review} {rows} {compact} {trigger} {...picker} {onShowTranscript} onDismiss={() => (picker = undefined)} />
{/if}

<style>
  .dock,
  .navigation,
  button,
  .warning {
    display: flex;
    align-items: center;
  }
  .dock {
    flex: none;
    min-width: 0;
    gap: clamp(0.5rem, 2.5vw, 2rem);
    height: 4.625rem;
    border-top: 1px solid var(--border);
    padding: 0 1.125rem;
    background: var(--background);
    font-variant-numeric: tabular-nums;
    font-size: 0.8125rem;
    color: var(--muted-foreground);
    user-select: none;
    -webkit-touch-callout: none;
  }
  button {
    border-radius: 0.4375rem;
    justify-content: center;
    white-space: nowrap;
    cursor: pointer;
  }
  button:disabled {
    cursor: default;
    opacity: 0.45;
  }
  button:enabled:hover {
    background-color: var(--surface-hover);
  }
  button:focus-visible {
    outline: 2px solid var(--status-active);
    outline-offset: -2px;
  }
  .range {
    gap: 0.625rem;
    height: 2.25rem;
    padding-inline: 0.625rem;
    border: 1px solid var(--input);
    box-shadow: 0 1px 2px color-mix(in srgb, var(--foreground) 4%, transparent);
  }
  .range :global(.compare-icon) {
    color: var(--status-active);
  }
  strong {
    color: var(--foreground);
    font-weight: 610;
  }
  .rail {
    position: relative;
    display: flex;
    flex: 1;
    height: 100%;
    min-width: 0;
    overflow-x: auto;
    overscroll-behavior-x: contain;
    scrollbar-width: thin;
    scrollbar-color: var(--border) transparent;
  }
  .marker {
    position: relative;
    flex: 1 0 3rem;
    height: 4rem;
    padding: 0;
    border-radius: 0.25rem;
    opacity: 0.65;
  }
  .marker.inside,
  .marker:hover {
    opacity: 1;
  }
  .marker::before,
  .marker::after {
    content: '';
    position: absolute;
    top: 1.6875rem;
    height: 2px;
    width: 50%;
    background: var(--border);
  }
  .marker::before {
    left: 0;
  }
  .marker::after {
    right: 0;
  }
  .marker:first-child::before,
  .marker:last-child::after {
    display: none;
  }
  .inside + .inside::before,
  .inside:has(+ .inside)::after {
    background: color-mix(in srgb, var(--status-active) 55%, var(--background));
  }
  .dot,
  .plus,
  .minus,
  time {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
  }
  .dot {
    top: 1.5rem;
    z-index: 1;
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 50%;
    background: var(--background);
    border: 2px solid var(--status-active);
  }
  .cap .dot,
  .marker:hover .dot {
    top: 1.375rem;
    width: 0.75rem;
    height: 0.75rem;
    background: var(--status-active);
    border-color: var(--background);
    box-shadow: 0 0 0 1px var(--status-active);
  }
  .plus,
  .minus {
    width: 0.4375rem;
    border-radius: 2px;
    opacity: 0.75;
  }
  .plus {
    bottom: 2.75rem;
    background: var(--status-connected);
  }
  .minus {
    top: 2.1875rem;
    background: var(--status-error);
  }
  time {
    bottom: 0;
    font-size: 0.65625rem;
    line-height: 0.75rem;
  }
  .cap time {
    font-weight: 650;
    color: var(--status-active);
  }
  .navigation {
    margin-inline-start: auto;
    min-width: 0;
  }
  .navigation button {
    min-width: 2rem;
    min-height: 2rem;
  }
  .position {
    flex-direction: column;
    padding: 0.25rem;
    font-size: 0.75rem;
    overflow: hidden;
  }
  .warning {
    gap: 0.125rem;
    font-size: 0.625rem;
    line-height: 1.25;
    white-space: normal;
    color: var(--status-reconnecting);
  }
  .compact {
    gap: 0.25rem;
    padding-inline: 0.5rem;
    height: 3.75rem;
  }
  .compact .range {
    gap: 0.4375rem;
    height: 2.5rem;
    padding-inline: 0.5625rem;
  }
  .compact .navigation button {
    min-height: 2.625rem;
  }
  @media (max-width: 425px) {
    .range :global(.compare-icon) {
      display: none;
    }
    .warning {
      font-size: 0.5625rem;
    }
    .warning :global(svg) {
      display: none;
    }
  }
  @media (max-width: 370px) {
    .compact .range {
      gap: 0.25rem;
      padding-inline: 0.375rem;
      font-size: 0.75rem;
    }
    .navigation button {
      min-width: 1.75rem;
    }
    .position {
      font-size: 0.6875rem;
    }
  }
</style>
