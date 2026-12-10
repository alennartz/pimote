<script lang="ts">
  import { tick } from 'svelte';
  import { ChevronDown, File, Folder, Search } from '@lucide/svelte';
  import type { ChangeHistoryFile } from '@pimote/shared';
  import type { ChangeHistoryReview } from './review.svelte.js';
  import PatchContent from './PatchContent.svelte';

  let {
    review,
    mode = 'split',
    beforeLabel = 'Before',
    afterLabel = 'After',
    query = $bindable(''),
  }: {
    review: ChangeHistoryReview;
    mode?: 'split' | 'unified';
    beforeLabel?: string;
    afterLabel?: string;
    query?: string;
  } = $props();
  const fileCount = $derived(review.state.comparison?.repositories.reduce((count, repo) => count + (repo.kind === 'available' ? repo.files.length : 0), 0) ?? 0);
  const partialCount = $derived(review.state.comparison?.repositories.some((repo) => repo.kind === 'unavailable' || repo.summary.unknownContents));
  const search = $derived(query.trim().toLocaleLowerCase());
  const seekStop = $derived(review.state.mode === 'seek' ? review.state.projection?.stops.find((stop) => stop.point.id === review.state.to) : undefined);

  function matches(file: ChangeHistoryFile): boolean {
    return !search || file.path.toLocaleLowerCase().includes(search) || Boolean(file.oldPath?.toLocaleLowerCase().includes(search));
  }

  interface Directory {
    name: string;
    path: string;
    directories: Array<Directory>;
    files: Array<ChangeHistoryFile>;
  }

  function directories(files: ReadonlyArray<ChangeHistoryFile>): Directory {
    const root: Directory = { name: '', path: '', directories: [], files: [] };
    for (const file of files) {
      const parts = file.path.split('/');
      let parent = root;
      for (const name of parts.slice(0, -1)) {
        let next = parent.directories.find((item) => item.name === name);
        if (!next) {
          next = { name, path: parent.path ? `${parent.path}/${name}` : name, directories: [], files: [] };
          parent.directories.push(next);
        }
        parent = next;
      }
      parent.files.push(file);
    }
    return root;
  }

  function checkoutLabel(id: string): string {
    const label = review.state.history?.scope.find((checkout) => checkout.id === id)?.label;
    return label === '.' ? 'Root checkout' : (label ?? id);
  }

  let workspace: HTMLDivElement | undefined = $state();
  let fileButton: HTMLButtonElement | undefined = $state();
  let patchHeading: HTMLHeadingElement | undefined = $state();
  const focusRequest = { version: 0 };
  const endpoint = $derived(review.state.history?.points.find((point) => point.id === review.state.to));
  const selected = $derived(
    review.state.comparison?.repositories.flatMap((repo) =>
      repo.kind === 'available' ? repo.files.filter((file) => repo.checkoutId === review.state.selectedFile?.repoId && file.key === review.state.selectedFile.fileKey) : [],
    )[0],
  );

  async function chooseFile(repoId: string, file: ChangeHistoryFile, event: MouseEvent): Promise<void> {
    const version = ++focusRequest.version;
    fileButton = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : undefined;
    review.setSummaryPane('patch');
    await review.selectFile(repoId, file.key);
    await tick();
    if (version === focusRequest.version && review.state.summaryPane === 'patch' && window.matchMedia?.('(max-width: 740px)').matches) patchHeading?.focus();
  }

  async function showFiles(): Promise<void> {
    focusRequest.version += 1;
    review.setSummaryPane('files');
    await tick();
    const selectedButton = workspace?.querySelector<HTMLButtonElement>('.file-row[aria-pressed="true"]');
    (fileButton?.isConnected ? fileButton : selectedButton)?.focus();
  }

  function treeKeydown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !(event.currentTarget instanceof HTMLElement)) return;
    const current = event.currentTarget;
    const pane = current.closest('.tree-pane');
    if (!pane) return;
    const rows = [...pane.querySelectorAll<HTMLElement>('summary.folder-row, button.file-row')].filter((row) => {
      let parent = row.parentElement;
      if (row.tagName === 'SUMMARY' && parent instanceof HTMLDetailsElement) parent = parent.parentElement;
      return !parent?.closest('details:not([open])');
    });
    const index = rows.indexOf(current);
    const folder = current.tagName === 'SUMMARY' && current.parentElement instanceof HTMLDetailsElement ? current.parentElement : null;
    let next: HTMLElement | null | undefined;
    if (event.key === 'ArrowDown') next = rows[Math.min(index + 1, rows.length - 1)];
    else if (event.key === 'ArrowUp') next = rows[Math.max(0, index - 1)];
    else if (event.key === 'Home') next = rows[0];
    else if (event.key === 'End') next = rows.at(-1);
    else if (event.key === 'ArrowRight' && folder) {
      if (!folder.open) folder.open = true;
      else next = rows[index + 1];
    } else if (event.key === 'ArrowLeft') {
      if (folder?.open) folder.open = false;
      else next = current.parentElement?.parentElement?.closest('details')?.querySelector<HTMLElement>(':scope > summary');
    } else return;
    event.preventDefault();
    next?.focus();
  }
</script>

{#snippet tree(dir: Directory, repoId: string)}
  {#each dir.directories as folder (folder.path)}
    <li>
      <details open>
        <summary class="folder-row" onkeydown={treeKeydown}>
          <ChevronDown class="size-3" aria-hidden="true" /><Folder class="size-4" aria-hidden="true" /><span>{folder.name}</span>
        </summary>
        <ul class="nested">{@render tree(folder, repoId)}</ul>
      </details>
    </li>
  {/each}
  {#each dir.files as file (file.key)}
    <li>
      <button
        type="button"
        class="file-row"
        class:selected={review.state.selectedFile?.repoId === repoId && review.state.selectedFile.fileKey === file.key}
        aria-pressed={review.state.selectedFile?.repoId === repoId && review.state.selectedFile.fileKey === file.key}
        title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
        data-review-focus={JSON.stringify(['file', repoId, file.key])}
        onclick={(event) => void chooseFile(repoId, file, event)}
        onkeydown={treeKeydown}
      >
        <File class="size-4 shrink-0" aria-hidden="true" />
        <span class="file-name">{file.path.split('/').at(-1)}</span>
        <span class="status" title={file.status}><span class="sr-only">{file.oldPath ? `Renamed from ${file.oldPath} · ` : ''}</span>{file.status}</span>
        <span class="text-status-connected">+{file.added ?? '?'}</span>
        <span class="text-destructive">−{file.removed ?? '?'}</span>
      </button>
    </li>
  {/each}
{/snippet}

<div class="workspace" data-pane={review.state.summaryPane} bind:this={workspace}>
  <section class="tree-pane" aria-label="Changed files">
    <div class="pane-heading"><h2>Changed files <span class="text-muted-foreground">({fileCount}{partialCount ? ' known' : ''})</span></h2></div>
    <label class="file-search">
      <Search class="size-3.5" aria-hidden="true" /><input aria-label="Search changed files" type="search" placeholder="Search files…" bind:value={query} />
    </label>
    {#if review.state.comparison?.repositories.length === 0}
      <p class="notice">Select a repository to see its changes.</p>
    {:else}
      {#each review.state.comparison?.repositories ?? [] as repo (repo.checkoutId)}
        <section class="checkout">
          <h3>{checkoutLabel(repo.checkoutId)}</h3>
          {#if repo.kind === 'unavailable'}
            <p class="notice">
              {seekStop?.notComparableRepoIds.includes(repo.checkoutId) ? 'No comparable prior capture for this change.' : 'Capture unavailable for this repository.'}
            </p>
          {:else if repo.files.length === 0}
            <p class="notice">{repo.summary.unknownContents ? 'No known file changes. Some file contents are unknown.' : 'No file changes.'}</p>
          {:else}
            {#if repo.incomplete}<p class="notice">Some captures are unavailable between these endpoints.</p>{/if}
            {@const filtered = repo.files.filter(matches)}
            {#if filtered.length}<ul>{@render tree(directories(filtered), repo.checkoutId)}</ul>{:else}<p class="notice">No matching files.</p>{/if}
          {/if}
        </section>
      {/each}
    {/if}
  </section>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard readers can focus the patch.) -->
  <section class="patch-pane" aria-label="Selected patch" data-transcript-end={selected ? '' : undefined} data-review-focus="summary-patch" tabindex="0">
    <button type="button" class="back-files text-primary" onclick={() => void showFiles()}>← Changed files</button>
    {#if selected}
      <div class="pane-heading patch-heading">
        <h2 tabindex="-1" bind:this={patchHeading}>{selected.path}</h2>
        <span class="text-muted-foreground">{selected.status}</span>
        <span class="file-counts"><span class="text-status-connected">+{selected.added ?? '?'}</span> <span class="text-destructive">−{selected.removed ?? '?'}</span></span>
        {#if endpoint?.anchor.kind === 'available'}
          <button type="button" aria-label="Patch options" aria-haspopup="menu" title="Patch options" data-transcript-options data-review-focus="patch-options">•••</button>
        {/if}
      </div>
      {#if selected.oldPath}<p class="notice">Renamed from {selected.oldPath}</p>{/if}
      {#if review.state.patchLoading}
        <p class="notice">Loading patch…</p>
      {:else if review.state.patch}
        <PatchContent patch={review.state.patch} file={selected} {mode} {beforeLabel} {afterLabel} />
      {/if}
    {:else}
      <p class="notice">Select a file to view its patch.</p>
    {/if}
  </section>
</div>

<style>
  .workspace {
    display: grid;
    grid-template-columns: clamp(14rem, 17%, 16rem) minmax(0, 1fr);
    height: 100%;
    min-height: 0;
  }
  .tree-pane,
  .patch-pane {
    min-width: 0;
    overflow: auto;
  }
  .tree-pane {
    background: var(--muted);
    border-right: 1px solid var(--border);
  }
  .pane-heading {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-height: 2.75rem;
    padding: 0.5rem 0.875rem;
    border-bottom: 1px solid var(--border);
    font-size: 0.8125rem;
    font-weight: 600;
  }
  .file-search {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin: 0.5rem 0.625rem;
    padding: 0.35rem 0.5rem;
    border: 1px solid var(--border);
    border-radius: 0.3rem;
    color: var(--muted-foreground);
    background: var(--background);
  }
  .file-search input {
    min-width: 0;
    width: 100%;
    background: transparent;
    color: var(--foreground);
    font-size: 0.75rem;
    outline: none;
  }
  .file-search:focus-within {
    outline: 2px solid var(--ring);
  }
  .patch-heading {
    flex-wrap: wrap;
    position: sticky;
    top: 0;
    z-index: 1;
    background: var(--background);
  }
  .file-counts {
    white-space: nowrap;
  }
  .patch-heading h2 {
    overflow-wrap: anywhere;
    font-family: var(--font-mono, monospace);
  }
  .patch-heading button {
    min-width: 2.25rem;
    min-height: 2rem;
    margin-left: auto;
    border: 1px solid var(--border);
    border-radius: 0.375rem;
  }
  .checkout h3 {
    color: var(--muted-foreground);
    padding: 0.625rem 0.875rem 0.25rem;
    font-size: 0.75rem;
    font-weight: 600;
  }
  ul {
    list-style: none;
    padding: 0;
    margin: 0;
  }
  .nested {
    padding-left: 1rem;
  }
  .folder-row,
  .file-row {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    min-height: 1.9rem;
    width: 100%;
    padding: 0.25rem 0.75rem;
    text-align: left;
    font-size: 0.75rem;
  }
  .folder-row {
    cursor: pointer;
    list-style: none;
    font-weight: 500;
  }
  details:not([open]) > .folder-row :global(svg:first-child) {
    transform: rotate(-90deg);
  }
  .file-row {
    display: grid;
    grid-template-columns: 1rem minmax(0, 1fr) auto auto;
    gap: 0.15rem 0.4rem;
    padding-block: 0.5rem;
  }
  .file-row > :global(svg) {
    grid-row: 1 / 3;
  }
  .file-row .file-name {
    grid-column: 2 / -1;
  }
  .file-row .status {
    grid-column: 2;
    font-size: 0.6875rem;
    font-weight: 400;
  }
  .file-row:hover,
  .folder-row:hover {
    background: var(--accent);
  }
  .file-row.selected {
    background: var(--accent);
    box-shadow: inset 3px 0 var(--primary);
  }
  .file-row:focus-visible,
  .folder-row:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
  .file-name {
    min-width: 0;
    flex: 1;
    overflow-wrap: anywhere;
    font-family: var(--font-mono, monospace);
  }
  .status {
    color: var(--muted-foreground);
    font-weight: 600;
  }
  .notice {
    padding: 0.75rem;
    color: var(--muted-foreground);
    font-size: 0.8125rem;
  }
  .back-files {
    display: none;
  }
  @media (max-width: 740px) {
    .workspace {
      display: block;
    }
    .workspace > section {
      height: 100%;
    }
    .workspace[data-pane='files'] .patch-pane,
    .workspace[data-pane='patch'] .tree-pane {
      display: none;
    }
    .tree-pane {
      border: 0;
    }
    .file-row,
    .folder-row {
      min-height: 2.75rem;
    }
    .file-search input {
      font-size: 1rem;
    }
    .back-files {
      display: block;
      min-height: 2.75rem;
      padding: 0.5rem 0.875rem;
      font-size: 0.875rem;
    }
  }
</style>
