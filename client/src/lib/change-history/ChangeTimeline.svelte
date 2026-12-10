<script lang="ts">
  import { tick } from 'svelte';
  import { GitBranch, SkipBack, SkipForward } from '@lucide/svelte';
  import type { ChangeHistoryReview } from './review.svelte.js';
  import type { HistoryPoint, HistoryStop } from './projection.js';

  let { review }: { review: ChangeHistoryReview } = $props();
  const stops = $derived(review.state.projection?.stops ?? []);
  const gaps = $derived(review.state.projection?.gaps ?? []);
  const unknownDeltas = $derived(review.state.projection?.unknownDeltas ?? []);
  const baseline = $derived(review.state.projection?.baseline ?? null);
  const latest = $derived(review.state.projection?.latest ?? null);
  const endpoint = $derived(review.state.history?.points.find((point) => point.id === review.state.to));
  const range = $derived(review.state.mode === 'range');
  const points = $derived(range && baseline ? [baseline, ...stops.map((stop) => stop.point)] : stops.map((stop) => stop.point));
  const activeIndex = $derived(indexOf(review.state.to));
  const pinIndex = $derived(indexOf(review.state.from));
  const activeStop = $derived(endpoint ? summary(endpoint) : undefined);
  const maximumLines = $derived(Math.max(1, ...stops.map((stop) => Math.max(stop.summary.addedLines, stop.summary.removedLines))));

  function barHeight(lines: number): string {
    return `${lines === 0 ? 0 : Math.max(4, Math.round((lines / maximumLines) * 24))}px`;
  }

  function elapsed(): string {
    if (!baseline || !latest) return '';
    const milliseconds = new Date(latest.timestamp).getTime() - new Date(baseline.timestamp).getTime();
    if (!Number.isFinite(milliseconds)) return '';
    const seconds = Math.max(0, Math.round(milliseconds / 1000));
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
    return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`;
  }
  let track: HTMLDivElement | undefined = $state();
  let rail: HTMLDivElement | undefined = $state();
  interface TimelineDrag {
    id: number;
    x: number;
    y: number;
    start: number;
    mobile: boolean;
    horizontal: boolean;
  }
  interface PointerState {
    current: TimelineDrag | null;
    suppressClick: boolean;
  }
  const pointer: PointerState = { current: null, suppressClick: false };

  $effect(() => {
    const container = rail;
    const axis = track;
    const index = activeIndex;
    const count = points.length;
    if (container && axis && count) void tick().then(() => follow(container, axis, index, count));
  });

  function follow(container: HTMLElement, axis: HTMLElement, index: number, count: number): void {
    if (!container.isConnected || !axis.isConnected) return;
    const viewport = container.getBoundingClientRect();
    const bounds = axis.getBoundingClientRect();
    const x = bounds.left + (count <= 1 ? 0 : (index / (count - 1)) * bounds.width);
    const mobile = window.matchMedia?.('(pointer: coarse), (max-width: 650px)').matches ?? false;
    if (mobile || x < viewport.left + 72 || x > viewport.right - 72) container.scrollLeft += x - (viewport.left + viewport.width / 2);
  }

  function indexOf(id: number | null): number {
    if (id === null || points.length === 0) return 0;
    const index = points.findLastIndex((point) => point.id <= id);
    return Math.max(0, index);
  }

  function label(id: number | null): string {
    if (id === baseline?.id) return 'baseline';
    const index = stops.findIndex((stop) => stop.point.id === id);
    if (index >= 0) return `Δ${index + 1}`;
    if (id === latest?.id) return 'latest';
    const point = review.state.history?.points.find((item) => item.id === id);
    return point ? `capture ${point.id} · ${clock(point)}` : 'unavailable';
  }

  function clock(point: HistoryPoint): string {
    const date = new Date(point.timestamp);
    return Number.isNaN(date.getTime()) ? point.timestamp : date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function summary(point: HistoryPoint): HistoryStop | undefined {
    return stops.find((stop) => stop.point.id === point.id);
  }

  function annotation(stop: HistoryStop): string {
    const unknown = stop.unknownDeltaRepoIds.length > 0;
    const unknownLines = unknown || stop.summary.unknownLines || stop.summary.unknownContents;
    const files = `${stop.summary.files} ${unknown || stop.summary.unknownContents ? 'known ' : ''}${stop.summary.files === 1 ? 'file' : 'files'}`;
    return `${files} · +${stop.summary.addedLines}${unknownLines ? '?' : ''} −${stop.summary.removedLines}${unknownLines ? '?' : ''}`;
  }

  function markerLabel(point: HistoryPoint, delta: HistoryStop | undefined): string {
    const change = point.id === baseline?.id ? 'Baseline' : `Change ${stops.findIndex((stop) => stop.point.id === point.id) + 1}`;
    const branch = point.anchor.kind === 'available' && point.anchor.branch === 'abandoned' ? ' · Abandoned branch' : '';
    const counts = delta ? ` · ${annotation(delta)}${delta.incomplete ? ' · Some changes are unknown or span unavailable captures' : ''}` : '';
    return `${change} · ${clock(point)}${branch}${counts}`;
  }

  function position(index: number): string {
    return `${points.length <= 1 ? 0 : (index / (points.length - 1)) * 100}%`;
  }

  function move(index: number): void {
    const point = points[Math.max(0, Math.min(points.length - 1, index))];
    if (point) void review.seek(point.id);
  }

  function keydown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    let next: number;
    if (event.key === 'ArrowLeft') next = activeIndex - 1;
    else if (event.key === 'ArrowRight') next = activeIndex + 1;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = points.length - 1;
    else return;
    event.preventDefault();
    move(next);
  }

  function indexAt(clientX: number): number {
    const box = track?.getBoundingClientRect();
    if (!box || box.width <= 0 || points.length <= 1) return activeIndex;
    return Math.round(((clientX - box.left) / box.width) * (points.length - 1));
  }

  function cancelDrag(): void {
    const gesture = pointer.current;
    pointer.current = null;
    if (gesture?.mobile && gesture.horizontal) move(gesture.start);
  }

  function pointerDown(event: PointerEvent): void {
    if (pointer.current) {
      if (!event.isPrimary && event.pointerType === 'touch') cancelDrag();
      return;
    }
    if (!event.isPrimary || event.button !== 0 || !points.length) return;
    pointer.suppressClick = false;
    const mobile = event.pointerType === 'touch';
    pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY, start: activeIndex, mobile, horizontal: false };
    if (event.currentTarget instanceof HTMLElement) event.currentTarget.setPointerCapture?.(event.pointerId);
    if (!mobile) move(indexAt(event.clientX));
  }

  function pointerMove(event: PointerEvent): void {
    const gesture = pointer.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    if (!gesture.mobile) {
      move(indexAt(event.clientX));
      return;
    }
    const dx = event.clientX - gesture.x;
    const dy = event.clientY - gesture.y;
    if (!gesture.horizontal) {
      if (Math.abs(dy) >= 10 && Math.abs(dy) >= Math.abs(dx)) {
        pointer.current = null;
        return;
      }
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy) * 1.25) return;
      gesture.horizontal = true;
    }
    const width = track?.getBoundingClientRect().width ?? 0;
    const pitch = width > 0 ? width / Math.max(1, points.length - 1) : 144;
    move(gesture.start - Math.round(dx / Math.max(1, pitch)));
  }

  function pointerUp(event: PointerEvent): void {
    const gesture = pointer.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    pointer.current = null;
    if (gesture.mobile && gesture.horizontal) {
      pointer.suppressClick = true;
      const travel = gesture.x - event.clientX;
      const width = track?.getBoundingClientRect().width ?? 0;
      const pitch = width > 0 ? width / Math.max(1, points.length - 1) : 144;
      const count = Math.abs(travel) < 24 ? 0 : Math.sign(travel) * Math.max(1, Math.round(Math.abs(travel) / Math.max(1, pitch)));
      move(gesture.start + count);
    } else if (gesture.mobile) {
      move(indexAt(event.clientX));
    }
    if (event.currentTarget instanceof HTMLElement && event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  export function cancelLongPress(pointerId: number): void {
    if (pointer.current?.id !== pointerId) return;
    pointer.current = null;
    pointer.suppressClick = true;
  }

  function cancelPointer(event: PointerEvent): void {
    if (pointer.current?.id === event.pointerId) cancelDrag();
  }

  function selectPoint(event: MouseEvent, index: number): void {
    if (pointer.suppressClick && event.detail !== 0) {
      pointer.suppressClick = false;
      event.preventDefault();
      return;
    }
    pointer.suppressClick = false;
    move(index);
  }
</script>

{#snippet rangeControls()}
  {#if range}
    <span class="readout">Pinned {label(review.state.from)} · End {label(review.state.to)}</span>
    <div class="jumps" role="group" aria-label="Extend range">
      <button type="button" disabled={review.state.from === baseline?.id} onclick={() => void review.startAtBaseline()}>Start at baseline</button>
      <button type="button" disabled={review.state.to === latest?.id} onclick={() => void review.endAtLatest()}>End at latest</button>
    </div>
  {/if}
  <button type="button" class="mode" disabled={!range && review.state.to === null} onclick={() => void (range ? review.browseChanges() : review.pinRange())}>
    {range ? 'Browse changes' : 'Start range here'}
  </button>
{/snippet}

<section class="dock" aria-label="Session timeline">
  <div class="dock-heading">
    <div class="dock-title">
      <h2>Session timeline</h2>
      <span>{stops.length} changes · {elapsed()}</span>
    </div>
    <div class="transport" role="group" aria-label="Browse changes">
      <button type="button" aria-label="Previous change" title="Previous change (←)" disabled={activeIndex <= 0} onclick={() => move(activeIndex - 1)}>
        <SkipBack class="size-4" aria-hidden="true" />
      </button>
      <output class:range-position={range}>{points.length ? activeIndex + 1 : 0} of {range ? points.length : stops.length}</output>
      <button type="button" aria-label="Next change" title="Next change (→)" disabled={activeIndex >= points.length - 1} onclick={() => move(activeIndex + 1)}>
        <SkipForward class="size-4" aria-hidden="true" />
      </button>
    </div>
    <div class="desktop-range-controls">{@render rangeControls()}</div>
    <details class="range-options">
      <summary aria-label="Range options" data-review-focus="range-options">Range{range ? ' · pinned' : ''}</summary>
      <div class="range-options-content" role="group" aria-label="Range actions">{@render rangeControls()}</div>
    </details>
    {#if endpoint?.anchor.kind === 'available'}
      <button type="button" aria-label="More options" aria-haspopup="menu" title="More options" data-transcript-options data-review-focus="timeline-options">•••</button>
    {/if}
  </div>
  {#if points.length}
    <div class="selection-detail" aria-live="polite">
      <span><strong>{endpoint?.id === baseline?.id ? 'Session start' : `Snapshot ${endpoint?.id ?? '—'}`}</strong> · {endpoint ? clock(endpoint) : 'Unavailable'}</span>
      {#if activeStop}<span>{annotation(activeStop)}</span>{/if}
      {#if endpoint?.anchor.kind === 'available' && endpoint.anchor.branch === 'abandoned'}<span class="branch-detail">
          <GitBranch class="size-3" aria-hidden="true" /> Abandoned branch
        </span>{/if}
    </div>
    <div class="rail" bind:this={rail} role="toolbar" aria-label="Change timeline" data-review-focus="timeline-rail" tabindex="0" onkeydown={keydown}>
      <div class="track-wrap" style:--track-width={`${Math.max(100, points.length * 130)}px`} style:--mobile-track-width={`${Math.max(100, (points.length - 1) * 68 + 64)}px`}>
        <div
          class="track"
          bind:this={track}
          role="presentation"
          onpointerdown={pointerDown}
          onpointermove={pointerMove}
          onpointerup={pointerUp}
          onpointercancel={cancelPointer}
          onlostpointercapture={cancelPointer}
        >
          <div class="line"></div>
          {#if range}<div class="span" style:left={position(Math.min(pinIndex, activeIndex))} style:right={position(points.length - 1 - Math.max(pinIndex, activeIndex))}></div>
            <span class="pin" style:left={position(pinIndex)} data-point-id={review.state.from} aria-hidden="true"></span>{/if}
          <span class="playhead" style:left={position(activeIndex)} data-transcript-end aria-hidden="true"></span>
          {#each points as point, index (point.id)}
            {@const delta = summary(point)}
            <button
              type="button"
              class="point"
              class:current={index === activeIndex}
              data-point-id={point.id}
              data-review-focus={`point:${point.id}`}
              aria-pressed={index === activeIndex}
              style:left={position(index)}
              aria-label={markerLabel(point, delta)}
              onclick={(event) => selectPoint(event, index)}
            >
              <span class="change-bars" aria-hidden="true">
                {#if delta}<span class="added-bar" style:height={barHeight(delta.summary.addedLines)}></span><span
                    class="removed-bar"
                    style:height={barHeight(delta.summary.removedLines)}
                  ></span>{/if}
              </span>
              <span class="point-dot" aria-hidden="true"></span>
              <span class="point-name">{point.id === baseline?.id ? 'Session start' : `Snapshot ${point.id}`}</span>
              <span class="mobile-point-name" aria-hidden="true">{point.id === baseline?.id ? 'Start' : `S${point.id}`}</span>
              <span class="point-time">
                {clock(point)}
                {#if point.anchor.kind === 'available' && point.anchor.branch === 'abandoned'}<GitBranch class="inline size-3" aria-label="Abandoned branch" />{/if}
              </span>
              <small title={delta?.incomplete ? 'Some changes are unknown or span unavailable captures.' : undefined}>
                {delta ? annotation(delta) : 'Baseline'}
              </small>
            </button>
          {/each}
        </div>
      </div>
    </div>
  {/if}
  {#if points.length}
    <div class="mobile-position">
      <span>{range ? `Pinned ${label(review.state.from)} · End ${label(review.state.to)}` : `Change ${activeIndex + 1} of ${stops.length}`}</span>
      <span>{elapsed()}</span>
    </div>
  {/if}
  {#if gaps.length}
    <p class="hint gap-notice" role="status">{gaps.length} unavailable {gaps.length === 1 ? 'capture' : 'captures'} in selected repositories.</p>
  {:else if unknownDeltas.length}
    <p class="hint gap-notice" role="status">Some timeline changes are unknown.</p>
  {:else if points.length}
    <p class="hint">Click or swipe to seek. Use ← →, Home and End.</p>
  {:else}
    <p class="hint">No recorded changes in the selected repositories.</p>
  {/if}
</section>

<style>
  .dock {
    flex: none;
    padding: 0.5rem 0.875rem;
    color: var(--foreground);
    background: var(--muted);
    border-top: 1px solid var(--border);
  }
  .dock-heading,
  .transport,
  .jumps {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
  }
  .desktop-range-controls {
    display: contents;
  }
  .range-options,
  .range-position,
  .mobile-point-name,
  .mobile-position {
    display: none;
  }
  .dock-title {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-right: 0.75rem;
  }
  .dock-title h2 {
    font-size: 0.75rem;
    font-weight: 650;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }
  .dock-title > span {
    font-size: 0.6875rem;
    color: var(--muted-foreground);
  }
  .selection-detail {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.375rem 1rem;
    margin-top: 0.625rem;
    font-size: 0.6875rem;
    color: var(--muted-foreground);
  }
  .selection-detail strong {
    color: var(--foreground);
  }
  .branch-detail {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
  }
  .dock button:not(.point) {
    min-height: 2rem;
    padding: 0.25rem 0.55rem;
    border: 1px solid var(--border);
    border-radius: 0.375rem;
    background: var(--background);
    font-size: 0.75rem;
  }
  .dock button:disabled {
    opacity: 0.45;
  }
  .transport output,
  .readout,
  .hint {
    color: var(--muted-foreground);
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
  }
  .mode {
    margin-left: auto;
  }
  .rail {
    overflow-x: auto;
    overflow-y: hidden;
    margin-top: 0.625rem;
    border: 1px solid var(--border);
    border-radius: 0.375rem;
    background: var(--background);
    touch-action: pan-y;
  }
  .track-wrap {
    min-width: var(--track-width);
    padding: 0 4.5rem;
  }
  .track {
    position: relative;
    height: 6.25rem;
    touch-action: pan-y;
    user-select: none;
  }
  .line {
    position: absolute;
    inset: 2.25rem 0 auto;
    border-top: 1px solid var(--muted-foreground);
  }
  .span {
    position: absolute;
    top: 2.125rem;
    height: 0.25rem;
    background: var(--primary);
  }
  .pin {
    position: absolute;
    top: 1.95rem;
    z-index: 1;
    width: 0.6rem;
    height: 0.6rem;
    transform: translateX(-50%);
    border: 2px solid var(--primary);
    background: var(--background);
  }
  .playhead {
    position: absolute;
    top: 1.75rem;
    z-index: 2;
    width: 0.75rem;
    height: 0.85rem;
    transform: translateX(-50%);
    background: var(--primary);
    clip-path: polygon(0 0, 100% 0, 100% 55%, 50% 100%, 0 55%);
  }
  .point {
    position: absolute;
    top: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    min-width: 7.5rem;
    transform: translateX(-50%);
    padding: 0.25rem 0.4rem;
    border-radius: 0.25rem;
    white-space: nowrap;
    text-align: center;
    font: 0.75rem/1.2 var(--font-mono, monospace);
  }
  .point.current {
    background: color-mix(in srgb, var(--accent) 50%, transparent);
  }
  .point-dot {
    display: block;
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 50%;
    background: var(--muted-foreground);
    margin-bottom: 0.5rem;
  }
  .point.current .point-dot {
    background: var(--primary);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--primary) 20%, transparent);
  }
  .point-name {
    font-weight: 600;
    font-size: 0.6875rem;
  }
  .point-time {
    margin-top: 0.2rem;
    color: var(--muted-foreground);
    font-size: 0.625rem;
  }
  .change-bars {
    height: 1.5rem;
    display: flex;
    align-items: end;
    gap: 3px;
    margin-bottom: 0.25rem;
  }
  .change-bars > span {
    display: block;
    width: 5px;
    border-radius: 2px 2px 0 0;
  }
  .added-bar {
    background: var(--status-connected);
  }
  .removed-bar {
    background: var(--destructive);
  }
  .point small {
    display: block;
    margin-top: 0.2rem;
    color: var(--muted-foreground);
    font: 0.6875rem/1.2 sans-serif;
  }
  .hint {
    margin-top: 0.35rem;
  }
  @media (max-width: 740px) {
    .dock {
      display: flex;
      flex-direction: column;
      padding: 0.375rem 0.625rem;
    }
    .dock-heading {
      order: 0;
      gap: 0.25rem;
    }
    .dock-title {
      flex: 0 0 100%;
      flex-wrap: nowrap;
      gap: 0.25rem;
      margin: 0 0 0.125rem;
      text-transform: uppercase;
    }
    .dock-title h2,
    .dock-title > span {
      font-size: 0.625rem;
      line-height: 1.2;
    }
    .dock-title > span::before {
      content: '· ';
    }
    .transport {
      flex-wrap: nowrap;
      gap: 0.25rem;
    }
    .transport output {
      display: block;
      min-width: 3rem;
      text-align: center;
      font-size: 0.6875rem;
    }
    .dock button:not(.point),
    .range-options > summary {
      min-height: 1.75rem;
      padding: 0.25rem 0.5rem;
      font-size: 0.6875rem;
      line-height: 1.2;
    }
    .desktop-range-controls {
      display: none;
    }
    .range-options {
      position: relative;
      display: block;
      margin-left: auto;
    }
    .range-options > summary {
      display: flex;
      align-items: center;
      gap: 0.375rem;
      border: 1px solid var(--border);
      border-radius: 0.375rem;
      background: var(--background);
      cursor: pointer;
      list-style: none;
    }
    .range-options > summary::-webkit-details-marker {
      display: none;
    }
    .range-options > summary::after {
      content: '⌄';
      color: var(--muted-foreground);
    }
    .range-options-content {
      position: absolute;
      bottom: calc(100% + 0.25rem);
      right: 0;
      z-index: 5;
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 0.5rem;
      width: min(18rem, calc(100vw - 2rem));
      padding: 0.625rem;
      border: 1px solid var(--border);
      border-radius: 0.375rem;
      background: var(--background);
      box-shadow: 0 4px 12px color-mix(in srgb, var(--foreground) 12%, transparent);
    }
    .range-options-content .mode {
      margin-left: 0;
    }
    .range-options-content .jumps {
      flex-wrap: nowrap;
    }
    .range-options-content .jumps button {
      flex: 1;
    }
    .rail {
      order: 1;
      margin-top: 0.375rem;
      scrollbar-width: none;
    }
    .rail::-webkit-scrollbar {
      display: none;
    }
    .track-wrap {
      min-width: var(--mobile-track-width);
      padding-inline: 2rem;
    }
    .track {
      height: 3.5rem;
    }
    .point {
      min-width: 3.5rem;
      padding: 0.125rem 0.25rem;
    }
    .change-bars {
      height: 1.25rem;
      margin-bottom: 0.125rem;
      transform: scaleY(0.7);
      transform-origin: bottom;
    }
    .change-bars > span {
      width: 3px;
    }
    .point-dot {
      width: 0.375rem;
      height: 0.375rem;
      margin-bottom: 0.375rem;
    }
    .line {
      top: 1.75rem;
    }
    .span {
      top: 1.625rem;
    }
    .pin {
      top: 1.45rem;
    }
    .playhead {
      top: 1.25rem;
    }
    .point-name,
    .point-time,
    .point small {
      display: none;
    }
    .mobile-point-name {
      display: block;
      font-size: 0.625rem;
      font-weight: 600;
    }
    .selection-detail {
      order: 2;
      gap: 0.125rem 0.5rem;
      margin-top: 0.25rem;
      padding: 0.25rem 0.5rem;
      border: 1px solid var(--border);
      border-radius: 0.375rem;
      background: var(--background);
      font-size: 0.625rem;
      line-height: 1.3;
      font-variant-numeric: tabular-nums;
    }
    .mobile-position {
      order: 3;
      display: flex;
      justify-content: space-between;
      gap: 0.5rem;
      margin-top: 0.25rem;
      color: var(--muted-foreground);
      font-size: 0.625rem;
      line-height: 1.2;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .mobile-position > span:first-child {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mobile-position > span:last-child {
      flex-shrink: 0;
    }
    .hint {
      order: 4;
      font-size: 0.625rem;
      line-height: 1.2;
    }
    .hint:not(.gap-notice) {
      display: none;
    }
  }
  @media (max-height: 500px) {
    .dock {
      padding-block: 0.3rem;
    }
    .hint:not(.gap-notice),
    .selection-detail,
    .dock-title > span,
    .change-bars,
    .point-time {
      display: none;
    }
    .rail {
      margin-top: 0.25rem;
    }
    .track {
      height: 3.5rem;
    }
    .line {
      top: 0.5rem;
    }
    .span {
      top: 0.375rem;
    }
    .pin {
      top: 0.2rem;
    }
    .playhead {
      top: 0;
    }
    .point-dot {
      margin-bottom: 0.3rem;
    }
  }
</style>
