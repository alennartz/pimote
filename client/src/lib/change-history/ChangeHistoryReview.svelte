<script lang="ts">
  import type { ChangeHistoryReview } from './review.svelte.js';
  import ChangedFiles from './ChangedFiles.svelte';
  import ChangeTimeline from './ChangeTimeline.svelte';
  import PatchContent from './PatchContent.svelte';

  let { review }: { review: ChangeHistoryReview } = $props();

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

  const total = $derived(
    review.state.comparison?.repositories.reduce(
      (sum, repo) => {
        if (repo.kind === 'unavailable') return { ...sum, unavailable: true };
        return {
          files: sum.files + repo.summary.files,
          added: sum.added + repo.summary.addedLines,
          removed: sum.removed + repo.summary.removedLines,
          unknown: sum.unknown || repo.summary.unknownLines || repo.summary.unknownContents,
          unknownContents: sum.unknownContents || repo.summary.unknownContents,
          unavailable: sum.unavailable,
        };
      },
      { files: 0, added: 0, removed: 0, unknown: false, unknownContents: false, unavailable: false },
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

  function toggleFile(event: Event, repoId: string, fileKey: string): void {
    if (!(event.currentTarget instanceof HTMLDetailsElement)) return;
    const expanded = review.state.expandedPatches.some((item) => item.repoId === repoId && item.fileKey === fileKey);
    if (event.currentTarget.open && !expanded) void review.expandFile(repoId, fileKey);
    else if (!event.currentTarget.open && expanded) review.collapseFile(repoId, fileKey);
  }
</script>

<div class="review-page">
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
          <span class="text-muted-foreground">{total.files} {total.unknownContents ? 'known changed' : 'changed'} {total.files === 1 ? 'file' : 'files'}</span>
          <span class="text-status-connected">+{total.added}{total.unknown ? '?' : ''}</span><span class="text-destructive">−{total.removed}{total.unknown ? '?' : ''}</span>
          {#if total.unknown}<span class="text-muted-foreground">Some line counts unknown</span>{/if}
          {#if total.unknownContents}<span class="text-muted-foreground">Some file contents unknown</span>{/if}
          {#if total.unavailable}<span class="text-muted-foreground">Some captures unavailable</span>{/if}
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
              {#if repo.kind === 'unavailable'}
                <p class="notice">Capture unavailable for {review.state.history.scope.find((item) => item.id === repo.checkoutId)?.label ?? repo.checkoutId}.</p>
              {:else}
                {#if repo.incomplete}<p class="notice">Some captures are unavailable between these endpoints.</p>{/if}
                {#each repo.files as file (file.key)}
                  {@const expanded = review.state.expandedPatches.find((item) => item.repoId === repo.checkoutId && item.fileKey === file.key)}
                  <details class="timeline-file" open={Boolean(expanded)} ontoggle={(event) => toggleFile(event, repo.checkoutId, file.key)}>
                    <summary
                      ><span>{file.path}</span> <span class="text-status-connected">+{file.added ?? '?'}</span>
                      <span class="text-destructive">−{file.removed ?? '?'}</span></summary
                    >
                    {#if expanded?.loading}<p class="notice">Loading patch…</p>
                    {:else if expanded?.error}<p role="alert" class="notice">{expanded.error}</p>
                    {:else if expanded?.patch}
                      <PatchContent patch={expanded.patch} {file} />
                    {/if}
                  </details>
                {:else}
                  <p class="notice">{repo.summary.unknownContents ? 'No known file changes. Some file contents are unknown.' : 'No file changes at these endpoints.'}</p>
                {/each}
              {/if}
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
            <p>{review.state.projection?.stops.length ?? 0} changes to browse{review.state.projection?.gaps.length ? ' · Some timeline changes are unknown' : ''}</p>
          </div>
          <button type="button" class="bg-primary text-primary-foreground rounded-md px-3 py-2 text-sm font-medium" onclick={() => void review.explore()}>Explore timeline →</button
          >
        </footer>
      {:else}
        <ChangeTimeline {review} />
      {/if}
    </section>
  {/if}
</div>

<style>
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
