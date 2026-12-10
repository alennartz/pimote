<script lang="ts">
  import { tick } from 'svelte';
  import { GitBranch, SkipBack, SkipForward } from '@lucide/svelte';
  import type { ChangeHistoryReview } from './review.svelte.js';
  import type { HistoryPoint, HistoryStop } from './projection.js';

  let { review, compact = false }: { review: ChangeHistoryReview; compact?: boolean } = $props();
  const stops = $derived(review.state.projection?.stops ?? []);
  const gaps = $derived(review.state.projection?.gaps ?? []);
  const unknownDeltas = $derived(review.state.projection?.unknownDeltas ?? []);
  const baseline = $derived(review.state.projection?.baseline ?? null);
  const latest = $derived(review.state.projection?.latest ?? null);
  const endpoint = $derived(review.state.history?.points.find((point) => point.id === review.state.to));
  const range = $derived(review.state.mode === 'range');
  const points = $derived.by(() => {
    if (!compact) return range && baseline ? [baseline, ...stops.map((stop) => stop.point)] : stops.map((stop) => stop.point);
    const visible = new Set([baseline?.id, review.state.from, review.state.to, ...stops.map((stop) => stop.point.id)]);
    return review.state.history?.points.filter((point) => visible.has(point.id)) ?? [];
  });
  const seekPoints = $derived(range ? points : stops.map((stop) => stop.point));
  const activeIndex = $derived(indexOf(review.state.to));
  const seekIndex = $derived(range ? activeIndex : seekPoints.findIndex((point) => point.id === review.state.to));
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
    startId: number | null;
    points: ReadonlyArray<HistoryPoint>;
    pitch: number;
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
    const compactLayout = compact;
    if (!container || !axis || !count) return;
    let disposed = false;
    const align = () => {
      if (!disposed) follow(container, axis, index, count, compactLayout);
    };
    void tick().then(align);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(align);
    observer?.observe(container);
    observer?.observe(axis);
    return () => {
      disposed = true;
      observer?.disconnect();
    };
  });

  function follow(container: HTMLElement, axis: HTMLElement, index: number, count: number, compactLayout: boolean): void {
    if (!container.isConnected || !axis.isConnected) return;
    const viewport = container.getBoundingClientRect();
    const bounds = axis.getBoundingClientRect();
    const x = bounds.left + (count <= 1 ? 0 : (index / (count - 1)) * bounds.width);
    const mobile = compactLayout || (window.matchMedia?.('(pointer: coarse), (max-width: 650px)').matches ?? false);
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

  function day(point: HistoryPoint): string {
    const date = new Date(point.timestamp);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function axisClock(point: HistoryPoint): string {
    const date = new Date(point.timestamp);
    return Number.isNaN(date.getTime()) ? point.timestamp : date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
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

  function captureAnnotation(point: HistoryPoint): string {
    if (review.state.repoIds.some((id) => point.availability[id] !== 'available')) return 'Capture unavailable';
    let files = 0;
    let added = 0;
    let removed = 0;
    for (const id of review.state.repoIds) {
      const delta = point.deltas[id];
      if (!delta || delta.kind !== 'available' || delta.incomplete || delta.summary.unknownLines || delta.summary.unknownContents) return 'Changes unknown';
      files += delta.summary.files;
      added += delta.summary.addedLines;
      removed += delta.summary.removedLines;
    }
    return files === 0 ? 'No changes at this snapshot' : `${files} ${files === 1 ? 'file' : 'files'} · +${added} −${removed}`;
  }

  function markerLabel(point: HistoryPoint, delta: HistoryStop | undefined): string {
    const change = point.id === baseline?.id ? 'Baseline' : delta ? `Change ${stops.findIndex((stop) => stop.point.id === point.id) + 1}` : `Capture ${point.id}`;
    const branch = point.anchor.kind === 'available' && point.anchor.branch === 'abandoned' ? ' · Abandoned branch' : '';
    const counts = delta
      ? ` · ${annotation(delta)}${delta.incomplete ? ' · Some changes are unknown or span unavailable captures' : ''}`
      : point.id === baseline?.id
        ? ''
        : ` · ${captureAnnotation(point)}`;
    return `${change} · ${clock(point)}${branch}${counts}`;
  }

  function position(index: number): string {
    return `${points.length <= 1 ? 0 : (index / (points.length - 1)) * 100}%`;
  }

  function move(index: number): void {
    const point = seekPoints[Math.max(0, Math.min(seekPoints.length - 1, index))];
    if (point) void review.seek(point.id);
  }

  function moveAt(index: number, visible: ReadonlyArray<HistoryPoint> = points): void {
    const point = visible[Math.max(0, Math.min(visible.length - 1, index))];
    if (!point) return;
    if (range) {
      void review.seek(point.id);
      return;
    }
    const next = seekPoints.findIndex((candidate) => candidate.id >= point.id);
    move(next < 0 ? seekPoints.length - 1 : next);
  }

  function keydown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    let next: number;
    if (event.key === 'ArrowLeft') next = seekIndex - 1;
    else if (event.key === 'ArrowRight') next = seekIndex + 1;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = seekPoints.length - 1;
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
    if (gesture?.mobile && gesture.horizontal && gesture.startId !== null) void review.seek(gesture.startId);
  }

  function pointerDown(event: PointerEvent): void {
    if (pointer.current) {
      if (!event.isPrimary && event.pointerType === 'touch') cancelDrag();
      return;
    }
    if (!event.isPrimary || event.button !== 0 || !points.length) return;
    pointer.suppressClick = false;
    const mobile = event.pointerType === 'touch';
    const visible = [...points];
    const width = track?.getBoundingClientRect().width ?? 0;
    const pitch = width > 0 ? width / Math.max(1, visible.length - 1) : 144;
    pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY, start: activeIndex, startId: review.state.to, points: visible, pitch, mobile, horizontal: false };
    if (event.currentTarget instanceof HTMLElement) event.currentTarget.setPointerCapture?.(event.pointerId);
    if (!mobile) moveAt(indexAt(event.clientX));
  }

  function pointerMove(event: PointerEvent): void {
    const gesture = pointer.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    if (!gesture.mobile) {
      moveAt(indexAt(event.clientX));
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
    moveAt(gesture.start - Math.round(dx / Math.max(1, gesture.pitch)), gesture.points);
  }

  function pointerUp(event: PointerEvent): void {
    const gesture = pointer.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    pointer.current = null;
    if (gesture.mobile && gesture.horizontal) {
      pointer.suppressClick = true;
      const travel = gesture.x - event.clientX;
      const count = Math.abs(travel) < 24 ? 0 : Math.sign(travel) * Math.max(1, Math.round(Math.abs(travel) / Math.max(1, gesture.pitch)));
      moveAt(gesture.start + count, gesture.points);
    } else if (gesture.mobile) {
      moveAt(indexAt(event.clientX));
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
    const point = points[index];
    if (point && seekPoints.some((candidate) => candidate.id === point.id)) void review.seek(point.id);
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
      <button type="button" aria-label="Previous change" title="Previous change (←)" disabled={seekIndex <= 0} onclick={() => move(seekIndex - 1)}>
        <SkipBack class="size-4" aria-hidden="true" />
      </button>
      <output class:range-position={range}>{Math.max(0, seekIndex + 1)} of {seekPoints.length}</output>
      <button type="button" aria-label="Next change" title="Next change (→)" disabled={seekIndex >= seekPoints.length - 1} onclick={() => move(seekIndex + 1)}>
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
      <span class="snapshot-detail">
        <strong>{endpoint?.id === baseline?.id ? 'Session start' : `Snapshot ${endpoint?.id ?? '—'}`}</strong> · {#if endpoint}<span class="detail-date">
            {day(endpoint)} ·
          </span>{clock(endpoint)}{:else}Unavailable{/if}
      </span>
      <span class="snapshot-context">
        {#if activeStop}<span>{annotation(activeStop)}</span>{:else if endpoint?.id === baseline?.id}<span>Baseline</span>{:else if endpoint}<span>
            {captureAnnotation(endpoint)}
          </span>{/if}
        {#if endpoint?.anchor.kind === 'available'}<span class="branch-detail" class:current-branch={endpoint.anchor.branch === 'current'}>
            <GitBranch class="size-3" aria-hidden="true" />
            {endpoint.anchor.branch === 'abandoned' ? 'Abandoned branch' : 'Current branch'}
          </span>{/if}
      </span>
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
          {#if review.state.from !== null && review.state.to !== null}
            <div
              class="span"
              class:browse-span={!range}
              style:left={position(Math.min(pinIndex, activeIndex))}
              style:right={position(points.length - 1 - Math.max(pinIndex, activeIndex))}
              role="img"
              aria-label={`Selected interval: snapshot ${review.state.from} to snapshot ${review.state.to}`}
            ></div>
            <span class="pin" class:browse-pin={!range} style:left={position(pinIndex)} data-point-id={review.state.from} aria-hidden="true"></span>
          {/if}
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
              disabled={!range && !delta}
              style:left={position(index)}
              aria-label={markerLabel(point, delta)}
              onclick={(event) => selectPoint(event, index)}
            >
              <span class="axis-label" aria-hidden="true">
                <span>{index === 0 || index === activeIndex || day(points[index - 1]) !== day(point) ? day(point) : '\u00a0'}</span><span>{axisClock(point)}</span>
              </span>
              <span class="change-bars" aria-hidden="true">
                {#if delta}<span class="added-bar" class:positive={delta.summary.addedLines > 0} style:height={barHeight(delta.summary.addedLines)}></span><span
                    class="removed-bar"
                    class:positive={delta.summary.removedLines > 0}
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
                {delta ? annotation(delta) : point.id === baseline?.id ? 'Baseline' : captureAnnotation(point)}
              </small>
            </button>
          {/each}
        </div>
      </div>
    </div>
  {/if}
  {#if points.length}
    <div class="mobile-position">
      <span>
        {range
          ? `Pinned ${label(review.state.from)} · End ${label(review.state.to)}`
          : `Change ${Math.max(0, seekIndex + 1)} of ${stops.length} · ${label(review.state.from)} → ${label(review.state.to)}`}
      </span>
      <span>{elapsed()}</span>
    </div>
  {/if}
  {#if gaps.length}
    <p class="hint gap-notice" role="status">{gaps.length} unavailable {gaps.length === 1 ? 'capture' : 'captures'} in selected repositories.</p>
  {:else if unknownDeltas.length}
    <p class="hint gap-notice" role="status">Some timeline changes are unknown.</p>
  {:else if stops.length}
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
  .mobile-position,
  .axis-label,
  .detail-date,
  .current-branch,
  .browse-span,
  .browse-pin {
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
  .snapshot-context {
    display: contents;
  }
  .branch-detail:not(.current-branch) {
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
      border-radius: 0.875rem 0.875rem 0 0;
    }
    .dock-heading {
      order: 0;
      gap: 0.25rem;
    }
    .dock-title {
      flex: 0 0 100%;
      flex-wrap: nowrap;
      gap: 0.25rem;
      margin: 0;
      padding-bottom: 0.3125rem;
      border-bottom: 1px solid var(--border);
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
      border: 0;
      border-radius: 0;
      background: transparent;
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
      height: 4.75rem;
    }
    .point {
      min-width: 3.5rem;
      padding: 0.125rem 0.25rem;
    }
    .axis-label {
      display: flex;
      flex-direction: column;
      gap: 0.0625rem;
      margin-bottom: 0.25rem;
      color: var(--muted-foreground);
      font: 0.5625rem/1.15 var(--font-mono, monospace);
      font-variant-numeric: tabular-nums;
    }
    .change-bars {
      height: 1.25rem;
      margin-bottom: 0.3125rem;
    }
    .change-bars > span {
      width: 4px;
    }
    .change-bars > .positive {
      min-height: 6px;
    }
    .point.current {
      background: transparent;
    }
    .point:disabled {
      opacity: 1;
      cursor: default;
    }
    .point-dot {
      width: 0.4375rem;
      height: 0.4375rem;
      margin-bottom: 0.25rem;
      box-shadow: 0 0 0 2px var(--muted);
    }
    .point.current .point-dot {
      opacity: 0;
    }
    .line {
      top: 3.5rem;
      border-top-width: 3px;
      border-color: color-mix(in srgb, var(--muted-foreground) 55%, var(--muted));
    }
    .span {
      display: block;
      top: 3.3125rem;
      height: 0.5625rem;
      border: 1px solid var(--primary);
      border-radius: 0.1875rem;
      background: color-mix(in srgb, var(--primary) 65%, var(--muted));
      box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary) 14%, transparent);
    }
    .pin {
      display: block;
      top: 3.1875rem;
      width: 0.5rem;
      height: 0.8125rem;
      border-width: 2px;
      border-radius: 0.125rem;
      background: var(--muted);
      pointer-events: none;
    }
    .playhead {
      top: 3.125rem;
      width: 0.9375rem;
      height: 0.9375rem;
      border: 2px solid var(--primary);
      border-radius: 50%;
      background: var(--background);
      box-shadow:
        inset 0 0 0 2px var(--muted),
        0 0 0 3px color-mix(in srgb, var(--primary) 22%, transparent);
      clip-path: none;
      pointer-events: none;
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
      align-self: center;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      flex-wrap: nowrap;
      gap: 0.1875rem;
      width: max-content;
      max-width: min(100%, 24rem);
      margin-top: 0.3125rem;
      padding: 0.3125rem 0.625rem;
      border: 1px solid var(--border);
      border-radius: 0.625rem;
      background: var(--background);
      box-shadow: 0 2px 5px color-mix(in srgb, var(--foreground) 5%, transparent);
      font-size: 0.625rem;
      line-height: 1.3;
      font-variant-numeric: tabular-nums;
    }
    .snapshot-detail,
    .snapshot-context {
      display: block;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .detail-date {
      display: inline;
    }
    .snapshot-context .branch-detail {
      display: inline-flex;
      align-items: center;
      gap: 0.1875rem;
      margin-left: 0.5rem;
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
    .axis-label,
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
