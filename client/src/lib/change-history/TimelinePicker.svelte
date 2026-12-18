<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { ArrowRight, GitBranch, GripVertical, MessageSquareText, RotateCcw, X } from '@lucide/svelte';
  import { comparisonTotals } from './comparison.js';
  import type { ChangeHistoryReview } from './review.svelte.js';
  import type { TimelineRange, TimelineRow } from './timeline.js';

  type Edge = 'start' | 'end';
  let {
    review,
    rows: captures,
    compact,
    trigger,
    initial,
    focusId,
    onShowTranscript,
    onDismiss,
  }: {
    review: ChangeHistoryReview;
    rows: TimelineRow[];
    compact: boolean;
    trigger: HTMLButtonElement;
    initial: TimelineRange;
    focusId: number;
    onShowTranscript?: (id: number) => void;
    onDismiss: () => void;
  } = $props();

  let dialog: HTMLDialogElement;
  let list: HTMLDivElement;
  const applied = untrack(() => initial);
  let draft = $state(applied);
  let moving = $state<Edge>();
  let menu = $state.raw<{ row: TimelineRow; top: number }>();
  let totals = $state<ReturnType<typeof comparisonTotals> | null>();
  const rows = $derived(captures.filter((row) => !row.unchanged || row.id === applied.from || row.id === applied.to || row.id === draft.from || row.id === draft.to));
  const start = $derived(rows.find((row) => row.id === draft.from));
  const end = $derived(rows.find((row) => row.id === draft.to));
  const latest = $derived(rows.at(-1));
  const baseline = $derived(review.state.projection?.baseline?.id);
  const startLabel = $derived(start?.id === baseline ? 'Start' : start?.label);
  const endLabel = $derived(end === latest ? 'Latest' : end?.label);
  const unchanged = $derived(draft.from === review.state.from && draft.to === review.state.to && draft.mode === review.state.mode);
  const partial = $derived(totals?.unknownContents || totals?.unavailable);
  const suffix = $derived(totals?.unknown || partial ? '?' : '');

  $effect(() => {
    const { from, to, mode } = draft;
    if (moving || !start || !end) return;
    if (unchanged) {
      totals = review.state.comparison ? comparisonTotals(review.state.comparison) : null;
      return;
    }
    totals = undefined;
    const request = new AbortController();
    const timer = setTimeout(async () => {
      const comparison = await review.previewComparison(mode, from, to).catch(() => null);
      if (!request.signal.aborted) totals = comparison ? comparisonTotals(comparison) : null;
    }, 140);
    return () => {
      request.abort();
      clearTimeout(timer);
    };
  });

  function positionPicker(): void {
    const anchor = trigger.getBoundingClientRect();
    dialog.style.setProperty('--left', `${Math.max(8, Math.min(anchor.left, window.innerWidth - 436))}px`);
    dialog.style.setProperty('--bottom', `${window.innerHeight - anchor.top + 16}px`);
  }

  onMount(() => {
    positionPicker();
    dialog.showModal();
    focusRow(focusId);
    return stopDrag;
  });

  function dismiss(): void {
    dialog.close();
    onDismiss();
  }

  function apply(): void {
    if (!unchanged) {
      if (draft.mode === 'seek') void review.seekChange(draft.to);
      else if (draft.from === baseline && draft.to === latest?.id) void review.showSummary();
      else void review.compareRange(draft.from, draft.to);
    }
    dismiss();
  }

  function valid(edge: Edge, id: number): boolean {
    return edge === 'start' ? id < draft.to : id > draft.from;
  }

  function focusRow(id: number, handle = false): void {
    const row = list.querySelector<HTMLElement>(`[data-row="${id}"]`);
    row?.querySelector<HTMLButtonElement>(handle ? '.handle' : '.pick')?.focus();
    row?.scrollIntoView?.({ block: 'nearest' });
  }

  function choose(range: TimelineRange, focus: number, handle = false): void {
    draft = range;
    moving = undefined;
    menu = undefined;
    void tick().then(() => focusRow(focus, handle));
  }

  function move(edge: Edge, id: number): TimelineRange {
    const from = edge === 'start' ? id : draft.from;
    const to = edge === 'end' ? id : draft.to;
    return { from, to, mode: from === baseline && to === latest?.id ? 'summary' : 'range' };
  }

  function tapRow(row: TimelineRow, button: HTMLButtonElement): void {
    if (moving) {
      choose(move(moving, row.id), row.id);
      return;
    }
    if (menu?.row.id === row.id) {
      menu = undefined;
      return;
    }
    if (!row.change && (row === start || row === end) && (!onShowTranscript || row.point.anchor.kind !== 'available')) {
      moving = row === start ? 'start' : 'end';
      return;
    }
    const rect = button.getBoundingClientRect();
    const box = list.getBoundingClientRect();
    const top = rect.bottom + 48 <= box.bottom ? rect.bottom - box.top : Math.max(0, rect.top - box.top - 46);
    menu = { row, top };
    void tick().then(() => dialog.querySelector<HTMLButtonElement>('.actions button')?.focus({ preventScroll: true }));
  }

  function cancelEdit(): void {
    const edge = drag?.edge ?? moving;
    if (drag) draft = drag.initial;
    stopDrag();
    const focus = menu?.row.id ?? (edge === 'start' ? draft.from : draft.to);
    menu = undefined;
    moving = undefined;
    void tick().then(() => focusRow(focus, !!edge));
  }

  function rowAt(index: number, edge?: Edge): TimelineRow | undefined {
    const min = edge === 'end' ? rows.findIndex((row) => row === start) + 1 : 0;
    const max = edge === 'start' ? rows.findIndex((row) => row === end) - 1 : rows.length - 1;
    return min <= max ? rows[Math.max(min, Math.min(max, index))] : undefined;
  }

  function navigate(event: KeyboardEvent, index: number, edge?: Edge): void {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const direction = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    if (!direction && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const target = direction ? index + direction : event.key === 'Home' ? 0 : rows.length - 1;
    const row = rowAt(target, edge ?? moving);
    if (!row) return;
    if (edge) choose(move(edge, row.id), row.id, true);
    else focusRow(row.id);
  }

  interface Drag {
    id: number;
    edge: Edge;
    initial: TimelineRange;
    startY: number;
    y: number;
    active: boolean;
    frame?: number;
  }
  let drag: Drag | undefined;

  function beginDrag(event: PointerEvent, edge: Edge): void {
    if (!event.isPrimary || event.button !== 0 || drag) return;
    drag = { id: event.pointerId, edge, initial: draft, startY: event.clientY, y: event.clientY, active: false };
  }

  function dragToRow(gesture: Drag): void {
    const box = list.getBoundingClientRect();
    const height = list.firstElementChild?.getBoundingClientRect().height;
    if (!height) return;
    const index = Math.floor((gesture.y - box.top + list.scrollTop) / height);
    const row = rowAt(index, gesture.edge);
    if (row && row !== (gesture.edge === 'start' ? start : end)) {
      const original = gesture.edge === 'start' ? gesture.initial.from : gesture.initial.to;
      draft = row.id === original ? gesture.initial : move(gesture.edge, row.id);
    }
    const scroll = gesture.y < box.top + 24 ? -10 : gesture.y > box.bottom - 24 ? 10 : 0;
    if (scroll && gesture.frame === undefined) {
      gesture.frame = requestAnimationFrame(() => {
        gesture.frame = undefined;
        const before = list.scrollTop;
        list.scrollTop += scroll;
        if (list.scrollTop !== before) dragToRow(gesture);
      });
    }
  }

  function dragMove(event: PointerEvent): void {
    if (!drag || drag.id !== event.pointerId) return;
    if (!drag.active) {
      if (Math.abs(event.clientY - drag.startY) < 5) return;
      drag.active = true;
      list.setPointerCapture?.(drag.id);
      menu = undefined;
      moving = drag.edge;
    }
    drag.y = event.clientY;
    dragToRow(drag);
  }

  function stopDrag(): void {
    if (drag?.frame !== undefined) cancelAnimationFrame(drag.frame);
    drag = undefined;
  }

  function release(event: PointerEvent): void {
    if (event.pointerId !== drag?.id || (event.type === 'lostpointercapture' && event.target !== list)) return;
    const { active, edge, initial: original } = drag;
    stopDrag();
    if (!active) return;
    if (event.type !== 'pointerup') draft = original;
    moving = undefined;
    void tick().then(() => focusRow(edge === 'start' ? draft.from : draft.to, true));
  }
</script>

<svelte:window onresize={positionPicker} onpointermove={dragMove} onpointerup={release} onpointercancel={release} />

<dialog
  bind:this={dialog}
  class:compact
  aria-label="Compare snapshots"
  oncancel={(event) => {
    event.preventDefault();
    if (menu || moving || drag) cancelEdit();
    else dismiss();
  }}
  onpointerdown={(event) => {
    if (event.target === dialog) dismiss();
    else if (menu && event.target instanceof Element && !event.target.closest('.actions, .pick')) menu = undefined;
  }}
>
  <header>
    <h2>Compare snapshots</h2>
    <button
      type="button"
      class="reset"
      disabled={!latest || baseline === undefined}
      onclick={() => latest && baseline !== undefined && choose({ mode: 'summary', from: baseline, to: latest.id }, baseline)}
    >
      <RotateCcw size={14} />All changes
    </button>
    <button type="button" aria-label="Close" onclick={dismiss}><X size={17} /></button>
  </header>
  <div class="body">
    <div class="snapshots" bind:this={list} onscroll={() => (menu = undefined)} onlostpointercapture={release}>
      {#each rows as row, index (row.id)}
        {@const edge = row === start ? 'start' : row === end ? 'end' : undefined}
        <div
          class="point"
          class:included={row.id > draft.from && row.id < draft.to}
          class:start={edge === 'start'}
          class:end={edge === 'end'}
          class:opened={menu?.row === row}
          data-row={row.id}
        >
          <button
            type="button"
            class="pick"
            aria-label={row.title}
            title={row.title}
            aria-expanded={menu?.row === row}
            disabled={!!moving && !valid(moving, row.id)}
            tabindex={row === end || (moving === 'start' && row === start) ? 0 : -1}
            onkeydown={(event) => navigate(event, index)}
            onclick={(event) => tapRow(row, event.currentTarget)}
          >
            <span class="dot"></span>
            <time datetime={row.point.timestamp}>{row.label}</time>
            <span class="description">{row.description}</span>
            {#if row.abandoned}<GitBranch size={14} aria-label="Abandoned branch" />{/if}
            {#if row.metrics && !edge}
              <span class="counts"><span>{row.metrics.added}</span> <span>{row.metrics.removed}</span></span>
            {/if}
          </button>
          {#if edge}
            <button
              type="button"
              class="handle"
              aria-label={`Move ${edge} from ${row.label}`}
              aria-pressed={moving === edge}
              onpointerdown={(event) => beginDrag(event, edge)}
              onkeydown={(event) => navigate(event, index, edge)}
              onclick={() => (moving = moving === edge ? undefined : edge)}
            >
              <span><GripVertical size={13} />{edge === 'start' ? 'Start' : 'End'}</span>
            </button>
          {/if}
        </div>
      {/each}
    </div>
    {#if menu}
      {@const row = menu.row}
      <div class="actions" style:top={`${menu.top}px`} role="group" aria-label={`Snapshot ${row.id} actions`}>
        {#if row !== start && valid('start', row.id)}
          <button type="button" onclick={() => choose(move('start', row.id), row.id)}>Start here</button>
        {/if}
        {#if row !== end && valid('end', row.id)}
          <button type="button" onclick={() => choose(move('end', row.id), row.id)}>End here</button>
        {/if}
        {#if row.change}
          {@const from = row.change.stop.from}
          <button type="button" onclick={() => choose({ mode: 'seek', from, to: row.id }, row.id)}>Only this change</button>
        {/if}
        {#if onShowTranscript && row.point.anchor.kind === 'available'}
          <button
            type="button"
            aria-label="Show in transcript"
            title="Show in transcript"
            onclick={() => {
              dismiss();
              onShowTranscript?.(row.id);
            }}
          >
            <MessageSquareText size={15} />
          </button>
        {/if}
      </div>
    {/if}
  </div>
  <footer>
    <div class="total" aria-live="polite">
      {#if moving}<b>Pick a new {moving}</b>
      {:else if totals?.available}
        <b>{totals.files} {partial ? 'known ' : ''}{totals.files === 1 ? 'file' : 'files'}</b>
        <span class="counts"><span>+{totals.added}{suffix}</span> <span>−{totals.removed}{suffix}</span></span>
      {:else}{totals === undefined ? 'Comparing…' : 'Totals unavailable'}{/if}
      {#if !moving && end !== latest}<small>Read only</small>{/if}
    </div>
    {#if moving}
      <button type="button" aria-label="Cancel move" onclick={cancelEdit}>Cancel</button>
    {:else}
      <button type="button" class="apply" disabled={!start || !end} aria-label={`Compare ${startLabel} to ${endLabel}`} onclick={apply}>
        Compare {startLabel}
        <ArrowRight size={14} />
        {endLabel}
      </button>
    {/if}
  </footer>
</dialog>

<style>
  dialog {
    --tint: color-mix(in srgb, var(--status-active) 9%, var(--popover));
    --track: color-mix(in srgb, var(--status-active) 60%, var(--popover));
    position: fixed;
    inset: auto auto var(--bottom) var(--left);
    width: min(26.75rem, 100vw - 1rem);
    max-width: none;
    max-height: calc(100dvh - var(--bottom) - 1rem);
    margin: 0;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 0.75rem;
    color: var(--popover-foreground);
    background: var(--popover);
    box-shadow: 0 -6px 40px var(--shadow-color);
    font-size: 0.8125rem;
    overflow: hidden;
  }
  dialog[open] {
    display: flex;
    flex-direction: column;
  }
  dialog::backdrop {
    background: color-mix(in srgb, var(--foreground) 4%, transparent);
  }
  dialog.compact {
    inset: auto 0 0;
    width: 100%;
    max-height: 87dvh;
    border: none;
    border-radius: 1rem 1rem 0 0;
    padding-bottom: env(safe-area-inset-bottom);
  }
  dialog.compact::backdrop {
    background: color-mix(in srgb, var(--foreground) 20%, transparent);
  }
  button,
  header,
  footer,
  .point,
  .actions,
  .handle span,
  .total {
    display: flex;
    align-items: center;
  }
  button {
    justify-content: center;
    min-height: 2rem;
    gap: 0.375rem;
    border-radius: 0.4375rem;
    padding: 0 0.5rem;
    white-space: nowrap;
    cursor: pointer;
  }
  button:disabled {
    cursor: default;
    opacity: 0.5;
  }
  button:focus-visible {
    outline: 2px solid var(--status-active);
    outline-offset: -2px;
  }
  button:hover:enabled,
  .opened {
    background-color: var(--tint);
  }
  header,
  footer {
    flex: none;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem 0.5rem 1.0625rem;
  }
  header {
    border-bottom: 1px solid var(--border);
  }
  h2 {
    margin-right: auto;
    font-weight: 630;
    font-size: 0.9375rem;
  }
  .reset,
  .actions button {
    color: var(--link);
    font-size: 0.75rem;
    font-weight: 540;
  }
  .body {
    display: flex;
    flex-direction: column;
    min-height: 0;
    position: relative;
  }
  .snapshots {
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
  }
  .point {
    height: 2.4375rem;
    position: relative;
  }
  .compact .point {
    height: 2.75rem;
  }
  .point::before {
    content: '';
    position: absolute;
    left: 1.34375rem;
    inset-block: 0;
    width: 2px;
    pointer-events: none;
    background: var(--border);
  }
  .point:first-child::before {
    top: 50%;
  }
  .point:last-child::before {
    bottom: 50%;
  }
  .start::before {
    background: linear-gradient(var(--border) 50%, var(--track) 50%);
  }
  .end::before {
    background: linear-gradient(var(--track) 50%, var(--border) 50%);
  }
  .included::before,
  .start:first-child::before,
  .end:last-child::before {
    background: var(--track);
  }
  .start,
  .end {
    background: var(--tint);
  }
  .pick {
    flex: 1;
    justify-content: flex-start;
    min-width: 0;
    gap: 0.625rem;
    height: 100%;
    padding: 0 0.75rem 0 1.125rem;
    border-radius: 0;
    text-align: left;
  }
  .dot {
    width: 0.5625rem;
    height: 0.5625rem;
    flex: none;
    z-index: 1;
    border-radius: 50%;
    border: 1.5px solid var(--muted-foreground);
    background: var(--popover);
    box-shadow: 0 0 0 2px var(--popover);
  }
  .included .dot {
    border-color: var(--track);
  }
  .start .dot,
  .end .dot {
    background: var(--status-active);
    border-color: var(--status-active);
  }
  time {
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
    color: var(--muted-foreground);
  }
  .description {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .counts {
    margin-left: auto;
    font: 500 0.6875rem var(--font-mono, monospace);
    white-space: nowrap;
  }
  .counts span:first-child {
    color: var(--status-connected);
  }
  .counts span:last-child {
    color: var(--status-error);
  }
  .handle,
  .handle:enabled:hover {
    height: 100%;
    padding: 0 0.75rem 0 0;
    touch-action: none;
    user-select: none;
    -webkit-touch-callout: none;
    cursor: grab;
    background: transparent;
  }
  .handle:active {
    cursor: grabbing;
  }
  .handle span {
    width: 4rem;
    height: 1.625rem;
    border-radius: 0.4375rem;
    color: var(--link);
    background: color-mix(in srgb, var(--status-active) 16%, var(--popover));
    justify-content: center;
    font-size: 0.75rem;
    gap: 0.25rem;
    font-weight: 590;
  }
  .handle:hover span,
  .handle[aria-pressed='true'] span,
  .apply {
    color: var(--primary-foreground);
    background: var(--primary);
  }
  .actions {
    position: absolute;
    right: 0.5rem;
    z-index: 2;
    max-width: calc(100% - 1rem);
    overflow-x: auto;
    border: 1px solid var(--border);
    background: var(--popover);
    border-radius: 0.6875rem;
    padding: 0.25rem;
    box-shadow: 0 4px 18px var(--shadow-color);
  }
  .actions button {
    height: 2.25rem;
  }
  .actions button + button {
    border-left: 1px solid var(--border);
    border-radius: 0;
  }
  footer {
    border-top: 1px solid var(--border);
    justify-content: space-between;
  }
  footer button {
    min-height: 2.625rem;
    padding-inline: 0.8125rem;
    font-weight: 570;
    font-variant-numeric: tabular-nums;
  }
  .apply:hover:enabled {
    background: color-mix(in srgb, var(--primary) 90%, var(--primary-foreground));
  }
  .total {
    flex-wrap: wrap;
    gap: 0.25rem 0.375rem;
    font-size: 0.75rem;
    min-width: 0;
  }
  .total .counts {
    margin-left: 0;
  }
  .total small {
    flex-basis: 100%;
    color: var(--status-reconnecting);
    font-size: 0.6875rem;
  }
  @media (max-width: 370px) {
    h2 {
      font-size: 0.875rem;
    }
    .reset,
    .actions button {
      padding-inline: 0.25rem;
    }
    .pick {
      padding-right: 0.375rem;
      gap: 0.4375rem;
      font-size: 0.75rem;
    }
    footer button {
      padding-inline: 0.5rem;
      font-size: 0.75rem;
    }
  }
</style>
