<script module lang="ts">
  // Coordinator so only one swipe card is open at a time, and so page scroll
  // can dismiss whichever card is open. Bookkeeping only — no reactivity needed.
  let openCloser: (() => void) | null = null;

  /** Close whichever swipeable card is currently open (no-op if none). */
  export function closeOpenSwipeCard(): void {
    openCloser?.();
  }

  function claimOpen(close: () => void): void {
    if (openCloser !== close) openCloser?.();
    openCloser = close;
  }

  function releaseOpen(close: () => void): void {
    if (openCloser === close) openCloser = null;
  }
</script>

<script lang="ts">
  import { type Snippet, onDestroy } from 'svelte';
  import { slide } from 'svelte/transition';
  import { ContextMenu } from 'bits-ui';
  import {
    SWIPE_DEFAULTS,
    swipeAxis,
    swipeMoved,
    swipeRelease,
    swipeTickLevel,
    swipeTranslate,
    swipeVelocity,
    type SwipeActionDef,
    type SwipeActionOutcome,
    type SwipeSample,
    type SwipeSide,
    type SwipeTickLevel,
  } from './swipe-action.js';

  interface Props {
    /** Revealed by dragging the card left (tray on the right edge). */
    actionLeft?: SwipeActionDef;
    /** Revealed by dragging the card right (tray on the left edge). */
    actionRight?: SwipeActionDef;
    /**
     * Wrap the card in a context menu offering both actions (long-press /
     * right-click). Set false when the row already has its own context menu —
     * two nested menus would both open on one long-press.
     */
    contextMenu?: boolean;
    children: Snippet;
  }

  // Below the desktop breakpoint, children must paint an opaque, full-width
  // surface to cover the swipe trays at rest.

  let { actionLeft, actionRight, contextMenu = true, children }: Props = $props();

  type Phase = 'idle' | 'dragging' | 'exiting' | 'done';

  let cellEl: HTMLDivElement | null = $state(null);
  let surfaceEl: HTMLDivElement | null = $state(null);

  let dx = $state(0);
  let phase = $state<Phase>('idle');
  let activeSide = $state<SwipeSide | null>(null);
  let armedSide = $state<SwipeSide | null>(null);
  let suppressClick = $state(false);
  // Pointerup can reset phase and dx before the browser dispatches click.
  // Keep a separate token for that gesture click. Capture whether the token
  // existed when the next gesture starts so a gesture with no click cannot
  // steal the next real tap.
  let pendingGestureClick = false;
  let gestureHadPendingClick = false;

  let mq: MediaQueryList | null = null;
  let start: SwipeSample | null = null;
  let baseDx = 0;
  // Per-gesture recognizer state (plain vars — the template never reads them):
  // the axis decision latches so a mid-drag vertical lean cannot freeze the
  // card, trailing samples feed a steady release velocity, and tickLevel +
  // hapticSpent track haptic progress so at most one subtle tick fires per
  // gesture, on its first threshold crossing.
  let axisLocked = false;
  let samples: SwipeSample[] = [];
  let tickLevel: SwipeTickLevel = 0;
  let hapticSpent = false;

  function pushSample(sample: SwipeSample) {
    samples.push(sample);
    if (samples.length > 16) samples = samples.slice(-16);
  }

  function isMobile(): boolean {
    return (mq ??= window.matchMedia('(max-width: 767px)')).matches;
  }

  const isOpen = $derived(phase === 'idle' && dx !== 0);

  function actionFor(side: SwipeSide): SwipeActionDef | undefined {
    return side === 'left' ? actionLeft : actionRight;
  }

  function rawDxAt(x: number): number {
    return baseDx + (x - (start?.x ?? x));
  }

  function onPointerDown(e: PointerEvent) {
    if (phase === 'exiting' || phase === 'done' || suppressClick) return;
    if (!isMobile() || e.button !== 0) return;
    gestureHadPendingClick = pendingGestureClick;
    start = { x: e.clientX, y: e.clientY, t: e.timeStamp };
    baseDx = dx;
    axisLocked = false;
    samples = [start];
    hapticSpent = false;
    // Seed the haptic level from where the drag starts, so wiggling an
    // already-open tray does not re-tick the reveal it is already showing.
    const baseMag = Math.abs(baseDx);
    tickLevel = baseMag >= SWIPE_DEFAULTS.fireThresholdPx ? 2 : baseMag >= SWIPE_DEFAULTS.revealWidthPx ? 1 : 0;
    phase = 'dragging';
  }

  function onPointerMove(e: PointerEvent) {
    if (phase !== 'dragging' || !start) return;
    const current: SwipeSample = { x: e.clientX, y: e.clientY, t: e.timeStamp };
    if (!axisLocked) {
      if (swipeAxis(start, current) !== 'horizontal') return; // undecided or vertical — let the browser scroll
      axisLocked = true; // latched: a later vertical lean must not freeze the card mid-glide
    }

    const raw = rawDxAt(current.x);
    const side: SwipeSide = raw < 0 ? 'left' : 'right';
    if (activeSide === null) {
      activeSide = side;
      try {
        surfaceEl?.setPointerCapture(e.pointerId);
      } catch {
        // Capture is best-effort; touch pointers are implicitly captured anyway.
      }
    }

    // No action on this edge (e.g. a closed conversation has no Close tray): the
    // card holds at rest instead of revealing an empty gap behind it.
    if (!actionFor(side)) {
      tickLevel = 0;
      armedSide = null;
      pushSample(current);
      dx = 0;
      return;
    }

    // One subtle tick per gesture, on the first threshold crossing: the
    // reveal crossing from rest, or the armed crossing when continuing an
    // already-open tray out toward fire. Later crossings (including armed)
    // only advance state and highlight — never a second buzz.
    const { level, tick } = swipeTickLevel(tickLevel, Math.abs(raw));
    tickLevel = level;
    armedSide = level >= 2 && !actionFor(side)?.requireTap ? side : null;
    if (tick && !hapticSpent && navigator.vibrate) {
      hapticSpent = true;
      navigator.vibrate(8);
    }

    pushSample(current);
    dx = swipeTranslate(raw);
  }

  function onPointerUp(e: PointerEvent) {
    if (phase !== 'dragging' || !start) return;
    const end: SwipeSample = { x: e.clientX, y: e.clientY, t: e.timeStamp };
    const raw = rawDxAt(end.x);
    pushSample(end);
    const velocity = swipeVelocity(samples);
    const moved = swipeMoved(start, end);
    const hadPendingClick = gestureHadPendingClick;
    gestureHadPendingClick = false;
    start = null;
    samples = [];
    phase = 'idle';

    if (!moved) {
      if (dx !== 0) {
        closeTray(); // tap on an open card closes it instead of navigating
        pendingGestureClick = true;
      } else if (hadPendingClick) {
        // The previous gesture did not produce a click. Do not consume this
        // tap's click, which is the next real activation.
        pendingGestureClick = false;
      }
      return;
    }

    const release = swipeRelease(raw, Math.abs(velocity));
    const action = release.kind === 'snap-shut' ? undefined : actionFor(release.side);
    if (release.kind === 'fire' && action && !action.requireTap) {
      // A fast action can settle before the browser emits this gesture's
      // click. Keep the click tied to this gesture, not to suppressClick.
      pendingGestureClick = true;
      void fire(release.side);
    } else if (release.kind !== 'snap-shut' && action) {
      pendingGestureClick = true;
      snapTo(release.side === 'left' ? -SWIPE_DEFAULTS.revealWidthPx : SWIPE_DEFAULTS.revealWidthPx);
    } else {
      // snapTo(0) clears the evidence that this gesture moved. Preserve it
      // until the following click, if the browser dispatches one.
      pendingGestureClick = true;
      snapTo(0);
    }
  }

  function onPointerCancel() {
    if (phase !== 'dragging') return;
    const hadPendingClick = gestureHadPendingClick;
    gestureHadPendingClick = false;
    start = null;
    samples = [];
    phase = 'idle';
    if (hadPendingClick) pendingGestureClick = false;
    if (Math.abs(dx) >= SWIPE_DEFAULTS.openThresholdPx) snapTo(dx < 0 ? -SWIPE_DEFAULTS.revealWidthPx : SWIPE_DEFAULTS.revealWidthPx);
    else snapTo(0);
  }

  /** Animate the surface to a resting offset and update the open-card claim. */
  function snapTo(target: number) {
    dx = target;
    activeSide = armedSide = null;
    if (target !== 0) claimOpen(closeTray);
    else releaseOpen(closeTray);
  }

  function closeTray() {
    if (phase === 'exiting' || phase === 'done') return;
    phase = 'idle';
    snapTo(0);
  }

  // A tray's action can vanish while its side is open (e.g. the conversation is
  // closed elsewhere and the Close tray disappears) — close the tray rather
  // than leave the card parked over an empty gap.
  $effect(() => {
    if (phase === 'idle' && dx !== 0 && !actionFor(dx < 0 ? 'left' : 'right')) closeTray();
  });

  /** Run the action, then fly out + collapse ('collapse') or spring back to rest ('stay'). */
  async function fire(side: SwipeSide) {
    const action = actionFor(side);
    if (!action || phase === 'exiting' || phase === 'done') return;
    releaseOpen(closeTray);
    phase = 'exiting';
    suppressClick = true;

    // Hold at the release position while the action runs: a 'stay' outcome
    // springs back from there (a fly-out first would read as a failed swipe),
    // and a fast local round trip makes the 'collapse' fly-out below feel
    // immediate.
    const outcome = await action.onAction().catch((): SwipeActionOutcome => 'stay');

    if (outcome === 'stay') {
      phase = 'idle';
      snapTo(0); // resets armedSide/activeSide and releases the open-card claim
      suppressClick = false;
      return;
    }

    const width = cellEl?.offsetWidth ?? 320;
    dx = (side === 'left' ? -1 : 1) * (width + 24);

    const cell = cellEl;
    if (cell && typeof cell.animate === 'function') {
      cell.style.overflow = 'hidden';
      const collapse = cell.animate([{ height: `${cell.offsetHeight}px` }, { height: '0px' }], {
        duration: 180,
        easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
        fill: 'forwards',
      });
      await collapse.finished.catch(() => {});
    }
    phase = 'done';
    suppressClick = false;
  }

  // Click interception: drags must not navigate, an open card's body tap must
  // only close the tray, and an exiting card must not react at all.
  function onClickCapture(e: MouseEvent) {
    if (pendingGestureClick) {
      pendingGestureClick = false;
      e.stopPropagation();
      e.preventDefault();
      return;
    }
    if (phase !== 'idle' || suppressClick) {
      e.stopPropagation();
      e.preventDefault();
      suppressClick = false;
      return;
    }
    if (dx !== 0) {
      closeTray();
      e.stopPropagation();
      e.preventDefault();
    }
  }

  onDestroy(() => releaseOpen(closeTray));
</script>

{#snippet cell()}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <!-- overflow-hidden masks the surface as it slides past the row's own
       bounds (rows sit close to the viewport edge on mobile). -->
  <div bind:this={cellEl} class="swipe-cell relative overflow-hidden" class:resting={dx === 0} out:slide={{ duration: 150 }}>
    {#if actionLeft}
      <div
        class="swipe-tray bg-destructive absolute inset-y-0 right-0 flex w-[80px] items-stretch justify-center rounded-r-xl md:hidden"
        style={`background-color: color-mix(in oklab, var(--destructive) ${armedSide === 'left' ? '82%' : '100%'}, black)`}
        aria-hidden={!isOpen || dx >= 0}
      >
        <button class="flex w-full flex-col items-center justify-center gap-1 text-white" tabindex={isOpen && dx < 0 ? 0 : -1} onclick={() => void fire('left')}>
          {#if actionLeft.icon}
            {@const LeftIcon = actionLeft.icon}
            <LeftIcon class="size-5" />
          {/if}
          <span class="text-[11px] font-medium">{actionLeft.label}</span>
        </button>
      </div>
    {/if}
    {#if actionRight}
      <div
        class="swipe-tray bg-status-connected absolute inset-y-0 left-0 flex w-[80px] items-stretch justify-center rounded-l-xl md:hidden"
        style={`background-color: color-mix(in oklab, var(--status-connected) ${armedSide === 'right' ? '82%' : '100%'}, black)`}
        aria-hidden={!isOpen || dx <= 0}
      >
        <button
          class="flex w-full flex-col items-center justify-center gap-1 text-white {actionRight.requireTap
            ? 'm-1 rounded-lg border border-white/50 bg-black/25 shadow-sm active:scale-95'
            : ''}"
          disabled={actionRight.requireTap && !(isOpen && dx > 0)}
          tabindex={isOpen && dx > 0 ? 0 : -1}
          onclick={() => void fire('right')}
        >
          {#if actionRight.icon}
            {@const RightIcon = actionRight.icon}
            <RightIcon class="size-5" />
          {/if}
          <span class="text-[11px] font-medium">{actionRight.label}</span>
        </button>
      </div>
    {/if}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      bind:this={surfaceEl}
      class="swipe-surface relative touch-pan-y"
      class:select-none={phase === 'dragging'}
      style:transform={`translateX(${dx}px)`}
      onpointerdown={onPointerDown}
      onpointermove={onPointerMove}
      onpointerup={onPointerUp}
      onpointercancel={onPointerCancel}
      onclickcapture={onClickCapture}
    >
      {@render children()}
    </div>
  </div>
{/snippet}

{#if contextMenu && (actionLeft || actionRight)}
  <ContextMenu.Root>
    <ContextMenu.Trigger class="block">
      {@render cell()}
    </ContextMenu.Trigger>
    <ContextMenu.Portal>
      <ContextMenu.Content class="bg-popover text-popover-foreground ring-foreground/10 z-50 min-w-36 overflow-hidden rounded-lg p-1 shadow-md ring-1">
        {#if actionLeft}
          <ContextMenu.Item
            class="focus:bg-destructive/10 dark:focus:bg-destructive/20 text-destructive flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none max-md:min-h-11 max-md:px-3"
            onSelect={() => void fire('left')}
          >
            {#if actionLeft.icon}
              {@const LeftIcon = actionLeft.icon}
              <LeftIcon class="size-4" />
            {/if}
            {actionLeft.label}
          </ContextMenu.Item>
        {/if}
        {#if actionRight}
          <ContextMenu.Item
            class="focus:bg-accent focus:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none max-md:min-h-11 max-md:px-3"
            onSelect={() => void fire('right')}
          >
            {#if actionRight.icon}
              {@const RightIcon = actionRight.icon}
              <RightIcon class="size-4" />
            {/if}
            {actionRight.label}
          </ContextMenu.Item>
        {/if}
      </ContextMenu.Content>
    </ContextMenu.Portal>
  </ContextMenu.Root>
{:else}
  {@render cell()}
{/if}

<style>
  .swipe-cell {
    --swipe-settle-duration: 180ms;
  }

  .resting > .swipe-tray {
    visibility: hidden;
    transition: visibility 0s var(--swipe-settle-duration);
  }

  .swipe-surface:not(.select-none) {
    transition: transform var(--swipe-settle-duration) cubic-bezier(0.2, 0.8, 0.2, 1);
  }
</style>
