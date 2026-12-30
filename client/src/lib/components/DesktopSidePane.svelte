<script lang="ts">
  import type { Snippet } from 'svelte';

  import { MIN_PANE_WIDTH } from '#lib/desktop-panes.svelte.js';
  const KEYBOARD_STEP = 16;

  let {
    side,
    width,
    maxWidth,
    onresize,
    children,
    expanded = false,
    collapsed = false,
  }: { collapsed?: boolean; expanded?: boolean; side: 'left' | 'right'; width: number; maxWidth: number; onresize: (width: number) => void; children: Snippet } = $props();
  const paneId = $props.id();

  const direction = $derived(side === 'left' ? 1 : -1);
  let dragStart = $state.raw<{ pointerId: number; clientX: number; width: number } | null>(null);

  function clampWidth(requestedWidth: number, maximum: number): number {
    return Math.max(MIN_PANE_WIDTH, Math.min(maximum, Math.round(requestedWidth)));
  }

  function resizePane(requestedWidth: number): void {
    const nextWidth = clampWidth(requestedWidth, maxWidth);
    if (nextWidth !== width) onresize(nextWidth);
  }

  function onPointerDown(event: PointerEvent & { currentTarget: HTMLDivElement }): void {
    if (event.button !== 0 || !event.isPrimary || dragStart) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStart = { pointerId: event.pointerId, clientX: event.clientX, width };
  }

  function resizeFromPointer(event: PointerEvent): void {
    if (dragStart?.pointerId !== event.pointerId) return;
    resizePane(dragStart.width + direction * (event.clientX - dragStart.clientX));
  }

  function endDrag(event: PointerEvent): void {
    if (dragStart?.pointerId === event.pointerId) dragStart = null;
  }

  function onPointerUp(event: PointerEvent): void {
    resizeFromPointer(event);
    endDrag(event);
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    let requestedWidth: number;
    switch (event.key) {
      case 'ArrowLeft':
        requestedWidth = width - direction * KEYBOARD_STEP;
        break;
      case 'ArrowRight':
        requestedWidth = width + direction * KEYBOARD_STEP;
        break;
      case 'Home':
        requestedWidth = MIN_PANE_WIDTH;
        break;
      case 'End':
        requestedWidth = maxWidth;
        break;
      default:
        return;
    }
    event.preventDefault();
    resizePane(requestedWidth);
  }
</script>

<div
  id={paneId}
  class={['bg-sidebar border-sidebar-border relative flex min-h-0 min-w-0 shrink-0 flex-col', !expanded && (side === 'left' ? 'border-r' : 'border-l')]}
  style:width={expanded ? undefined : `${width}px`}
  class:flex-1={expanded}
>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (A resizable separator is a focusable widget.) -->
  <div
    class="group absolute inset-y-0 z-40 flex w-2 cursor-col-resize touch-none justify-center outline-none select-none {side === 'left'
      ? '-right-px translate-x-1/2'
      : '-left-px -translate-x-1/2'}"
    hidden={expanded || collapsed}
    role="separator"
    tabindex="0"
    aria-label={side === 'left' ? 'Resize navigation' : 'Resize subagent pane'}
    aria-controls={paneId}
    aria-orientation="vertical"
    aria-valuemin={MIN_PANE_WIDTH}
    aria-valuemax={maxWidth}
    aria-valuenow={width}
    aria-valuetext={`${width} pixels`}
    data-resizing={dragStart !== null}
    onpointerdown={onPointerDown}
    onpointermove={resizeFromPointer}
    onpointerup={onPointerUp}
    onpointercancel={endDrag}
    onlostpointercapture={endDrag}
    onkeydown={onKeyDown}
  >
    <span aria-hidden="true" class="group-hover:bg-ring/60 group-focus-visible:bg-ring group-data-[resizing=true]:bg-ring w-0.5 transition-colors"></span>
  </div>
  {@render children()}
</div>
