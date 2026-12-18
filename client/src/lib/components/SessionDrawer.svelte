<script lang="ts">
  import type { Snippet } from 'svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';

  let {
    title,
    viewportHeight,
    onBack,
    onReturnFocus,
    children,
  }: {
    title: string;
    viewportHeight: string;
    onBack: () => void;
    onReturnFocus?: () => void;
    children: Snippet;
  } = $props();

  let drawerSwipe: { pointerId: number; startX: number; startY: number; dragging: boolean } | null = null;
  let drawerOffset = $state(0);
  let drawerDragging = $state(false);
  let suppressDrawerClick = false;

  function resetDrawerSwipe(): void {
    drawerSwipe = null;
    drawerOffset = 0;
    drawerDragging = false;
  }

  function onDrawerPointerDown(event: PointerEvent): void {
    suppressDrawerClick = false;
    if (event.pointerType !== 'touch') return;
    if (drawerSwipe && drawerSwipe.pointerId !== event.pointerId) {
      resetDrawerSwipe();
      return;
    }
    if (!event.isPrimary) return;
    drawerSwipe = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, dragging: false };
  }

  function onDrawerPointerMove(event: PointerEvent): void {
    if (!drawerSwipe || event.pointerId !== drawerSwipe.pointerId) return;
    const dx = event.clientX - drawerSwipe.startX;
    const dy = event.clientY - drawerSwipe.startY;
    if (!drawerSwipe.dragging) {
      if (Math.hypot(dx, dy) < 8) return;
      if (Math.abs(dy) >= Math.abs(dx)) {
        resetDrawerSwipe();
        return;
      }
      drawerSwipe.dragging = true;
      drawerDragging = true;
    }
    drawerOffset = Math.max(0, dx);
  }

  function onDrawerPointerUp(event: PointerEvent): void {
    if (!drawerSwipe || event.pointerId !== drawerSwipe.pointerId) return;
    onDrawerPointerMove(event);
    if (!drawerSwipe) return;
    const close = drawerSwipe.dragging && event.clientX - drawerSwipe.startX >= 80;
    suppressDrawerClick = drawerSwipe.dragging;
    resetDrawerSwipe();
    if (close) onBack();
  }

  function onDrawerPointerCancel(event: PointerEvent): void {
    if (drawerSwipe?.pointerId === event.pointerId) resetDrawerSwipe();
  }

  function onDrawerClickCapture(event: MouseEvent): void {
    if (!suppressDrawerClick) return;
    suppressDrawerClick = false;
    if (event.detail === 0) return;
    event.preventDefault();
    event.stopPropagation();
  }
</script>

<Dialog.Content
  overlay={false}
  showCloseButton={false}
  style={`height: ${viewportHeight}`}
  class="inset-0 z-40 flex max-h-none max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden overscroll-contain rounded-none p-0 ring-0 sm:max-w-none"
  onCloseAutoFocus={(event) => {
    if (!onReturnFocus) return;
    event.preventDefault();
    onReturnFocus();
  }}
>
  <Dialog.Title class="sr-only">{title}</Dialog.Title>
  <Dialog.Description class="sr-only">Swipe right to go back.</Dialog.Description>
  <div
    role="presentation"
    class="bg-background text-foreground flex min-h-0 w-full flex-1 flex-col overflow-hidden text-sm"
    style:touch-action="pan-y pinch-zoom"
    style:transition={drawerDragging ? 'none' : 'transform 160ms ease-out'}
    style:transform={drawerOffset > 0 ? `translateX(${drawerOffset}px)` : undefined}
    onpointerdown={onDrawerPointerDown}
    onpointermove={onDrawerPointerMove}
    onpointerup={onDrawerPointerUp}
    onpointercancel={onDrawerPointerCancel}
    onclickcapture={onDrawerClickCapture}
  >
    {@render children()}
  </div>
</Dialog.Content>
