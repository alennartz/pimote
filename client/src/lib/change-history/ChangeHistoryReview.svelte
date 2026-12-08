<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { ChangeHistoryReview, ReviewSnapshot } from './review.svelte.js';
  import ChangedFiles from './ChangedFiles.svelte';
  import ChangeTimeline from './ChangeTimeline.svelte';
  import PatchContent from './PatchContent.svelte';

  let { review, onShowTranscript = () => {} }: { review: ChangeHistoryReview; onShowTranscript?: (pointId: number) => void } = $props();

  interface ViewSnapshot {
    review: ReviewSnapshot;
    scroll: ReadonlyArray<number>;
    focus: string | null;
  }

  interface PendingPress {
    pointerId: number;
    x: number;
    y: number;
    timer: ReturnType<typeof setTimeout>;
  }

  let root: HTMLDivElement | undefined = $state();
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
  const scrollSelectors = ['.canvas', '.tree-pane', '.patch-pane', '.rail'] as const;

  function focusKey(element: Element | null): string | null {
    return element?.closest<HTMLElement>('[data-review-focus]')?.dataset.reviewFocus ?? null;
  }

  export function capture(): ViewSnapshot {
    return {
      review: review.capture(),
      scroll: scrollSelectors.map((selector) => {
        const element = root?.querySelector<HTMLElement>(selector);
        return selector === '.rail' ? (element?.scrollLeft ?? 0) : (element?.scrollTop ?? 0);
      }),
      focus: interaction.returnFocus ?? focusKey(document.activeElement),
    };
  }

  export function restore(snapshot: ViewSnapshot): void {
    if (snapshot.review.sessionId !== review.state.sessionId || snapshot.review.historyId !== review.state.historyId) return;
    pendingRestore = snapshot;
    review.restore(snapshot.review);
  }

  $effect(() => {
    const snapshot = pendingRestore;
    if (
      !snapshot ||
      !review.state.history ||
      review.state.loading ||
      review.state.comparing ||
      review.state.patchLoading ||
      review.state.expandedPatches.some((entry) => entry.loading)
    )
      return;
    pendingRestore = null;
    void tick().then(() => {
      if (!root?.isConnected) return;
      scrollSelectors.forEach((selector, index) => {
        const element = root?.querySelector<HTMLElement>(selector);
        if (!element) return;
        if (selector === '.rail') element.scrollLeft = snapshot.scroll[index] ?? 0;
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
    if (review.state.mode !== 'summary' || review.state.selectedFile || !comparison) return;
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

  function checkoutLabel(id: string): string {
    const label = review.state.history?.scope.find((checkout) => checkout.id === id)?.label;
    return label === '.' ? 'Root checkout' : (label ?? id);
  }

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

  function toggleFile(event: Event, repoId: string, fileKey: string): void {
    if (!(event.currentTarget instanceof HTMLDetailsElement)) return;
    const expanded = review.state.expandedPatches.some((item) => item.repoId === repoId && item.fileKey === fileKey);
    if (event.currentTarget.open && !expanded) void review.expandFile(repoId, fileKey);
    else if (!event.currentTarget.open && expanded) review.collapseFile(repoId, fileKey);
  }
</script>

<div class="review-page" bind:this={root}>
  <nav class="breadcrumbs" aria-label="Breadcrumb">
    <button type="button" onclick={() => window.history.back()}>Back</button>
    <span aria-hidden="true">/</span>
    {#if review.state.mode === 'summary'}<span>Session changes</span>{:else}<button type="button" onclick={() => void review.showSummary()}>Session changes</button><span
        aria-hidden="true">/</span
      ><span>Timeline</span>{/if}
  </nav>
  <header class="page-heading">
    <h1>{title}</h1>
    {#if review.state.projection}
      {#if review.state.mode === 'summary'}
        <p>Session start → latest snapshot · {time(review.state.projection.baseline?.timestamp)} – {time(review.state.projection.latest?.timestamp)}</p>
      {:else}
        <p>
          {time(review.state.history?.points.find((point) => point.id === review.state.from)?.timestamp)} → {time(
            review.state.history?.points.find((point) => point.id === review.state.to)?.timestamp,
          )}
        </p>
      {/if}
    {/if}
    {#if endpoint?.anchor.kind === 'unavailable'}<p>Transcript anchor unavailable</p>{/if}
  </header>
  {#if review.state.error && !review.state.history}
    <p role="alert" class="notice">{review.state.error}</p>
  {:else if !review.state.history || review.state.loading}
    <p class="notice">Loading session changes…</p>
  {:else}
    <section class="review-sheet" aria-label="Session changes">
      <div class="comparison-bar">
        <h2>Working-tree diff</h2>
        {#if review.state.history.scope.length > 1}
          <details class="filter">
            <summary>Repositories ({review.state.repoIds.length}/{review.state.history.scope.length})</summary>
            <div class="filter-options">
              {#each review.state.history.scope as repo (repo.id)}
                <label
                  ><input type="checkbox" checked={review.state.repoIds.includes(repo.id)} onchange={(event) => setRepository(repo.id, event.currentTarget.checked)} />
                  {repo.label === '.' ? 'Root checkout' : repo.label}</label
                >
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
            <span class="text-muted-foreground"
              >{total.files} {total.unknownContents || total.unavailable || total.notComparable ? 'known changed' : 'changed'} {total.files === 1 ? 'file' : 'files'}</span
            >
            <span class="text-status-connected">+{total.added}{total.unknown || total.unavailable || total.notComparable ? '?' : ''}</span><span class="text-destructive"
              >−{total.removed}{total.unknown || total.unavailable || total.notComparable ? '?' : ''}</span
            >
          {/if}
          {#if total.unknown}<span class="text-muted-foreground">Some line counts unknown</span>{/if}
          {#if total.unknownContents}<span class="text-muted-foreground">Some file contents unknown</span>{/if}
          {#if total.unavailable}<span class="text-muted-foreground">Some captures unavailable</span>{/if}
          {#if total.notComparable}<span class="text-muted-foreground">Some changes lack a comparable prior capture</span>{/if}
        {/if}
      </div>
      <div class="canvas">
        {#if review.state.error}<p role="alert" class="notice">{review.state.error}</p>{/if}
        {#if review.state.comparison && review.state.mode === 'summary'}
          <ChangedFiles {review} />
        {:else if review.state.comparison}
          <div class="timeline-files">
            {#if review.state.comparison.repositories.length === 0}<p class="notice">Select a repository to see its changes.</p>{/if}
            {#each review.state.comparison.repositories as repo (repo.checkoutId)}
              <section class="timeline-checkout" aria-label={checkoutLabel(repo.checkoutId)}>
                <h3>{checkoutLabel(repo.checkoutId)}</h3>
                {#if repo.kind === 'unavailable'}
                  <p class="notice">
                    {seekStop?.notComparableRepoIds.includes(repo.checkoutId) ? 'No comparable prior capture for this change.' : 'Capture unavailable for this repository.'}
                  </p>
                {:else}
                  {#if repo.incomplete}<p class="notice">Some captures are unavailable between these endpoints.</p>{/if}
                  {#each repo.files as file (file.key)}
                    {@const expanded = review.state.expandedPatches.find((item) => item.repoId === repo.checkoutId && item.fileKey === file.key)}
                    <details class="timeline-file" data-transcript-end open={Boolean(expanded)} ontoggle={(event) => toggleFile(event, repo.checkoutId, file.key)}>
                      <summary data-review-focus={JSON.stringify(['timeline-summary', repo.checkoutId, file.key])}
                        ><span>{file.oldPath ? `${file.oldPath} → ` : ''}{file.path}</span> <span class="text-muted-foreground">{file.status}</span>
                        <span class="text-status-connected">+{file.added ?? '?'}</span> <span class="text-destructive">−{file.removed ?? '?'}</span></summary
                      >
                      {#if expanded?.loading}<p class="notice">Loading patch…</p>
                      {:else if expanded?.error}<p role="alert" class="notice">{expanded.error}</p>
                      {:else if expanded?.patch}
                        <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard readers can focus the patch.) -->
                        <div role="region" aria-label={`Patch for ${file.path}`} tabindex="0" data-review-focus={JSON.stringify(['timeline-patch', repo.checkoutId, file.key])}>
                          <PatchContent patch={expanded.patch} {file} />
                        </div>
                      {/if}
                    </details>
                  {:else}
                    <p class="notice">{repo.summary.unknownContents ? 'No known file changes. Some file contents are unknown.' : 'No file changes at these endpoints.'}</p>
                  {/each}
                {/if}
              </section>
            {/each}
          </div>
        {:else}
          <p class="notice">Comparing working trees…</p>
        {/if}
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
          <button type="button" class="bg-primary text-primary-foreground rounded-md px-3 py-2 text-sm font-medium" onclick={() => void review.explore()}>Explore timeline →</button
          >
        </footer>
      {:else}
        <ChangeTimeline {review} bind:this={timeline} />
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
    width: min(75rem, 100%);
    height: 100%;
    min-height: 0;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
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
  @media (pointer: coarse) and (max-height: 500px) {
    .review-page {
      gap: 0.25rem;
    }
    .page-heading h1 {
      font-size: 1.25rem;
    }
    .page-heading p {
      margin-top: 0;
    }
  }
  .page-heading h1 {
    font-size: clamp(1.5rem, 3vw, 2rem);
    line-height: 1.2;
    font-weight: 650;
    letter-spacing: -0.035em;
  }
  .page-heading p,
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
    border-radius: 0.75rem;
    background: var(--background);
  }
  .comparison-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.75rem;
    padding: 0.625rem 1rem;
    border-bottom: 1px solid var(--border);
    font-size: 0.8125rem;
  }
  .comparison-bar h2 {
    margin-right: auto;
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
  .timeline-checkout h3 {
    padding: 0.5rem 1rem;
    color: var(--muted-foreground);
    font-size: 0.75rem;
    font-weight: 600;
  }
  .timeline-file {
    border-bottom: 1px solid var(--border);
  }
  .timeline-file summary {
    cursor: pointer;
    padding: 0.625rem 1rem;
    background: var(--muted);
    font: 0.8125rem/1.5 var(--font-mono, monospace);
    overflow-wrap: anywhere;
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
</style>
