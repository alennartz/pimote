<script lang="ts">
  /**
   * Bounds a block of text and offers a "Show more" affordance. Owns the
   * collapse state machine and its heights; the caller supplies the content as
   * a snippet and decides what counts as too tall.
   *
   * A collapsed block keeps its height and hides overflow. An expanded block
   * grows to `expandedHeight` (viewport-relative by default), so clicking
   * always buys visible space instead of swapping one scrollbar for another.
   *
   * Callers tune appearance through inherited custom properties:
   *   --collapsible-fade         gradient color for the collapsed fade
   *   --collapsible-fade-height  height of that fade
   *   --collapsible-toggle-color toggle text color
   *   --collapsible-toggle-hover toggle hover color
   */
  import type { Snippet } from 'svelte';
  import { ScrollArea } from './ui/scroll-area/index.js';
  import { observeFullyOffscreen } from '#lib/auto-collapse.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';

  const TOOL_PREVIEW_HEIGHT = 160;

  let {
    body,
    tool = false,
    streaming = false,
    collapsedHeight,
    expandedHeight = 'min(70dvh, 40rem)',
    needsCollapse = false,
    detectOverflow = false,
    alwaysCapped = false,
    expanded = $bindable(false),
    bodyEl = $bindable(null),
    autoExpand = false,
    autoCollapseOffscreen = false,
    fade = false,
    horizontalScrollLabel,
    lineCount,
  }: {
    /** Content to bound. */
    body: Snippet;
    /** Apply desktop tool limits. The body must have a single natural-height root. */
    tool?: boolean;
    /** Live capped output follows its tail without a toggle. */
    streaming?: boolean;
    /** CSS height of the collapsed block. A plain px value is also the
     *  measurement threshold for `detectOverflow`. */
    collapsedHeight: string;
    /** CSS height of the expanded block. */
    expandedHeight?: string;
    /** The caller already knows the content is too tall. */
    needsCollapse?: boolean;
    /** Measure the body against `collapsedHeight` to find content that wraps
     *  past it without extra lines. Ignored for non-px heights. */
    detectOverflow?: boolean;
    /** Hold the collapsed height even with nothing to expand into, e.g. live
     *  output a caller never wants to grow unbounded. */
    alwaysCapped?: boolean;
    expanded?: boolean;
    /** The scroll container, for callers that pin or observe its scroll. */
    bodyEl?: HTMLDivElement | null;
    /** Keep expanded while true (e.g. while content streams in). */
    autoExpand?: boolean;
    /** Collapse the first time the block fully scrolls out of view. */
    autoCollapseOffscreen?: boolean;
    /** Fade the bottom edge of the collapsed block. */
    fade?: boolean;
    /** Accessible name for a viewport that preserves long lines. */
    horizontalScrollLabel?: string | undefined;
    /** Shown in the toggle label when given. */
    lineCount?: number;
  } = $props();

  let rootEl: HTMLElement | undefined = $state();
  let overflowing = $state(false);

  const desktopTool = $derived(tool && !isMobileViewport());
  const previewHeight = $derived(desktopTool ? `${TOOL_PREVIEW_HEIGHT}px` : collapsedHeight);
  const openHeight = $derived(desktopTool ? `min(${TOOL_PREVIEW_HEIGHT * 2}px, 70dvh)` : expandedHeight);
  const liveCapped = $derived(desktopTool && alwaysCapped && streaming);
  let collapses = $derived(!liveCapped && (needsCollapse || overflowing));

  let collapseState: 'open' | 'clamped' | 'capped' | 'expanded' = $derived.by(() => {
    if (liveCapped) return 'capped';
    if (collapses || desktopTool) return expanded ? 'expanded' : 'clamped';
    return alwaysCapped ? 'capped' : 'open';
  });

  $effect(() => {
    if (autoExpand) expanded = true;
  });

  $effect(() => {
    if (!autoCollapseOffscreen || !expanded || !rootEl) return;
    return observeFullyOffscreen(rootEl, () => (expanded = false));
  });

  let wasScrollable = false;
  $effect(() => {
    if (wasScrollable && desktopTool && collapseState === 'clamped' && bodyEl) bodyEl.scrollTop = 0;
    wasScrollable = collapseState === 'expanded' || collapseState === 'capped';
  });

  $effect(() => {
    const el = bodyEl;
    if (desktopTool) {
      overflowing = false;
      if (!el || needsCollapse || liveCapped) return;
      // The viewport stops resizing at the cap. Watch the natural content
      // (including padding) without forcing layout on each streaming update.
      const content = el.firstElementChild;
      if (content && typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(([entry]) => {
          overflowing = entry.borderBoxSize[0].blockSize > TOOL_PREVIEW_HEIGHT;
        });
        observer.observe(content, { box: 'border-box' });
        return () => observer.disconnect();
      }
      overflowing = el.scrollHeight > TOOL_PREVIEW_HEIGHT;
      return;
    }

    const limit = detectOverflow && el ? Number.parseFloat(collapsedHeight) : Number.NaN;
    if (!el || !Number.isFinite(limit)) {
      overflowing = false;
      return;
    }

    const update = () => (overflowing = el.scrollHeight > limit);
    update();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  });
</script>

<div class="collapsible" bind:this={rootEl} style:--collapsible-collapsed={previewHeight} style:--collapsible-expanded={openHeight}>
  {#if horizontalScrollLabel}
    <ScrollArea
      class="collapsible-scroll-area"
      orientation={collapseState === 'expanded' || collapseState === 'capped' ? 'both' : 'horizontal'}
      bind:viewportRef={bodyEl}
      viewportProps={{ class: 'collapsible-body', 'data-state': collapseState, role: 'region', 'aria-label': horizontalScrollLabel }}
    >
      {@render body()}
    </ScrollArea>
  {:else}
    <div class="collapsible-body" data-state={collapseState} bind:this={bodyEl}>
      {@render body()}
      {#if fade && collapses && collapseState === 'clamped'}
        <div class="collapsible-fade" aria-hidden="true"></div>
      {/if}
    </div>
  {/if}
  {#if collapses}
    <button type="button" class="collapsible-toggle" aria-expanded={collapseState === 'expanded'} onclick={() => (expanded = !expanded)}>
      {#if collapseState === 'expanded'}
        Show less
      {:else if lineCount === undefined}
        Show more…
      {:else}
        Show more… ({lineCount} lines)
      {/if}
    </button>
  {/if}
</div>

<style>
  .collapsible {
    min-width: 0;
  }

  .collapsible-body {
    position: relative;
    min-width: 0;
  }

  .collapsible-body[data-state='clamped'],
  .collapsible-body[data-state='capped'],
  .collapsible :global(.collapsible-scroll-area > [data-state='clamped']),
  .collapsible :global(.collapsible-scroll-area > [data-state='capped']) {
    max-height: var(--collapsible-collapsed);
  }

  .collapsible-body[data-state='expanded'],
  .collapsible :global(.collapsible-scroll-area > [data-state='expanded']) {
    max-height: var(--collapsible-expanded);
  }

  .collapsible-body[data-state='clamped'] {
    overflow: hidden;
  }

  .collapsible-body[data-state='capped'],
  .collapsible-body[data-state='expanded'] {
    overflow: hidden auto;
  }

  .collapsible-fade {
    position: absolute;
    right: 0;
    bottom: 0;
    left: 0;
    height: var(--collapsible-fade-height, 32px);
    pointer-events: none;
    background: linear-gradient(to bottom, transparent, var(--collapsible-fade));
  }

  .collapsible-toggle {
    display: inline-block;
    margin-top: 4px;
    padding: 0;
    background: none;
    border: none;
    color: var(--collapsible-toggle-color, var(--muted-foreground));
    font-size: 0.75rem;
    cursor: pointer;
    text-decoration: underline;
    text-underline-offset: 2px;
    opacity: 0.8;
  }

  .collapsible-toggle:hover {
    opacity: 1;
    color: var(--collapsible-toggle-hover, var(--foreground));
  }
</style>
