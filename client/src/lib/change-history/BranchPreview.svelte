<script lang="ts">
  import { ArrowRight, ChevronRight, GitBranch } from '@lucide/svelte';
  import { resolve } from '$app/paths';
  import type { ChangeHistoryBranchPreview } from '@pimote/shared';
  import { reviewHref } from './route.js';

  type Repository = ChangeHistoryBranchPreview['repositories'][number];
  let { preview, label, workspace, sessionId }: { preview: ChangeHistoryBranchPreview; label: string; workspace?: string; sessionId: string } = $props();

  function fileCount({ counts }: Repository) {
    return counts ? counts.addedFiles + counts.modifiedFiles + counts.deletedFiles + counts.renamedFiles : 0;
  }

  function name(repo: Repository) {
    return repo.label === '.' ? workspace || 'Root checkout' : repo.label;
  }

  function fileLabel(count: number) {
    return `${count.toLocaleString()} ${count === 1 ? 'file' : 'files'}`;
  }

  const repos = $derived(preview.repositories);
  const changed = $derived(repos.filter(fileCount));
  const uncertain = $derived(repos.filter((r) => !fileCount(r) && (!r.counts || r.counts.unknownContents)));
  const unchanged = $derived(repos.filter((r) => !fileCount(r) && r.counts && !r.counts.unknownContents));
  const totals = $derived({
    files: changed.reduce((n, repo) => n + fileCount(repo), 0),
    added: changed.reduce((n, repo) => n + (repo.details?.addedLines ?? 0), 0),
    removed: changed.reduce((n, repo) => n + (repo.details?.removedLines ?? 0), 0),
    incomplete: uncertain.length > 0 || changed.some((r) => !r.details || r.details.unknownLines || r.counts?.unknownContents),
  });
</script>

{#snippet lines(added: number, removed: number, incomplete = false)}
  <span class="text-status-connected">+{added.toLocaleString()}{incomplete ? '?' : ''}</span>
  <span class="text-destructive">−{removed.toLocaleString()}{incomplete ? '?' : ''}</span>
{/snippet}

{#snippet files(repo: Repository)}
  {#each repo.details?.files ?? [] as file (file)}
    <div class="file">
      <span
        class:text-status-connected={file.status === 'added'}
        class:text-destructive={file.status === 'deleted'}
        class:text-warning={file.status === 'modified' || file.status === 'renamed'}
        title={file.status}
      >
        {file.status[0].toUpperCase()}
      </span>
      <span class="min-w-0 flex-1 truncate" title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>{file.path}</span>
      {#if file.added === null || file.removed === null}
        <span class="text-muted-foreground" title="Line counts unavailable">—</span>
      {:else}
        {#if file.added}<span class="text-status-connected">+{file.added.toLocaleString()}</span>{/if}
        {#if file.removed}<span class="text-destructive">−{file.removed.toLocaleString()}</span>{/if}
      {/if}
    </div>
  {/each}
  {@const remaining = fileCount(repo) - (repo.details?.files.length ?? 0)}
  {#if remaining > 0}<p>+ {remaining.toLocaleString()} more in timeline</p>{/if}
  {#if !repo.counts}<p>Capture unavailable.</p>
  {:else if repo.counts.unknownContents}<p>Some file contents are unknown.</p>
  {:else if !fileCount(repo)}<p>No session changes yet.</p>
  {:else if repo.details?.unknownLines}<p>Some line counts are unavailable.</p>{/if}
{/snippet}

<div class="preview text-xs tabular-nums">
  {#if repos.length === 1}
    {@const repo = repos[0]}
    <header>
      <div class="row text-sm">
        <GitBranch size={16} aria-hidden="true" />
        <strong class="truncate" title={name(repo)}>{name(repo)}</strong> /
        <span class="truncate" title={repo.branch ?? label}>{repo.branch ?? label}</span>
      </div>
      <div class="row text-muted-foreground mt-3">
        Since session start
        {#if repo.details}<span class="grow"></span>{@render lines(repo.details.addedLines, repo.details.removedLines, repo.details.unknownLines)}{/if}
      </div>
      {#if repo.counts && fileCount(repo)}
        <div class="row mt-2 justify-between">
          <span class="text-status-connected">+ {repo.counts.addedFiles} added</span>
          <span class="text-warning">{repo.counts.modifiedFiles} modified</span>
          <span class="text-destructive">− {repo.counts.deletedFiles} deleted</span>
        </div>
        {#if repo.counts.renamedFiles}<div class="text-muted-foreground mt-1">{repo.counts.renamedFiles} renamed</div>{/if}
      {/if}
    </header>
    <div class="scroll single">{@render files(repo)}</div>
  {:else}
    <header>
      <div class="row justify-between">
        <h2 class="text-sm font-semibold">Session changes</h2>
        <span class="text-muted-foreground">Since session start</span>
      </div>
      <div class="row mt-1 gap-3 font-medium">
        <span class="text-muted-foreground">{fileLabel(totals.files)} · {changed.length} of {repos.length} repos</span>
        {@render lines(totals.added, totals.removed, totals.incomplete)}
      </div>
    </header>
    <div class="scroll hub">
      {#each [...changed, ...uncertain] as repo (repo)}
        <details>
          <summary>
            <ChevronRight size={15} aria-hidden="true" />
            <div class="min-w-0 flex-1">
              <strong class="block truncate text-sm" title={name(repo)}>{name(repo)}</strong>
              <small><GitBranch size={12} aria-hidden="true" /><span class="truncate" title={repo.branch ?? undefined}>{repo.branch ?? 'Branch unavailable'}</span></small>
            </div>
            {#if fileCount(repo)}
              <span class="text-muted-foreground">{fileLabel(fileCount(repo))}</span>
              {#if repo.details}{@render lines(repo.details.addedLines, repo.details.removedLines, repo.details.unknownLines)}
              {:else}<span class="text-muted-foreground">Lines unavailable</span>{/if}
            {:else}<span class="text-muted-foreground">{repo.counts ? 'Incomplete' : 'Capture unavailable'}</span>{/if}
          </summary>
          <div class="expanded">{@render files(repo)}</div>
        </details>
      {/each}
      {#if unchanged.length}
        <details class="text-muted-foreground">
          <summary><ChevronRight size={15} aria-hidden="true" />{unchanged.length} unchanged {unchanged.length === 1 ? 'repository' : 'repositories'}</summary>
          <div class="expanded">
            {#each unchanged as repo (repo)}
              <p class="truncate" title={`${name(repo)} · ${repo.branch ?? 'Branch unavailable'}`}>{name(repo)} · {repo.branch ?? 'Branch unavailable'}</p>
            {/each}
          </div>
        </details>
      {/if}
    </div>
  {/if}
  <footer>
    <a
      class="row text-primary bg-foreground/5 hover:bg-accent"
      href={resolve(reviewHref(sessionId, preview.historyId, preview.repoIds).slice(1) as `change-history/${string}/${string}`)}
      data-sveltekit-preload-data="off"
    >
      View session changes <ArrowRight size={16} aria-hidden="true" />
    </a>
  </footer>
</div>

<style>
  .preview {
    display: flex;
    flex-direction: column;
    white-space: nowrap;
    max-height: min(85dvh, var(--bits-popover-content-available-height, 85dvh));
  }
  header {
    padding: 16px 17px 12px;
  }
  .row,
  summary,
  .file,
  small {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .preview :global(svg) {
    flex: none;
  }
  .scroll {
    min-height: 0;
    max-height: 338px;
    overflow: hidden auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
  }
  .single {
    padding-inline: 17px;
  }
  .hub {
    border-block: 1px solid var(--border);
    scrollbar-gutter: stable;
  }
  details + details {
    border-top: 1px solid color-mix(in srgb, var(--border) 55%, transparent);
  }
  summary {
    cursor: pointer;
    list-style: none;
    padding: 11px 17px;
  }
  summary::-webkit-details-marker {
    display: none;
  }
  summary:hover {
    background: color-mix(in srgb, var(--foreground) 4%, transparent);
  }
  summary > :global(svg) {
    color: var(--muted-foreground);
    transition: transform 0.16s;
  }
  details[open] > summary > :global(svg) {
    transform: rotate(90deg);
  }
  summary > span {
    text-align: right;
    min-width: 52px;
  }
  strong {
    font-weight: 550;
  }
  small {
    gap: 5px;
    margin-top: 2px;
    font: 11px/1.5 var(--font-mono);
    color: var(--muted-foreground);
  }
  .expanded {
    padding: 0 17px 10px 40px;
  }
  .file {
    padding: 4px 0;
  }
  .single .file {
    padding: 6px 0;
  }
  .file > span:first-child {
    width: 1em;
    font-weight: 600;
  }
  p {
    color: var(--muted-foreground);
    padding: 5px 0;
  }
  footer {
    padding: 11px 14px;
  }
  a {
    padding: 9px 11px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 500;
  }
</style>
