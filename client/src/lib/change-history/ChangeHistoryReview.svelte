<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { ChangeHistoryReview, ReviewSnapshot } from './review.svelte.js';
  import ChangedFiles from './ChangedFiles.svelte';
  import ChangeTimeline from './ChangeTimeline.svelte';
  import { ArrowLeft, ChevronDown, Clock3, GitCompareArrows, LockKeyhole, MessageSquareQuote, MessageSquareText } from '@lucide/svelte';
  import type { ReviewFeedback } from './feedback.js';

  let {
    review,
    conversationName = 'Conversation changes',
    scrollContainer,
    feedback,
    onShowTranscript = () => {},
  }: {
    review: ChangeHistoryReview;
    conversationName?: string;
    scrollContainer?: HTMLElement;
    feedback?: ReviewFeedback;
    onShowTranscript?: (pointId: number) => void;
  } = $props();
  let diffMode = $state<'split' | 'unified'>('unified');
  let filesHidden = $state(false);
  let fileQuery = $state('');
  let compact = $state(false);

  interface ViewSnapshot {
    review: ReviewSnapshot;
    scroll: ReadonlyArray<number>;
    focus: string | null;
    diffMode: 'split' | 'unified';
    fileQuery: string;
    filesHidden: boolean;
    outerScroll: number;
  }

  interface PendingPress {
    pointerId: number;
    x: number;
    y: number;
    timer: ReturnType<typeof setTimeout>;
  }

  let root: HTMLDivElement | undefined = $state();
  let reviewDetails: HTMLDetailsElement | undefined = $state();
  let timeline: { cancelLongPress(): void } | undefined = $state();
  let menuButton: HTMLButtonElement | undefined = $state();
  let menu = $state<{ pointId: number; x: number; y: number } | null>(null);
  let pendingRestore = $state<ViewSnapshot | null>(null);
  const interaction: { opener: HTMLElement | null; returnFocus: string | null; press: PendingPress | null; consumeTouch: boolean } = {
    opener: null,
    returnFocus: null,
    press: null,
    consumeTouch: false,
  };
  const scrollSelectors = ['.canvas', '.tree-pane', '.patch-pane', '.rail', '.patch-scroll'] as const;

  function focusKey(element: Element | null): string | null {
    return element?.closest<HTMLElement>('[data-review-focus]')?.dataset.reviewFocus ?? null;
  }

  export function capture(): ViewSnapshot {
    return {
      review: review.capture(),
      diffMode,
      fileQuery,
      filesHidden,
      outerScroll: scrollContainer?.scrollTop ?? 0,
      scroll: scrollSelectors.map((selector) => {
        const element = root?.querySelector<HTMLElement>(selector);
        return selector === '.rail' || selector === '.patch-scroll' ? (element?.scrollLeft ?? 0) : (element?.scrollTop ?? 0);
      }),
      focus: interaction.returnFocus ?? focusKey(document.activeElement),
    };
  }

  export function restore(snapshot: ViewSnapshot): void {
    if (snapshot.review.conversationId !== review.state.conversationId || snapshot.review.historyId !== review.state.historyId) return;
    pendingRestore = snapshot;
    diffMode = snapshot.diffMode ?? 'unified';
    filesHidden = snapshot.filesHidden ?? false;
    fileQuery = snapshot.fileQuery ?? '';
    review.restore(snapshot.review);
  }

  $effect(() => {
    const snapshot = pendingRestore;
    if (!snapshot || !review.state.history || review.state.loading || review.state.comparing || review.state.patchLoading) return;
    pendingRestore = null;
    void tick().then(() => {
      if (!root?.isConnected) return;
      if (scrollContainer) scrollContainer.scrollTop = snapshot.outerScroll ?? 0;
      scrollSelectors.forEach((selector, index) => {
        const element = root?.querySelector<HTMLElement>(selector);
        if (!element) return;
        if (selector === '.rail' || selector === '.patch-scroll') element.scrollLeft = snapshot.scroll[index] ?? 0;
        else element.scrollTop = snapshot.scroll[index] ?? 0;
      });
      const focus = [...root.querySelectorAll<HTMLElement>('[data-review-focus]')].find((element) => element.dataset.reviewFocus === snapshot.focus);
      focus?.focus({ preventScroll: true });
      interaction.returnFocus = null;
    });
  });

  function pointFor(target: EventTarget | null): number | null {
    if (!(target instanceof Element) || !root?.contains(target)) return null;
    if (target.closest('dialog, form, input, textarea, [contenteditable], .patch-pane button, .patch-pane a')) return null;
    const marker = target.closest<HTMLElement>('[data-point-id]');
    const pointId = marker ? Number(marker.dataset.pointId) : target.closest('[data-transcript-end]') ? review.state.to : null;
    if (pointId === null || !Number.isFinite(pointId)) return null;
    return hasAnchor(pointId) ? pointId : null;
  }

  function hasAnchor(pointId: number): boolean {
    return review.state.history?.points.find((point) => point.id === pointId)?.anchor.kind === 'available';
  }

  $effect(() => {
    const current = menu;
    if (current && !hasAnchor(current.pointId)) closeMenu(false);
  });

  function clearPress(): void {
    if (interaction.press) clearTimeout(interaction.press.timer);
    interaction.press = null;
  }

  function closeMenu(focus: boolean): void {
    menu = null;
    const opener = interaction.opener;
    interaction.opener = null;
    if (focus && opener?.isConnected) opener.focus({ preventScroll: true });
  }

  function openMenu(pointId: number, target: Element, x: number, y: number): void {
    clearPress();
    if (!hasAnchor(pointId)) return;
    interaction.opener = target.closest<HTMLElement>('[data-review-focus], button, summary, [tabindex]');
    menu = { pointId, x: Math.max(8, Math.min(x, window.innerWidth - 220)), y: Math.max(8, Math.min(y, window.innerHeight - 70)) };
    void tick().then(() => menuButton?.focus({ preventScroll: true }));
  }

  function chooseTranscript(): void {
    if (!menu) return;
    const pointId = menu.pointId;
    interaction.returnFocus = focusKey(interaction.opener);
    closeMenu(false);
    if (hasAnchor(pointId)) onShowTranscript(pointId);
  }

  function contextMenu(event: MouseEvent): void {
    const pointId = pointFor(event.target);
    if ('pointerType' in event && event.pointerType === 'touch') {
      if (pointId !== null || interaction.press || menu) event.preventDefault();
      return;
    }
    if (pointId === null || !(event.target instanceof Element)) return;
    event.preventDefault();
    openMenu(pointId, event.target, event.clientX, event.clientY);
  }

  function startPress(event: PointerEvent): void {
    const target = event.target;
    if (reviewDetails?.open && target instanceof Node && !reviewDetails.contains(target)) reviewDetails.open = false;
    if (menu && (!(target instanceof Element) || !target.closest('[data-transcript-menu]'))) closeMenu(false);
    clearPress();
    if (event.pointerType !== 'touch' || !event.isPrimary || !(target instanceof Element)) return;
    const pointId = pointFor(target);
    if (pointId === null) return;
    const { pointerId, clientX: x, clientY: y } = event;
    const timer = setTimeout(() => {
      interaction.consumeTouch = true;
      timeline?.cancelLongPress();
      openMenu(pointId, target, x, y);
    }, 550);
    interaction.press = { pointerId, x, y, timer };
  }

  function movePress(event: PointerEvent): void {
    const press = interaction.press;
    if (press?.pointerId === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8) clearPress();
  }

  function keydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && reviewDetails?.open) {
      reviewDetails.open = false;
      reviewDetails.querySelector('summary')?.focus();
    }
    if (event.key === 'Escape' && menu) {
      event.preventDefault();
      closeMenu(true);
      return;
    }
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    const pointId = pointFor(event.target);
    if (pointId === null || !(event.target instanceof Element)) return;
    event.preventDefault();
    const box = event.target.getBoundingClientRect();
    openMenu(pointId, event.target, box.left, box.bottom);
  }

  function focusChanged(event: FocusEvent): void {
    if (menu && event.target instanceof Element && !event.target.closest('[data-transcript-menu]')) closeMenu(false);
  }

  function finishTouch(event: TouchEvent): void {
    if (interaction.consumeTouch && event.cancelable) event.preventDefault();
    interaction.consumeTouch = false;
  }

  onMount(() => {
    const media = window.matchMedia?.('(max-width: 740px)');
    const updateLayout = () => {
      compact = media?.matches ?? false;
    };
    updateLayout();
    media?.addEventListener('change', updateLayout);
    document.addEventListener('pointerdown', startPress, true);
    document.addEventListener('pointermove', movePress, true);
    document.addEventListener('pointerup', clearPress, true);
    document.addEventListener('pointercancel', clearPress, true);
    document.addEventListener('scroll', clearPress, true);
    document.addEventListener('keydown', keydown);
    document.addEventListener('focusin', focusChanged);
    document.addEventListener('contextmenu', contextMenu);
    document.addEventListener('touchend', finishTouch, { capture: true, passive: false });
    document.addEventListener('touchcancel', finishTouch, true);
    return () => {
      media?.removeEventListener('change', updateLayout);
      clearPress();
      document.removeEventListener('pointerdown', startPress, true);
      document.removeEventListener('pointermove', movePress, true);
      document.removeEventListener('pointerup', clearPress, true);
      document.removeEventListener('pointercancel', clearPress, true);
      document.removeEventListener('scroll', clearPress, true);
      document.removeEventListener('keydown', keydown);
      document.removeEventListener('focusin', focusChanged);
      document.removeEventListener('contextmenu', contextMenu);
      document.removeEventListener('touchend', finishTouch, true);
      document.removeEventListener('touchcancel', finishTouch, true);
    };
  });

  $effect(() => {
    const comparison = review.state.comparison;
    if (review.state.selectedFile || !comparison) return;
    for (const repo of comparison.repositories) {
      const file = repo.kind === 'available' ? repo.files[0] : undefined;
      if (file) {
        void review.selectFile(repo.checkoutId, file.key);
        break;
      }
    }
  });

  function time(value: string | undefined): string {
    if (!value) return 'Unavailable';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  }

  function setRepository(id: string, checked: boolean): void {
    const ids = checked ? [...review.state.repoIds.filter((item) => item !== id), id] : review.state.repoIds.filter((item) => item !== id);
    void review.setRepositories(ids);
  }

  const pendingCount = $derived(feedback?.count ?? 0);
  const scope = $derived(review.state.history?.scope ?? []);
  const endpoint = $derived(review.state.history?.points.find((point) => point.id === review.state.to));
  const latest = $derived(review.state.projection?.latest);
  const historical = $derived(latest && endpoint && latest.id !== endpoint.id);
  const abandoned = $derived(endpoint?.anchor.kind === 'available' && endpoint.anchor.branch === 'abandoned');

  function endAtLatest(): void {
    const from = review.state.from;
    if (!latest || from === null) return;
    if (from === latest.id) void review.showSummary();
    else void review.compareRange(from, latest.id);
  }

  function snapshotLabel(id: number | null): string {
    if (id === review.state.projection?.baseline?.id) return 'First capture';
    const point = review.state.history?.points.find((item) => item.id === id);
    return point ? `Snapshot ${point.id}` : 'Unavailable snapshot';
  }

  const before = $derived(review.state.history?.points.find((point) => point.id === review.state.from));
  const beforeLabel = $derived(`${snapshotLabel(review.state.from)} · ${time(before?.timestamp)}`);
  const afterLabel = $derived(`${snapshotLabel(review.state.to)} · ${time(endpoint?.timestamp)}`);
</script>

<div class="review-page" bind:this={root}>
  <header class="page-heading">
    <button type="button" class="back" aria-label="Back" onclick={() => window.history.back()}><ArrowLeft size={17} aria-hidden="true" /></button>
    <details class="review-details" bind:this={reviewDetails}>
      <summary aria-label="Review details" title={scope.length > 1 ? 'Review details and repositories' : 'Review details'} data-review-focus="review-details">
        <GitCompareArrows size={19} class="text-status-active shrink-0" aria-hidden="true" />
        <h1 title={conversationName}>{conversationName}</h1>
        {#if !compact && conversationName !== 'Conversation changes'}<span class="section-name">/</span><span class="section-name">Conversation changes</span>{/if}
        {#if scope.length > 1 && (!compact || review.state.repoIds.length < scope.length)}
          <span class="repo-count" title="Repositories">{review.state.repoIds.length}/{scope.length} {compact ? 'repos' : 'repositories'}</span>
        {/if}
        <ChevronDown size={14} class="shrink-0" aria-hidden="true" />
      </summary>
      <div class="review-details-content">
        <h2>{conversationName}</h2>
        {#if review.state.history}
          <p>{review.state.projection?.stops.length ?? 0} recorded changes</p>
          <p>From {beforeLabel}<br />To {afterLabel}</p>
          {#if scope.length > 1}
            <fieldset>
              <legend>Repositories ({review.state.repoIds.length}/{scope.length})</legend>
              {#each scope as repo (repo.id)}
                <label>
                  <input type="checkbox" checked={review.state.repoIds.includes(repo.id)} onchange={(event) => setRepository(repo.id, event.currentTarget.checked)} />
                  {repo.label === '.' ? 'Root checkout' : repo.label}
                </label>
              {/each}
            </fieldset>
          {/if}
        {/if}
        <button
          type="button"
          disabled={review.state.mode === 'summary'}
          onclick={() => {
            if (reviewDetails) {
              reviewDetails.open = false;
              reviewDetails.querySelector('summary')?.focus();
            }
            void review.showSummary();
          }}
        >
          Conversation summary
        </button>
      </div>
    </details>
    {#if !feedback && !historical && !abandoned}
      <span title="Read only" class="flex shrink-0 items-center gap-1.5"><LockKeyhole size={14} aria-hidden="true" /><span class:sr-only={compact}>Read only</span></span>
    {/if}
    <button
      type="button"
      aria-label="Transcript"
      title="Transcript"
      data-review-focus="transcript"
      disabled={endpoint?.anchor.kind !== 'available'}
      onclick={() => {
        if (endpoint?.anchor.kind === 'available') onShowTranscript(endpoint.id);
      }}
    >
      <MessageSquareText size={17} aria-hidden="true" />{#if !compact}Transcript{/if}
    </button>
    {#if feedback}
      <button
        type="button"
        class="feedback"
        data-review-focus="reply"
        aria-label={`Open reply · ${pendingCount} pending ${pendingCount === 1 ? 'quote' : 'quotes'}`}
        title="Open conversation reply"
        onclick={() => feedback?.openReply()}
      >
        <MessageSquareQuote size={17} aria-hidden="true" />{#if !compact}Feedback{/if}
        <span class="badge">{pendingCount}</span>
      </button>
    {/if}
  </header>

  {#if review.state.error && !review.state.history}
    <p role="alert" class="notice">{review.state.error}</p>
  {:else if !review.state.history || review.state.loading}
    <p class="notice">Loading conversation changes…</p>
  {:else}
    {#if historical || abandoned}
      <div class="banner" role="status">
        <Clock3 size={15} class="shrink-0" aria-hidden="true" />
        <span>{abandoned ? 'Abandoned branch' : 'Historical diff'} · Read only</span>
        {#if historical}<button type="button" onclick={endAtLatest}>End at latest</button>{/if}
      </div>
    {/if}
    {#if feedback?.replacing}
      <div class="banner" role="status">
        <MessageSquareQuote size={15} class="shrink-0" aria-hidden="true" />
        <span title={feedback.replacing.title}>Select new lines for {feedback.replacing.title}</span>
        <button type="button" onclick={() => feedback?.replacing?.cancel()}>Cancel</button>
      </div>
    {/if}
    {#if endpoint?.anchor.kind === 'unavailable'}<p class="notice">Transcript anchor unavailable</p>{/if}
    {#if review.state.error}<p role="alert" class="notice">{review.state.error}</p>{/if}
    <section class="canvas" aria-label="Conversation changes">
      {#if review.state.comparison}
        <ChangedFiles {review} {compact} {feedback} bind:mode={diffMode} bind:filesHidden {beforeLabel} {afterLabel} bind:query={fileQuery} />
      {:else if review.state.comparing}
        <p class="notice">Comparing working trees…</p>
      {/if}
    </section>
    <ChangeTimeline {review} {compact} {onShowTranscript} bind:this={timeline} />
  {/if}
  {#if menu}
    <div class="transcript-menu" data-transcript-menu role="menu" aria-label="Transcript navigation" style:left={`${menu.x}px`} style:top={`${menu.y}px`}>
      <button type="button" role="menuitem" bind:this={menuButton} onclick={chooseTranscript}>Show in transcript</button>
    </div>
  {/if}
</div>

<style>
  .transcript-menu {
    position: fixed;
    z-index: 50;
    min-width: 12rem;
    max-width: calc(100vw - 1rem);
    padding: 0.3rem;
    border: 1px solid var(--border);
    border-radius: 0.4rem;
    background: var(--popover);
    color: var(--popover-foreground);
    box-shadow: 0 0.5rem 1.5rem var(--shadow-color);
  }
  .transcript-menu button {
    width: 100%;
    padding: 0.45rem 0.6rem;
    text-align: left;
  }
  .transcript-menu button:hover,
  .transcript-menu button:focus-visible {
    background: var(--accent);
  }
  .review-page {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    border: 1px solid var(--border);
    border-radius: 0.75rem;
    background: var(--background);
  }
  .page-heading {
    position: relative;
    z-index: 10;
    display: flex;
    flex: none;
    align-items: center;
    gap: 0.5rem;
    padding: 0.55rem 1rem 0.55rem 0.5rem;
    border-bottom: 1px solid var(--border);
    font-size: 0.8125rem;
    color: var(--muted-foreground);
  }
  .page-heading button,
  .review-details > summary,
  .banner button {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    padding: 0 0.625rem;
    border-radius: 0.45rem;
    min-height: 2.25rem;
    white-space: nowrap;
    font-weight: 500;
    cursor: pointer;
  }
  .page-heading button {
    flex: none;
  }
  .page-heading .back {
    padding: 0 0.5rem;
  }
  .page-heading button:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .page-heading button:hover:not(:disabled),
  .review-details > summary:hover,
  .review-details[open] > summary,
  .banner button:hover {
    background: var(--accent);
    color: var(--accent-foreground);
  }
  .page-heading :is(button, summary):focus-visible,
  .banner button:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
  .feedback {
    color: var(--status-active);
    background: color-mix(in srgb, var(--status-active) 10%, transparent);
  }
  .badge {
    background: var(--status-active);
    color: var(--background);
    font-size: 0.6875rem;
    line-height: 1.125rem;
    min-width: 1.125rem;
    padding-inline: 0.25rem;
    border-radius: 0.3125rem;
    font-weight: 650;
    font-variant-numeric: tabular-nums;
  }
  .review-details {
    min-width: 0;
    margin-right: auto;
  }
  .review-details > summary {
    list-style: none;
    padding: 0 0.25rem;
  }
  .review-details > summary::-webkit-details-marker {
    display: none;
  }
  .review-details h1 {
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--foreground);
    font-size: 0.9375rem;
    font-weight: 650;
    letter-spacing: -0.025em;
  }
  .repo-count {
    font-size: 0.6875rem;
    padding: 0.125rem 0.375rem;
    background: var(--muted);
    border-radius: 0.375rem;
  }
  .section-name {
    font-weight: 400;
  }
  @media (max-width: 900px) {
    .section-name {
      display: none;
    }
  }
  .review-details-content {
    position: absolute;
    top: 100%;
    left: 0.375rem;
    width: min(21rem, calc(100% - 0.75rem));
    padding: 0.875rem;
    max-height: calc(100dvh - 5rem);
    overflow: hidden auto;
    overflow-wrap: anywhere;
    overscroll-behavior: contain;
    border: 1px solid var(--border);
    border-radius: 0.625rem;
    background: var(--popover);
    color: var(--popover-foreground);
    box-shadow: 0 0.5rem 1.5rem var(--shadow-color);
  }
  .review-details-content :is(h2, legend) {
    font-weight: 600;
  }
  .review-details-content p {
    margin-top: 0.375rem;
    font-size: 0.75rem;
    color: var(--muted-foreground);
  }
  fieldset {
    min-width: 0;
    margin-top: 0.875rem;
  }
  fieldset label {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    min-height: 2.25rem;
    cursor: pointer;
  }
  .review-details-content button {
    margin-top: 0.625rem;
    width: 100%;
    border: 1px solid var(--border);
  }
  .canvas {
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
  .notice,
  .banner {
    padding: 0.5rem 1rem;
    font-size: 0.75rem;
    color: var(--muted-foreground);
    overflow-wrap: anywhere;
  }
  .notice {
    max-height: 20%;
    overflow: auto;
  }
  .banner {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    background: var(--muted);
    border-bottom: 1px solid var(--border);
    padding-block: 0.125rem;
    min-height: 2.25rem;
  }
  .banner span {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .banner button {
    margin-left: auto;
    min-height: 2rem;
    font-weight: 600;
    color: var(--status-active);
  }
  @media (max-width: 740px) {
    .review-page {
      border: 0;
      border-radius: 0;
    }
    .page-heading {
      padding: calc(0.25rem + env(safe-area-inset-top)) 0.5rem 0.25rem 0.25rem;
      gap: 0.125rem;
    }
    .page-heading button,
    .review-details > summary,
    fieldset label {
      min-height: 2.75rem;
    }
    .page-heading > button {
      min-width: 2.5rem;
      padding: 0 0.5rem;
    }
    .review-details h1 {
      font-size: 0.875rem;
    }
    .banner {
      padding-inline: 0.625rem;
      gap: 0.375rem;
    }
    .banner button {
      min-height: 2.5rem;
    }
  }
</style>
