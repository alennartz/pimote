<script module lang="ts">
  const clockFormatter = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const dayFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
  const axisClockFormatter = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
</script>

<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { ScrollArea } from '#lib/components/ui/scroll-area/index.js';
  import { GitBranch, SkipBack, SkipForward } from '@lucide/svelte';
  import type { ChangeHistoryReview } from './review.svelte.js';
  import type { HistoryPoint, HistoryStop } from './projection.js';

  let { review, compact = false }: { review: ChangeHistoryReview; compact?: boolean } = $props();
  const stops = $derived(review.state.projection?.stops ?? []);
  const gaps = $derived(review.state.projection?.gaps ?? []);
  const unknownDeltas = $derived(review.state.projection?.unknownDeltas ?? []);
  const baseline = $derived(review.state.projection?.baseline ?? null);
  const latest = $derived(review.state.projection?.latest ?? null);
  const stopByPointId = $derived.by(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- pure derived index, replaced wholesale
    const map = new Map<number, { stop: HistoryStop; index: number }>();
    for (let i = 0; i < stops.length; i += 1) {
      map.set(stops[i].point.id, { stop: stops[i], index: i });
    }
    return map;
  });
  const historyPointById = $derived.by(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- pure derived index, replaced wholesale
    const map = new Map<number, HistoryPoint>();
    for (const point of review.state.history?.points ?? []) {
      map.set(point.id, point);
    }
    return map;
  });
  const endpoint = $derived(review.state.to === null ? undefined : historyPointById.get(review.state.to));
  const range = $derived(review.state.mode === 'range');
  const allChanges = $derived(review.state.mode === 'summary');
  const points = $derived.by(() => {
    if (!compact && !allChanges) return range && baseline ? [baseline, ...stops.map((stop) => stop.point)] : stops.map((stop) => stop.point);
    const visible = new Set([baseline?.id, review.state.from, review.state.to, ...stops.map((stop) => stop.point.id)]);
    return review.state.history?.points.filter((point) => visible.has(point.id)) ?? [];
  });
  const seekPoints = $derived(range ? points : stops.map((stop) => stop.point));
  const seekPointIds = $derived(new Set(seekPoints.map((point) => point.id)));
  const activeIndex = $derived(indexOf(review.state.to));
  const seekIndex = $derived(allChanges ? seekPoints.length : range ? activeIndex : seekPoints.findIndex((point) => point.id === review.state.to));
  const pinIndex = $derived(indexOf(review.state.from));
  const activeStop = $derived(endpoint ? summary(endpoint) : undefined);
  const maximumLines = $derived(Math.max(1, ...stops.map((stop) => Math.max(stop.summary.addedLines, stop.summary.removedLines))));

  function barHeight(lines: number): string {
    return `${lines === 0 ? 0 : Math.max(6, Math.round((lines / maximumLines) * 24))}px`;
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
  let rail = $state<HTMLDivElement | null>(null);
  let activeOffset = $state(0);
  let railWidth = $state(0);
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
      if (!disposed) {
        follow(container, axis, index, count, compactLayout);
        alignCallout();
      }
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

  let alignCalloutRaf: number | null = null;
  let dragSeekRaf: number | null = null;
  let pendingDragSeekId: number | null = null;
  let lastDragSeekId: number | null = null;

  onDestroy(() => {
    if (alignCalloutRaf !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(alignCalloutRaf);
      alignCalloutRaf = null;
    }
    if (dragSeekRaf !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(dragSeekRaf);
      dragSeekRaf = null;
    }
    pendingDragSeekId = null;
  });

  function alignCallout(): void {
    if (!rail || !track) return;
    const viewport = rail.getBoundingClientRect();
    const axis = track.getBoundingClientRect();
    railWidth = viewport.width;
    activeOffset = Math.max(0, Math.min(viewport.width, axis.left - viewport.left + (points.length <= 1 ? 0 : (activeIndex / (points.length - 1)) * axis.width)));
  }

  function scheduleAlignCallout(): void {
    if (alignCalloutRaf !== null) return;
    if (typeof requestAnimationFrame === 'undefined') {
      alignCallout();
      return;
    }
    alignCalloutRaf = requestAnimationFrame(() => {
      alignCalloutRaf = null;
      alignCallout();
    });
  }

  function indexOf(id: number | null): number {
    if (id === null || points.length === 0) return 0;
    const index = points.findLastIndex((point) => point.id <= id);
    return Math.max(0, index);
  }

  function label(id: number | null): string {
    if (compact) return id === null ? 'unavailable' : id === baseline?.id ? 'Start' : `S${id}`;
    if (id === baseline?.id) return 'baseline';
    const stopEntry = id === null ? undefined : stopByPointId.get(id);
    if (stopEntry !== undefined) return `Δ${stopEntry.index + 1}`;
    if (id === latest?.id) return 'latest';
    const point = id === null ? undefined : historyPointById.get(id);
    return point ? `capture ${point.id} · ${clock(point)}` : 'unavailable';
  }

  function clock(point: HistoryPoint): string {
    const time = Date.parse(point.timestamp);
    return Number.isNaN(time) ? point.timestamp : clockFormatter.format(time);
  }

  function day(point: HistoryPoint): string {
    const time = Date.parse(point.timestamp);
    return Number.isNaN(time) ? '' : dayFormatter.format(time);
  }

  function axisClock(point: HistoryPoint): string {
    const time = Date.parse(point.timestamp);
    return Number.isNaN(time) ? point.timestamp : axisClockFormatter.format(time);
  }

  function summary(point: HistoryPoint): HistoryStop | undefined {
    return stopByPointId.get(point.id)?.stop;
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
    const stopEntry = delta ? stopByPointId.get(point.id) : undefined;
    const change = point.id === baseline?.id ? 'Baseline' : stopEntry !== undefined ? `Change ${stopEntry.index + 1}` : `Capture ${point.id}`;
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

  function resolvePointIdAt(index: number, visible: ReadonlyArray<HistoryPoint> = points): number | null {
    const point = visible[Math.max(0, Math.min(visible.length - 1, index))];
    if (!point) return null;
    if (range) return point.id;
    const next = seekPoints.findIndex((candidate) => candidate.id >= point.id);
    const target = seekPoints[Math.max(0, Math.min(seekPoints.length - 1, next < 0 ? seekPoints.length - 1 : next))];
    return target ? target.id : null;
  }

  function cancelPendingDragSeek(): void {
    if (dragSeekRaf !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(dragSeekRaf);
      dragSeekRaf = null;
    }
    pendingDragSeekId = null;
  }

  function flushPendingDragSeek(): void {
    const targetId = pendingDragSeekId;
    cancelPendingDragSeek();
    if (targetId !== null && targetId !== lastDragSeekId) {
      lastDragSeekId = targetId;
      void review.seek(targetId);
    }
  }

  function scheduleDragSeek(index: number, visible: ReadonlyArray<HistoryPoint> = points): void {
    const targetId = resolvePointIdAt(index, visible);
    if (targetId === null) return;
    if (targetId === lastDragSeekId && pendingDragSeekId === null) return;
    pendingDragSeekId = targetId;
    if (dragSeekRaf !== null) return;
    if (typeof requestAnimationFrame === 'undefined') {
      flushPendingDragSeek();
      return;
    }
    dragSeekRaf = requestAnimationFrame(() => {
      dragSeekRaf = null;
      const nextId = pendingDragSeekId;
      pendingDragSeekId = null;
      if (nextId !== null && nextId !== lastDragSeekId) {
        lastDragSeekId = nextId;
        void review.seek(nextId);
      }
    });
  }

  function move(index: number): void {
    const point = seekPoints[Math.max(0, Math.min(seekPoints.length - 1, index))];
    if (point) {
      lastDragSeekId = point.id;
      void review.seek(point.id);
    }
  }

  function moveAt(index: number, visible: ReadonlyArray<HistoryPoint> = points): void {
    const targetId = resolvePointIdAt(index, visible);
    if (targetId !== null) {
      lastDragSeekId = targetId;
      void review.seek(targetId);
    }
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
    cancelPendingDragSeek();
    lastDragSeekId = null;
    if (gesture?.mobile && gesture.horizontal && gesture.startId !== null) void review.seek(gesture.startId);
  }

  function pointerDown(event: PointerEvent): void {
    if (pointer.current) {
      if (!event.isPrimary && event.pointerType === 'touch') cancelDrag();
      return;
    }
    if (!event.isPrimary || event.button !== 0 || !points.length) return;
    pointer.suppressClick = false;
    cancelPendingDragSeek();
    lastDragSeekId = review.state.to;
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
      scheduleDragSeek(indexAt(event.clientX));
      return;
    }
    const dx = event.clientX - gesture.x;
    const dy = event.clientY - gesture.y;
    if (!gesture.horizontal) {
      if (Math.abs(dy) >= 10 && Math.abs(dy) >= Math.abs(dx)) {
        pointer.current = null;
        cancelPendingDragSeek();
        return;
      }
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy) * 1.25) return;
      gesture.horizontal = true;
    }
    scheduleDragSeek(gesture.start - Math.round(dx / Math.max(1, gesture.pitch)), gesture.points);
  }

  function pointerUp(event: PointerEvent): void {
    const gesture = pointer.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    pointer.current = null;
    if (gesture.mobile && gesture.horizontal) {
      cancelPendingDragSeek();
      pointer.suppressClick = true;
      const travel = gesture.x - event.clientX;
      const count = Math.abs(travel) < 24 ? 0 : Math.sign(travel) * Math.max(1, Math.round(Math.abs(travel) / Math.max(1, gesture.pitch)));
      moveAt(gesture.start + count, gesture.points);
    } else if (gesture.mobile) {
      cancelPendingDragSeek();
      moveAt(indexAt(event.clientX));
    } else {
      flushPendingDragSeek();
    }
    lastDragSeekId = null;
    if (event.currentTarget instanceof HTMLElement && event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  export function cancelLongPress(pointerId: number): void {
    if (pointer.current?.id !== pointerId) return;
    pointer.current = null;
    cancelPendingDragSeek();
    lastDragSeekId = null;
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
    if (point && seekPointIds.has(point.id)) void review.seek(point.id);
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
  <button
    type="button"
    class="mode"
    disabled={!range && review.state.to === null}
    onclick={() => void (allChanges ? review.explore() : range ? review.browseChanges() : review.pinRange())}
  >
    {allChanges || range ? 'Browse changes' : 'Start range here'}
  </button>
{/snippet}

<section class="dock" aria-label="Session timeline" style:--active-x={`${activeOffset}px`} style:--rail-width={`${railWidth}px`}>
  <div class="dock-heading">
    <div class="dock-title">
      <h2>Session timeline</h2>
      <span>{stops.length} changes · {elapsed()}</span>
    </div>
    <div class="transport" role="group" aria-label="Browse changes">
      <button type="button" aria-label="Previous change" title="Previous change (←)" disabled={seekIndex <= 0} onclick={() => move(seekIndex - 1)}>
        <SkipBack class="size-4" aria-hidden="true" />
      </button>
      <button type="button" aria-label="Next change" title="Next change (→)" disabled={seekIndex >= seekPoints.length - 1} onclick={() => move(seekIndex + 1)}>
        <SkipForward class="size-4" aria-hidden="true" />
      </button>
      <output aria-label="Selected timeline position">
        {#if allChanges}All changes{:else}{Math.max(0, seekIndex + 1)} <span>/ {seekPoints.length}</span>{/if}
      </output>
    </div>
    <div class="desktop-range-controls">
      {@render rangeControls()}
      <button type="button" aria-pressed={allChanges} onclick={() => void review.showSummary()}>All session changes</button>
    </div>
    <details class="range-options">
      <summary aria-label="Range options" data-review-focus="range-options">
        <span>{range ? 'Pinned range' : 'Range'}</span><span class="range-preview" aria-hidden="true">{label(review.state.from)} → {label(review.state.to)}</span>
      </summary>
      <div class="range-options-content" role="group" aria-label="Range actions">{@render rangeControls()}</div>
    </details>
    {#if endpoint?.anchor.kind === 'available'}
      <button type="button" class="more-options" aria-label="More options" aria-haspopup="menu" title="More options" data-transcript-options data-review-focus="timeline-options">
        •••
      </button>
    {/if}
  </div>
  {#if points.length}
    <ScrollArea
      orientation="horizontal"
      class="timeline-scroll-area"
      bind:viewportRef={rail}
      viewportProps={{ class: 'rail', role: 'toolbar', 'aria-label': 'Change timeline', 'data-review-focus': 'timeline-rail', onkeydown: keydown, onscroll: scheduleAlignCallout }}
    >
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
              class:browse-span={!range && !allChanges}
              style:left={position(Math.min(pinIndex, activeIndex))}
              style:right={position(points.length - 1 - Math.max(pinIndex, activeIndex))}
              role="img"
              aria-label={`Selected interval: snapshot ${review.state.from} to snapshot ${review.state.to}`}
            ></div>
            <span class="pin" class:browse-pin={!range && !allChanges} style:left={position(pinIndex)} data-point-id={review.state.from} aria-hidden="true"></span>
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
                <span>{index === 0 || index === activeIndex || day(points[index - 1]) !== day(point) ? day(point) : '\u00a0'}</span><span>
                  {index % 2 === 0 || index === activeIndex ? axisClock(point) : '\u00a0'}
                </span>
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
    </ScrollArea>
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
  {/if}
  {#if points.length}
    <div class="mobile-position">
      <span>
        {allChanges
          ? 'All session changes'
          : range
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
    <p class="hint seek-hint">Click or swipe to seek. Use ← →, Home and End.</p>
  {:else}
    <p class="hint">No recorded changes in the selected repositories.</p>
  {/if}
</section>

<style>
  .dock {
    --timeline-active: var(--status-active, var(--chart-2));
    --callout-width: min(18rem, 100%);
    --callout-left: clamp(0px, calc(var(--active-x) - 9rem), max(0px, calc(var(--rail-width) - 18rem)));
    flex: none;
    min-width: 0;
    padding: 0.625rem 0.875rem 0.5rem;
    color: var(--foreground);
    background: color-mix(in srgb, var(--background) 78%, var(--muted));
    border-top: 1px solid var(--border);
  }
  .dock-heading,
  .transport,
  .jumps {
    display: flex;
    align-items: center;
  }
  .dock-heading {
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .dock-title {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-inline-end: 0.75rem;
  }
  .dock-title h2 {
    font-size: 0.6875rem;
    font-weight: 650;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .dock-title > span,
  .transport output,
  .readout,
  .hint {
    color: var(--muted-foreground);
    font-size: 0.6875rem;
    font-variant-numeric: tabular-nums;
  }
  .desktop-range-controls {
    display: contents;
  }
  .range-options,
  .mobile-point-name,
  .mobile-position,
  .axis-label,
  .current-branch,
  .range-preview {
    display: none;
  }
  .dock button:not(.point),
  .range-options > summary {
    min-height: 2rem;
    padding: 0.25rem 0.625rem;
    border: 1px solid var(--border);
    border-radius: 0.375rem;
    background: transparent;
    color: var(--foreground);
    font-size: 0.6875rem;
    line-height: 1.25;
    cursor: pointer;
  }
  .transport {
    gap: 0;
  }
  .transport button:not(.point) {
    width: 2rem;
    padding-inline: 0;
    border-radius: 0.375rem 0 0 0.375rem;
    display: grid;
    place-items: center;
  }
  .transport button + button:not(.point) {
    border-inline-start: 0;
    border-radius: 0 0.375rem 0.375rem 0;
  }
  .transport output {
    min-width: 3.25rem;
    padding-inline: 0.5rem 0;
    color: var(--foreground);
    text-align: center;
    white-space: nowrap;
  }
  .transport output span {
    color: var(--muted-foreground);
  }
  .jumps {
    gap: 0.375rem;
  }
  .mode {
    margin-inline-start: auto;
  }
  .dock button:not(.point):hover:not(:disabled),
  .range-options > summary:hover,
  .range-options[open] > summary {
    background: var(--muted);
    border-color: var(--muted-foreground);
  }
  .dock button:disabled {
    color: var(--muted-foreground);
    cursor: default;
  }
  .transport button:disabled :global(svg) {
    opacity: 0.4;
  }
  .dock button:focus-visible,
  :global(.timeline-scroll-area > .rail:focus-visible),
  .range-options > summary:focus-visible {
    outline: 2px solid var(--timeline-active);
    outline-offset: 3px;
  }
  .point:focus-visible {
    outline-offset: -1px;
  }
  .more-options {
    flex-shrink: 0;
    min-width: 2rem;
    font-weight: 700;
    letter-spacing: 0.08em;
  }
  :global(.timeline-scroll-area) {
    margin-top: 0.5rem;
  }
  :global(.timeline-scroll-area > .rail) {
    touch-action: pan-y;
  }
  .track-wrap {
    min-width: var(--track-width);
    padding-inline: 4.5rem;
  }
  .track {
    position: relative;
    height: 6rem;
    touch-action: pan-y;
    user-select: none;
  }
  .line {
    position: absolute;
    inset: 2.1875rem 0 auto;
    height: 2px;
    border-radius: 1px;
    background: color-mix(in srgb, var(--muted-foreground) 45%, transparent);
  }
  .span {
    position: absolute;
    top: 2.1875rem;
    height: 2px;
    background: var(--timeline-active);
  }
  .pin {
    position: absolute;
    top: 1.9375rem;
    z-index: 1;
    width: 0.4375rem;
    height: 0.625rem;
    transform: translateX(-50%);
    border: 2px solid var(--timeline-active);
    border-radius: 1px;
    background: var(--background);
    pointer-events: none;
  }
  .playhead {
    position: absolute;
    top: 1.875rem;
    z-index: 2;
    width: 0.75rem;
    height: 0.75rem;
    transform: translateX(-50%);
    border: 2px solid var(--timeline-active);
    border-radius: 50%;
    background: var(--timeline-active);
    box-shadow:
      0 0 0 3px color-mix(in srgb, var(--timeline-active) 18%, transparent),
      0 0 12px color-mix(in srgb, var(--timeline-active) 24%, transparent);
    pointer-events: none;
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
  .point:hover:not(:disabled) {
    background: color-mix(in srgb, var(--foreground) 5%, transparent);
  }
  .point-dot {
    display: block;
    width: 0.5rem;
    height: 0.5rem;
    border: 2px solid var(--background);
    border-radius: 50%;
    background: var(--muted-foreground);
    box-sizing: content-box;
    margin-bottom: 0.375rem;
  }
  .point.current .point-dot {
    opacity: 0;
  }
  .point.current .point-name,
  .point.current .mobile-point-name {
    color: var(--foreground);
    font-weight: 700;
  }
  .point-name {
    font-size: 0.6875rem;
    font-weight: 500;
  }
  .point-time {
    margin-top: 0.25rem;
    color: var(--muted-foreground);
    font-size: 0.625rem;
  }
  .change-bars {
    display: flex;
    align-items: end;
    gap: 3px;
    height: 1.5rem;
    margin-bottom: 0.125rem;
  }
  .change-bars > span {
    display: block;
    width: 5px;
    max-height: 100%;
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
    margin-top: 0.25rem;
    color: var(--muted-foreground);
    font: 0.625rem/1.2 var(--font-sans, sans-serif);
  }
  .selection-detail {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
    width: var(--callout-width);
    margin-top: 0.25rem;
    margin-inline-start: var(--callout-left);
    padding: 0.3125rem 0.5rem;
    border-top: 1px solid color-mix(in srgb, var(--timeline-active) 45%, var(--border));
    border-radius: 0 0 0.375rem 0.375rem;
    background: color-mix(in srgb, var(--timeline-active) 5%, transparent);
    color: var(--muted-foreground);
    font-size: 0.625rem;
    line-height: 1.35;
    font-variant-numeric: tabular-nums;
  }
  .selection-detail::before {
    content: '';
    position: absolute;
    top: -0.375rem;
    left: clamp(0.5rem, calc(var(--active-x) - var(--callout-left)), calc(100% - 0.5rem));
    width: 1px;
    height: 0.375rem;
    background: color-mix(in srgb, var(--timeline-active) 60%, transparent);
  }
  .selection-detail strong {
    color: var(--foreground);
    font-weight: 650;
  }
  .snapshot-detail,
  .snapshot-context {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.125rem 0.375rem;
  }
  .snapshot-detail {
    display: block;
  }
  .branch-detail:not(.current-branch) {
    display: inline-flex;
    align-items: center;
    gap: 0.1875rem;
  }
  .hint {
    margin-top: 0.375rem;
  }
  @media (max-width: 740px) {
    .dock {
      padding: 0.5rem 0.75rem;
    }
    .dock-heading {
      flex-wrap: nowrap;
      gap: 0.375rem;
    }
    .dock-title {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }
    .transport {
      flex-shrink: 0;
    }
    .desktop-range-controls {
      display: none;
    }
    .range-options {
      position: relative;
      display: block;
      min-width: 0;
      margin-inline-start: auto;
    }
    .range-options > summary {
      display: flex;
      align-items: center;
      gap: 0.375rem;
      list-style: none;
      white-space: nowrap;
    }
    .range-options > summary > span:first-child {
      flex-shrink: 0;
    }
    .range-options > summary::-webkit-details-marker {
      display: none;
    }
    .range-options > summary::after {
      content: '⌄';
      color: var(--muted-foreground);
    }
    .range-options[open] > summary::after {
      content: '⌃';
    }
    .range-preview {
      display: block;
      min-width: 0;
      overflow: hidden;
      color: var(--muted-foreground);
      font-size: 0.625rem;
      text-overflow: ellipsis;
    }
    .range-options-content {
      position: absolute;
      bottom: calc(100% + 0.5rem);
      right: 0;
      z-index: 5;
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 0.625rem;
      width: min(18rem, calc(100vw - 2rem));
      padding: 0.75rem;
      border: 1px solid var(--border);
      border-radius: 0.5rem;
      background: var(--background);
      box-shadow: 0 4px 16px color-mix(in srgb, var(--foreground) 12%, transparent);
    }
    .range-options-content .mode {
      margin-inline-start: 0;
    }
    .range-options-content .jumps {
      align-items: stretch;
    }
    .range-options-content .jumps button {
      flex: 1;
    }
    :global(.timeline-scroll-area) {
      margin-top: 0.25rem;
      --scroll-area-horizontal-track: 0px;
    }
    .track-wrap {
      min-width: var(--mobile-track-width);
      padding-inline: 2rem;
    }
    .track {
      height: 4.625rem;
    }
    .point {
      min-width: 3.5rem;
      padding: 0.125rem 0.25rem;
    }
    .point:disabled {
      opacity: 1;
    }
    .axis-label {
      display: flex;
      flex-direction: column;
      gap: 0.0625rem;
      margin-bottom: 0.125rem;
      color: var(--muted-foreground);
      font: 0.5625rem/1 var(--font-mono, monospace);
      font-variant-numeric: tabular-nums;
    }
    .change-bars {
      height: 1.25rem;
      margin-bottom: 0.25rem;
    }
    .change-bars > span {
      width: 4px;
    }
    .change-bars > .positive {
      min-height: 6px;
    }
    .point-dot {
      width: 0.375rem;
      height: 0.375rem;
      margin-bottom: 0.1875rem;
    }
    .line,
    .span {
      top: 3.1875rem;
    }
    .pin {
      top: 2.9375rem;
    }
    .playhead {
      top: 2.875rem;
    }
    .point-name,
    .point-time,
    .point small {
      display: none;
    }
    .mobile-point-name {
      display: block;
      color: var(--muted-foreground);
      font-size: 0.625rem;
      font-weight: 500;
    }
    .selection-detail {
      margin-top: 0.25rem;
      padding-block: 0.25rem;
      line-height: 1.2;
    }
    .snapshot-context .branch-detail {
      display: inline-flex;
      align-items: center;
      gap: 0.1875rem;
    }
    .mobile-position {
      display: flex;
      justify-content: space-between;
      gap: 0.5rem;
      margin-top: 0.25rem;
      color: var(--muted-foreground);
      font-size: 0.5625rem;
      line-height: 1.25;
      font-variant-numeric: tabular-nums;
    }
    .mobile-position > span:first-child {
      min-width: 0;
    }
    .mobile-position > span:last-child {
      flex-shrink: 0;
    }
    .hint {
      font-size: 0.625rem;
      line-height: 1.3;
    }
    .seek-hint {
      display: none;
    }
  }
  @media (max-width: 370px) {
    .range-preview {
      display: none;
    }
  }
  @media (max-height: 500px) {
    .dock {
      padding-block: 0.375rem;
    }
    .seek-hint,
    .selection-detail,
    .dock-title > span,
    .change-bars,
    .axis-label,
    .point-time {
      display: none;
    }
    :global(.timeline-scroll-area) {
      margin-top: 0.25rem;
    }
    .track {
      height: 2.5rem;
    }
    .line,
    .span {
      top: 0.4375rem;
    }
    .pin {
      top: 0.1875rem;
    }
    .playhead {
      top: 0.125rem;
    }
  }
</style>
