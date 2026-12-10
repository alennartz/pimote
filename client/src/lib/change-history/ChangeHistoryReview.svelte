<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { ChangeHistoryReview, ReviewSnapshot } from './review.svelte.js';
  import ChangedFiles from './ChangedFiles.svelte';
  import ChangeTimeline from './ChangeTimeline.svelte';
  import { Columns2, Rows2, ArrowLeft, GitCompareArrows, SlidersHorizontal } from '@lucide/svelte';

  let {
    review,
    sessionName = 'Session changes',
    scrollContainer,
    onShowTranscript = () => {},
  }: { review: ChangeHistoryReview; sessionName?: string; scrollContainer?: HTMLElement; onShowTranscript?: (pointId: number) => void } = $props();
  let diffMode = $state<'split' | 'unified'>('split');
  let fileQuery = $state('');
  let compact = $state(false);

  interface ViewSnapshot {
    review: ReviewSnapshot;
    scroll: ReadonlyArray<number>;
    focus: string | null;
    diffMode: 'split' | 'unified';
    fileQuery: string;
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
  let timeline: { cancelLongPress(pointerId: number): void } | undefined = $state();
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
      outerScroll: scrollContainer?.scrollTop ?? 0,
      scroll: scrollSelectors.map((selector) => {
        const element = root?.querySelector<HTMLElement>(selector);
        return selector === '.rail' || selector === '.patch-scroll' ? (element?.scrollLeft ?? 0) : (element?.scrollTop ?? 0);
      }),
      focus: interaction.returnFocus ?? focusKey(document.activeElement),
    };
  }

  export function restore(snapshot: ViewSnapshot): void {
    if (snapshot.review.sessionId !== review.state.sessionId || snapshot.review.historyId !== review.state.historyId) return;
    pendingRestore = snapshot;
    diffMode = snapshot.diffMode ?? 'split';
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
    const marker = target.closest<HTMLElement>('[data-point-id]');
    const pointId = marker ? Number(marker.dataset.pointId) : target.closest('[data-transcript-end], [data-transcript-options]') ? review.state.to : null;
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

  function clickOptions(event: MouseEvent): void {
    const button = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-transcript-options]') : null;
    if (!button) return;
    const pointId = pointFor(button);
    if (pointId === null) return;
    const box = button.getBoundingClientRect();
    openMenu(pointId, button, box.left, box.bottom);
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
    if (event.pointerType !== 'touch' || !event.isPrimary || !(target instanceof Element) || target.closest('[data-transcript-options]')) return;
    const pointId = pointFor(target);
    if (pointId === null) return;
    const { pointerId, clientX: x, clientY: y } = event;
    const timer = setTimeout(() => {
      interaction.consumeTouch = true;
      timeline?.cancelLongPress(pointerId);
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
    document.addEventListener('click', clickOptions);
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
      document.removeEventListener('click', clickOptions);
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

  const seekStop = $derived(
    review.state.mode === 'seek' ? review.state.projection?.stops.find((stop) => stop.point.id === review.state.to && stop.from === review.state.from) : undefined,
  );
  const total = $derived(
    review.state.comparison?.repositories.reduce(
      (sum, repo) => {
        if (repo.kind === 'unavailable') {
          return seekStop?.notComparableRepoIds.includes(repo.checkoutId) ? { ...sum, notComparable: true } : { ...sum, unavailable: true };
        }
        return {
          files: sum.files + repo.summary.files,
          added: sum.added + repo.summary.addedLines,
          removed: sum.removed + repo.summary.removedLines,
          unknown: sum.unknown || repo.summary.unknownLines || repo.summary.unknownContents,
          unknownContents: sum.unknownContents || repo.summary.unknownContents,
          unavailable: sum.unavailable,
          notComparable: sum.notComparable,
          available: sum.available + 1,
        };
      },
      { files: 0, added: 0, removed: 0, unknown: false, unknownContents: false, unavailable: false, notComparable: false, available: 0 },
    ),
  );

  function setRepository(id: string, checked: boolean): void {
    const ids = checked ? [...review.state.repoIds.filter((item) => item !== id), id] : review.state.repoIds.filter((item) => item !== id);
    void review.setRepositories(ids);
  }

  const endpoint = $derived(review.state.history?.points.find((point) => point.id === review.state.to));
  const currentStop = $derived(review.state.projection?.stops.findLastIndex((stop) => stop.point.id <= (review.state.to ?? -1)) ?? -1);
  const title = $derived(
    review.state.mode === 'summary'
      ? 'Session changes'
      : review.state.mode === 'range'
        ? 'Range comparison'
        : currentStop < 0
          ? 'Session timeline'
          : `Change ${currentStop + 1} of ${review.state.projection?.stops.length ?? 0}`,
  );

  function snapshotLabel(id: number | null): string {
    if (id === review.state.projection?.baseline?.id) return 'Session start';
    const point = review.state.history?.points.find((item) => item.id === id);
    return point ? `Snapshot ${point.id}` : 'Unavailable snapshot';
  }

  function shortSnapshot(id: number | null): string {
    return id === review.state.projection?.baseline?.id ? 'Start' : id === null ? 'Unavailable' : `S${id}`;
  }

  function rangeDescription(): string {
    const start = review.state.from ?? 0;
    const end = review.state.to ?? 0;
    const count = review.state.projection?.stops.filter((stop) => stop.point.id > Math.min(start, end) && stop.point.id <= Math.max(start, end)).length ?? 0;
    const milliseconds = Math.abs(new Date(endpoint?.timestamp ?? '').getTime() - new Date(before?.timestamp ?? '').getTime());
    const seconds = Math.round(milliseconds / 1000);
    const duration = !Number.isFinite(seconds)
      ? 'Time unavailable'
      : seconds < 60
        ? `${seconds}s`
        : seconds < 3600
          ? `${Math.floor(seconds / 60)}m`
          : seconds < 86400
            ? `${Math.floor(seconds / 3600)}h`
            : `${Math.floor(seconds / 86400)}d`;
    return `${count} ${count === 1 ? 'change' : 'changes'} · ${duration}`;
  }

  const before = $derived(review.state.history?.points.find((point) => point.id === review.state.from));
  const beforeLabel = $derived(`${snapshotLabel(review.state.from)} · ${time(before?.timestamp)}`);
  const afterLabel = $derived(`${snapshotLabel(review.state.to)} · ${time(endpoint?.timestamp)}`);
</script>

{#snippet comparisonContext()}
  <div class="comparison-context" role="group" aria-label={`Comparing ${beforeLabel} to ${afterLabel}`}>
    <span class="context-label">Comparing</span>
    <strong>{compact ? shortSnapshot(review.state.from) : snapshotLabel(review.state.from)}</strong><span aria-hidden="true">→</span><strong>
      {compact ? shortSnapshot(review.state.to) : snapshotLabel(review.state.to)}
    </strong>
    {#if compact}<span class="context-time">{rangeDescription()}</span>{:else}<span class="context-time">
        {review.state.mode === 'summary' ? 'Session start → latest snapshot · ' : ''}{time(before?.timestamp)} → {time(endpoint?.timestamp)}
      </span>{/if}
    {#if endpoint?.anchor.kind === 'available' && endpoint.anchor.branch === 'abandoned'}<span class="branch-note">Abandoned branch</span>{/if}
  </div>
{/snippet}

{#snippet comparisonStats()}
  <div class="comparison-bar">
    {#if compact}<span class="mobile-session-count">{review.state.projection?.stops.length ?? 0} recorded changes</span>{/if}
    <h2 class="comparison-name">Working-tree diff</h2>
    <span class="comparison-mode">{review.state.mode === 'summary' ? 'Session summary' : review.state.mode === 'range' ? 'Selected range' : 'Single change'}</span>
    {#if review.state.history && review.state.history.scope.length > 1}
      <details class="filter">
        <summary>Repositories ({review.state.repoIds.length}/{review.state.history.scope.length})</summary>
        <div class="filter-options">
          {#each review.state.history.scope as repo (repo.id)}
            <label>
              <input type="checkbox" checked={review.state.repoIds.includes(repo.id)} onchange={(event) => setRepository(repo.id, event.currentTarget.checked)} />
              {repo.label === '.' ? 'Root checkout' : repo.label}
            </label>
          {/each}
        </div>
      </details>
    {/if}
    {#if review.state.comparing}
      <span class="text-muted-foreground">Comparing…</span>
    {:else if total}
      {#if (total.unavailable || total.notComparable) && !total.available}
        <span class="text-muted-foreground">File count unavailable · Line counts unavailable</span>
      {:else}
        <span class="comparison-totals">
          <span class="text-muted-foreground">
            {total.files}
            {total.unknownContents || total.unavailable || total.notComparable ? 'known changed' : 'changed'}
            {total.files === 1 ? 'file' : 'files'}
          </span>
          <span class="text-status-connected">+{total.added}{total.unknown || total.unavailable || total.notComparable ? '?' : ''}</span><span class="text-destructive">
            −{total.removed}{total.unknown || total.unavailable || total.notComparable ? '?' : ''}
          </span>
        </span>
      {/if}
      {#if total.unknown}<span class="text-muted-foreground">Some line counts unknown</span>{/if}
      {#if total.unknownContents}<span class="text-muted-foreground">Some file contents unknown</span>{/if}
      {#if total.unavailable}<span class="text-muted-foreground">Some captures unavailable</span>{/if}
      {#if total.notComparable}<span class="text-muted-foreground">Some changes lack a comparable prior capture</span>{/if}
    {/if}
  </div>
{/snippet}

<div class="review-page" bind:this={root}>
  <header class="page-heading">
    <div class="review-identity">
      <button type="button" class="back" aria-label="Back" onclick={() => window.history.back()}><ArrowLeft class="size-4" aria-hidden="true" /></button>
      <GitCompareArrows class="identity-icon size-5" aria-hidden="true" />
      <div>
        <h1 title={sessionName}>{compact && sessionName === 'Session changes' ? 'Recorded session' : sessionName}</h1>
        {#if compact && review.state.history}<p class="mobile-range" aria-label={`Comparing ${beforeLabel} to ${afterLabel}`}>
            <span>{shortSnapshot(review.state.from)} → {shortSnapshot(review.state.to)}</span><span aria-hidden="true">·</span><span>{rangeDescription()}</span>
          </p>{/if}
        <nav class="breadcrumbs" aria-label="Breadcrumb">
          {#if review.state.mode === 'summary'}<span>Session changes</span>{:else}<button type="button" onclick={() => void review.showSummary()}>Session changes</button><span
              aria-hidden="true"
            >
              /
            </span><span>{title}</span>{/if}
        </nav>
      </div>
    </div>
    {#if compact}
      <details class="review-details" bind:this={reviewDetails}>
        <summary aria-label="Review details" title="Review details" data-review-focus="review-details"><SlidersHorizontal class="size-4" aria-hidden="true" /></summary>
        <div class="review-details-content">
          <h2>Session details</h2>
          <p class="review-details-name">{sessionName === 'Session changes' ? 'Recorded session' : sessionName}</p>
          {@render comparisonStats()}
          <p class="review-details-times">From {beforeLabel}<br />To {afterLabel}</p>
          {#if endpoint?.anchor.kind === 'available' && endpoint.anchor.branch === 'abandoned'}<p class="review-details-times">Abandoned conversation branch</p>{/if}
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
            Session summary
          </button>
        </div>
      </details>
    {/if}
    <div class="view-controls" role="group" aria-label="Diff layout">
      <button type="button" aria-pressed={diffMode === 'split'} onclick={() => (diffMode = 'split')}><Columns2 class="size-3.5" aria-hidden="true" /> Split view</button>
      <button type="button" aria-pressed={diffMode === 'unified'} onclick={() => (diffMode = 'unified')}><Rows2 class="size-3.5" aria-hidden="true" /> Unified</button>
    </div>
  </header>
  {#if review.state.error && !review.state.history}
    <p role="alert" class="notice">{review.state.error}</p>
  {:else if !review.state.history || review.state.loading}
    <p class="notice">Loading session changes…</p>
  {:else}
    <section class="review-sheet" aria-label="Session changes">
      {#if !compact}{@render comparisonStats()}{@render comparisonContext()}{:else if total && (total.unknown || total.unknownContents || total.unavailable || total.notComparable)}<p
          class="mobile-availability"
          role="status"
        >
          Partial comparison. Open review details for unknown contents or unavailable captures.
        </p>{/if}
      {#if endpoint?.anchor.kind === 'unavailable'}<p class="notice">Transcript anchor unavailable</p>{/if}
      {#if review.state.error}<p role="alert" class="notice">{review.state.error}</p>{/if}
      <div class="canvas">
        {#if review.state.comparison}
          <ChangedFiles
            {review}
            {compact}
            {onShowTranscript}
            mode={compact ? 'unified' : diffMode}
            {beforeLabel}
            {afterLabel}
            rangeLabel={`${shortSnapshot(review.state.from)} → ${shortSnapshot(review.state.to)}`}
            bind:query={fileQuery}
          />
        {:else}<p class="notice">Comparing working trees…</p>{/if}
      </div>
      {#if review.state.mode === 'summary'}
        <footer class="summary-footer">
          <div>
            <h2>Session timeline</h2>
            <p>
              {review.state.projection?.stops.length ?? 0} changes to browse{review.state.projection?.gaps.length || review.state.projection?.unknownDeltas.length
                ? ' · Some timeline changes are unknown'
                : ''}
            </p>
          </div>
          <button type="button" class="bg-primary text-primary-foreground rounded-md px-3 py-2 text-sm font-medium" onclick={() => void review.explore()}>
            Explore timeline →
          </button>
        </footer>
      {:else}
        <ChangeTimeline {review} {compact} bind:this={timeline} />
      {/if}
    </section>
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
    box-shadow: 0 0.5rem 1.5rem #0002;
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
    width: 100%;
    height: 100%;
    min-height: 0;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 0;
  }
  .breadcrumbs {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    color: var(--muted-foreground);
    font-size: 0.75rem;
  }
  .breadcrumbs button {
    text-decoration: underline;
    text-underline-offset: 0.15em;
  }
  .breadcrumbs button:hover {
    color: var(--foreground);
  }
  @media (max-height: 500px) {
    .review-page {
      min-height: 30rem;
    }
  }
  .page-heading {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem;
    padding: 0.75rem 1rem;
    border: 1px solid var(--border);
    border-bottom: 0;
    border-radius: 0.5rem 0.5rem 0 0;
    background: var(--muted);
  }
  .review-identity {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
  }
  .review-identity > div {
    min-width: 0;
  }
  .review-identity :global(.identity-icon) {
    color: var(--muted-foreground);
    flex: none;
  }
  .page-heading h1 {
    overflow-wrap: anywhere;
    font-size: 0.9375rem;
    line-height: 1.4;
    font-weight: 650;
  }
  .back {
    display: grid;
    place-items: center;
    min-width: 2rem;
    min-height: 2rem;
    border: 1px solid var(--border);
    border-radius: 0.3rem;
    background: var(--background);
  }
  .view-controls {
    display: flex;
    gap: 0.25rem;
    padding: 0.2rem;
    border: 1px solid var(--border);
    border-radius: 0.375rem;
    background: var(--background);
  }
  .view-controls button {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.35rem 0.6rem;
    border-radius: 0.25rem;
    font-size: 0.75rem;
  }
  .view-controls button[aria-pressed='true'] {
    background: var(--accent);
    color: var(--accent-foreground);
  }
  .comparison-totals {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .comparison-totals > span {
    white-space: nowrap;
  }
  .comparison-mode {
    color: var(--muted-foreground);
    margin-right: auto;
  }
  .comparison-context {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.4rem;
    padding: 0.6rem 0.875rem;
    background: var(--accent);
    border-bottom: 1px solid var(--border);
    font-size: 0.75rem;
  }
  .context-label {
    color: var(--muted-foreground);
    font-size: 0.625rem;
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }
  .context-time {
    margin-left: auto;
    color: var(--muted-foreground);
    font-size: 0.6875rem;
  }
  .branch-note {
    border: 1px solid var(--border);
    padding: 0.1rem 0.3rem;
    border-radius: 0.25rem;
  }
  .mobile-range {
    display: none;
  }
  .review-details {
    position: relative;
    flex: none;
  }
  .review-details > summary {
    display: grid;
    place-items: center;
    width: 2.75rem;
    height: 2.75rem;
    list-style: none;
    cursor: pointer;
    color: var(--muted-foreground);
    border-radius: 0.375rem;
  }
  .review-details > summary::-webkit-details-marker {
    display: none;
  }
  .review-details > summary:hover,
  .review-details[open] > summary {
    color: var(--foreground);
    background: var(--muted);
  }
  .review-details > summary:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
  .review-details-content {
    position: absolute;
    top: calc(100% + 0.375rem);
    right: 0;
    width: min(21rem, calc(100vw - 1rem));
    padding: 0.875rem;
    max-height: calc(100dvh - 4rem);
    overflow-y: auto;
    overscroll-behavior: contain;
    border: 1px solid var(--border);
    border-radius: 0.625rem;
    background: var(--popover);
    color: var(--popover-foreground);
    box-shadow: 0 0.5rem 1.5rem #0004;
  }
  .review-details-content > h2 {
    margin-bottom: 0.625rem;
    font-size: 0.8125rem;
    font-weight: 600;
  }
  .review-details-content > button {
    width: 100%;
    min-height: 2.75rem;
    margin-top: 0.75rem;
    padding: 0.375rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: 0.375rem;
    background: var(--background);
    text-align: left;
    font-size: 0.75rem;
  }
  .review-details-content > button:disabled {
    opacity: 0.45;
  }
  .review-details-name {
    margin-bottom: 0.625rem;
    font-size: 0.8125rem;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .review-details-times {
    margin-top: 0.5rem;
    color: var(--muted-foreground);
    font-size: 0.6875rem;
  }

  .summary-footer p {
    margin-top: 0.3rem;
    color: var(--muted-foreground);
    font-size: 0.8125rem;
  }
  .review-sheet {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 0 0 0.5rem 0.5rem;
    background: var(--background);
  }
  .comparison-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.75rem;
    padding: 0.5rem 0.875rem;
    border-bottom: 1px solid var(--border);
    font-size: 0.8125rem;
  }
  .comparison-bar h2 {
    font-weight: 600;
  }
  .filter {
    position: relative;
  }
  .filter summary {
    cursor: pointer;
  }
  .filter-options {
    position: absolute;
    right: 0;
    z-index: 3;
    display: grid;
    min-width: 12rem;
    gap: 0.5rem;
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    background: var(--popover);
    color: var(--popover-foreground);
    box-shadow: 0 0.5rem 1.5rem #0002;
  }
  .canvas {
    min-height: 0;
    flex: 1;
    overflow: auto;
  }
  .summary-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 1rem;
    border-top: 1px solid var(--border);
    background: var(--muted);
  }
  .summary-footer h2 {
    font-size: 0.875rem;
    font-weight: 600;
  }
  .notice {
    padding: 1rem;
    color: var(--muted-foreground);
  }
  @media (max-width: 740px) {
    .page-heading {
      position: relative;
      z-index: 10;
      padding: 0 0.375rem;
      padding-top: env(safe-area-inset-top);
      flex-wrap: nowrap;
      gap: 0.25rem;
      border: 0;
      border-bottom: 1px solid color-mix(in srgb, var(--border) 65%, transparent);
      border-radius: 0;
      background: var(--background);
    }
    .review-identity {
      min-width: 0;
      flex: 1;
      gap: 0.25rem;
    }
    .review-identity > div {
      flex: 1;
      overflow: hidden;
    }
    .page-heading h1 {
      font-size: 0.8125rem;
      line-height: 1.35;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mobile-range {
      display: flex;
      align-items: center;
      gap: 0.375rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--muted-foreground);
      font-size: 0.625rem;
      line-height: 1.4;
    }
    .mobile-range > span:last-child {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .breadcrumbs,
    .view-controls,
    .review-identity :global(.identity-icon) {
      display: none;
    }
    .back {
      min-width: 2.75rem;
      min-height: 2.75rem;
      background: transparent;
      border: 0;
    }
    .comparison-bar {
      padding: 0;
      gap: 0.5rem;
      border: 0;
      font-size: 0.75rem;
      background: transparent;
    }
    .mobile-session-count {
      flex-basis: 100%;
      color: var(--muted-foreground);
    }
    .comparison-name {
      display: none;
    }
    .review-details .filter {
      flex: 1 1 100%;
    }
    .review-details .filter-options {
      position: static;
      min-width: 0;
      padding: 0.5rem 0;
      border: 0;
      border-radius: 0;
      box-shadow: none;
    }
    .comparison-totals {
      gap: 0.375rem;
    }
    .comparison-mode {
      margin-right: auto;
    }
    .review-sheet {
      border: 0;
      border-radius: 0;
    }
    .canvas {
      overflow: hidden;
    }
    .summary-footer {
      padding: 0.5rem 0.75rem;
      gap: 0.5rem;
      background: var(--background);
    }
    .summary-footer p {
      font-size: 0.6875rem;
    }
    .summary-footer button {
      min-height: 2.75rem;
      font-size: 0.75rem;
    }
    .mobile-availability {
      flex: none;
      padding: 0.375rem 0.75rem;
      color: var(--muted-foreground);
      font-size: 0.6875rem;
      background: var(--muted);
    }
  }
</style>
