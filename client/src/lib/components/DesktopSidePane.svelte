<script lang="ts">
  import type { Snippet } from 'svelte';

  const DEFAULT_PANE_WIDTH = 344;
  const MIN_PANE_WIDTH = 288;
  const MAX_PANE_WIDTH = 640;
  const MIN_CHAT_WIDTH = 448;
  const KEYBOARD_STEP = 16;

  let { containerWidth, preferredWidth = $bindable(), children }: { containerWidth: number; preferredWidth?: number; children: Snippet } = $props();
  const paneId = $props.id();

  let maxWidth = $derived(Math.max(MIN_PANE_WIDTH, Math.min(MAX_PANE_WIDTH, Math.floor(containerWidth) - MIN_CHAT_WIDTH)));
  let width = $derived(clampWidth(preferredWidth ?? DEFAULT_PANE_WIDTH, maxWidth));
  let dragStart = $state.raw<{ pointerId: number; clientX: number; width: number } | null>(null);

  function clampWidth(requestedWidth: number, maximum: number): number {
    return Math.max(MIN_PANE_WIDTH, Math.min(maximum, Math.round(requestedWidth)));
  }

  function resizePane(requestedWidth: number): void {
    const nextWidth = clampWidth(requestedWidth, maxWidth);
    if (nextWidth !== width) preferredWidth = nextWidth;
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
    resizePane(dragStart.width + dragStart.clientX - event.clientX);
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
        requestedWidth = width + KEYBOARD_STEP;
        break;
      case 'ArrowRight':
        requestedWidth = width - KEYBOARD_STEP;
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

<div id={paneId} class="border-sidebar-border relative flex min-h-0 shrink-0 flex-col border-l" style:width={`${width}px`}>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (A resizable separator is a focusable widget.) -->
  <div
    class="group absolute top-1/2 -left-px z-30 flex h-14 w-8 -translate-x-1/2 -translate-y-1/2 cursor-col-resize touch-none items-center justify-center outline-none select-none"
    role="separator"
    tabindex="0"
    aria-label="Resize panels"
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
    <span
      aria-hidden="true"
      class="bg-sidebar border-muted-foreground/60 text-muted-foreground group-hover:text-sidebar-foreground group-focus-visible:outline-ring group-data-[resizing=true]:text-sidebar-foreground flex h-[38px] w-[13px] items-center justify-center gap-[3px] rounded-full border group-focus-visible:outline-2 group-focus-visible:outline-offset-2"
    >
      <span class="h-4 w-px rounded-full bg-current"></span>
      <span class="h-4 w-px rounded-full bg-current"></span>
    </span>
  </div>
  {@render children()}
</div>
