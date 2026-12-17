<script lang="ts">
  import { tick, type Snippet } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import GripVertical from '@lucide/svelte/icons/grip-vertical';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import type { Row } from './types.js';

  let { rows, onreorder, children }: { rows: Row[]; onreorder: (ids: string[]) => void; children: Snippet<[Row]> } = $props();
  const mobile = typeof globalThis.matchMedia === 'function' ? new MediaQuery('(pointer: coarse), (width < 768px)') : undefined;
  let list: HTMLOListElement;
  let announcement = $state('');

  async function move(from: number, to: number, focus: HTMLElement) {
    if (from === to || !rows[to]) return;
    const ids = rows.map((row) => row.id);
    ids.splice(from, 1);
    ids.splice(to, 0, rows[from].id);
    announcement = `${rows[from].label}, position ${to + 1} of ${rows.length}`;
    onreorder(ids);
    await tick();
    // Moving a keyed DOM node can drop keyboard focus.
    if (focus.matches(':disabled')) list?.children[to]?.querySelector<HTMLElement>('[role="slider"]')?.focus();
    else focus.focus();
  }

  function key(event: KeyboardEvent & { currentTarget: HTMLElement }, from: number) {
    if (event.key === 'Escape' && drag) {
      event.preventDefault();
      gesture = undefined;
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const to = { ArrowUp: from - 1, ArrowLeft: from - 1, ArrowDown: from + 1, ArrowRight: from + 1, Home: 0, End: rows.length - 1 }[event.key];
    if (typeof to !== 'number' || drag) return;
    event.preventDefault();
    move(from, to, event.currentTarget);
  }

  // Keep the captured grip in place until release. Preview the new order with
  // transforms so rows of different heights trade places without reflow.
  type Drag = { rows: Row[]; pointer: number; from: number; boxes: DOMRect[]; origin: number; y: number; scroller: HTMLElement | null };
  let gesture = $state.raw<Drag>();
  const drag = $derived(gesture?.rows === rows ? gesture : undefined);
  let offset = $state(0);

  function start(event: PointerEvent & { currentTarget: HTMLElement }, from: number) {
    if (drag || !event.isPrimary || event.button !== 0 || rows.length < 2) return;
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    const boxes = Array.from(list.children, (el) => el.getBoundingClientRect());
    let scroller = list.parentElement;
    while (scroller && !/^(auto|scroll)$/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    offset = 0;
    gesture = { rows, pointer: event.pointerId, from, boxes, y: event.clientY, origin: event.clientY - list.getBoundingClientRect().top, scroller };
  }

  function position({ boxes, from, y, origin }: Drag) {
    const dy = y - list.getBoundingClientRect().top - origin;
    offset = Math.max(boxes[0].top - boxes[from].top, Math.min(dy, boxes[boxes.length - 1].bottom - boxes[from].bottom));
  }

  $effect(() => {
    const active = drag;
    const scroller = active?.scroller;
    if (!active || !scroller) return;
    const scroll = () => {
      const { top, bottom } = scroller.getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      const dy = active.y < top + 44 && bounds.top < top ? -8 : active.y > bottom - 44 && bounds.bottom > bottom ? 8 : 0;
      if (dy) {
        scroller.scrollTop += dy;
        position(active);
      }
      frame = requestAnimationFrame(scroll);
    };
    let frame = requestAnimationFrame(scroll);
    return () => cancelAnimationFrame(frame);
  });

  const destination = $derived.by(() => {
    if (!drag) return -1;
    const { boxes, from } = drag;
    const edge = (offset > 0 ? boxes[from].bottom : boxes[from].top) + offset;
    return boxes.filter((box, i) => i !== from && box.top + box.height / 2 < edge).length;
  });

  function track(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointer) return;
    drag.y = event.clientY;
    position(drag);
  }

  function finish(event: PointerEvent & { currentTarget: HTMLElement }) {
    if (!drag || event.pointerId !== drag.pointer) return;
    if (event.type === 'pointerup') {
      track(event);
      move(drag.from, destination, event.currentTarget);
    }
    gesture = undefined;
  }
</script>

<ol class="ranking" class:compact={mobile?.current} bind:this={list} class:moving={drag !== undefined}>
  {#each rows as row, i (row.id)}
    {@const lifted = i === drag?.from}
    {@const shift = !drag ? 0 : i >= destination && i < drag.from ? 1 : i <= destination && i > drag.from ? -1 : 0}
    {@const rank = (lifted ? destination : i + shift) + 1}
    <li class:lifted style:transform={drag ? `translateY(${lifted ? offset : shift * drag.boxes[drag.from].height}px)` : undefined}>
      <span
        class="grip"
        role="slider"
        tabindex="0"
        aria-label="Reorder {row.label}"
        title="Drag or use arrow keys to reorder"
        aria-orientation="vertical"
        aria-valuemin="1"
        aria-valuemax={rows.length}
        aria-valuenow={rank}
        aria-valuetext="Position {rank} of {rows.length}"
        onkeydown={(event) => key(event, i)}
        onpointerdown={(event) => start(event, i)}
        onpointermove={track}
        onpointerup={finish}
        onpointercancel={finish}
        onlostpointercapture={finish}
      >
        <GripVertical size={18} aria-hidden="true" />{#if !mobile?.current || rows.length > 20}{rank}{/if}
      </span>
      {#if mobile?.current && rows.length <= 20}
        <select
          class="text-muted-foreground me-2 h-11 w-10 text-base tabular-nums"
          aria-label="Position of {row.label}"
          value={rank}
          onchange={(event) => move(i, Number(event.currentTarget.value) - 1, event.currentTarget)}
        >
          {#each rows as _, position (position)}<option value={position + 1}>{position + 1}</option>{/each}
        </select>
      {/if}
      {@render children(row)}
      {#if !mobile?.current}
        <button type="button" aria-label="Move {row.label} up" disabled={i === 0} onclick={(event) => move(i, i - 1, event.currentTarget)}><ChevronUp size={18} /></button>
        <button type="button" aria-label="Move {row.label} down" disabled={i === rows.length - 1} onclick={(event) => move(i, i + 1, event.currentTarget)}>
          <ChevronDown size={18} />
        </button>
      {/if}
    </li>
  {/each}
</ol>
<span class="sr-only" role="status">{announcement}</span>

<style>
  ol.moving {
    user-select: none;
    -webkit-user-select: none;
  }
  ol.ranking,
  ol.ranking li {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: flex;
    align-items: center;
    box-shadow: inset 0 -1px var(--border);
  }
  button,
  .grip {
    display: flex;
    align-items: center;
    justify-content: center;
    flex: none;
    min-width: 2.125rem;
    min-height: 2.5rem;
    cursor: pointer;
    color: var(--muted-foreground);
    border-radius: 0.375rem;
  }
  .grip {
    min-width: 2.75rem;
    min-height: 2.75rem;
    cursor: grab;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
    font-variant-numeric: tabular-nums;
    gap: 0.2rem;
    margin-inline-end: 0.375rem;
  }
  .compact .grip {
    margin-inline: -0.5rem 0;
  }
  button:disabled {
    opacity: 0.35;
    cursor: default;
  }
  button:enabled:hover,
  .grip:hover {
    background: var(--accent);
    color: var(--foreground);
  }
  li.lifted {
    position: relative;
    z-index: 1;
    background: var(--card);
    box-shadow:
      0 0 0 1px var(--link),
      0 4px 10px var(--shadow-color);
    border-radius: 0.5rem;
  }
  .lifted .grip {
    cursor: grabbing;
    color: var(--link);
  }
  @media (prefers-reduced-motion: no-preference) {
    .moving li:not(.lifted) {
      transition: transform 120ms ease;
    }
  }
</style>
