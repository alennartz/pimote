<script lang="ts">
  import { tick } from 'svelte';
  import { ChevronDown, ChevronLeft, ChevronRight, Columns2, FilePlus, FileMinus, FilePenLine, FileSymlink, Files, Folder, PanelLeft, Rows2, Search, X } from '@lucide/svelte';
  import type { ChangeHistoryFile } from '@pimote/shared';
  import type { ChangeHistoryReview } from './review.svelte.js';
  import type { ReviewFeedback } from './feedback.js';
  import { comparisonTotals } from './comparison.js';
  import PatchContent from './PatchContent.svelte';

  let {
    review,
    mode = $bindable<'split' | 'unified'>('unified'),
    beforeLabel,
    afterLabel,
    query = $bindable(''),
    filesHidden = $bindable(false),
    compact,
    feedback,
  }: {
    review: ChangeHistoryReview;
    mode?: 'split' | 'unified';
    beforeLabel: string;
    afterLabel: string;
    query?: string;
    filesHidden?: boolean;
    compact: boolean;
    feedback?: ReviewFeedback;
  } = $props();

  const id = $props.id();
  const comparison = $derived(review.state.comparison);
  const fileOptions = $derived(comparison?.repositories.flatMap((repo) => (repo.kind === 'available' ? repo.files.map((file) => ({ repoId: repo.checkoutId, file })) : [])) ?? []);
  const selectedIndex = $derived(fileOptions.findIndex(({ repoId, file }) => repoId === review.state.selectedFile?.repoId && file.key === review.state.selectedFile.fileKey));
  const selected = $derived(fileOptions[selectedIndex]?.file);
  const filename = $derived(selected?.path.split('/').at(-1));
  const multiRepo = $derived((review.state.history?.scope.length ?? 0) > 1);
  const fileContext = $derived(
    selected && filename ? `${multiRepo ? checkoutLabel(fileOptions[selectedIndex].repoId) + ' / ' : ''}${selected.path.slice(0, -filename.length)}` : '',
  );
  const ambiguous = $derived(compact && filename && fileOptions.some(({ file }, index) => index !== selectedIndex && file.path.split('/').at(-1) === filename));
  const seekStop = $derived(
    review.state.mode === 'seek' ? review.state.projection?.stops.find((stop) => stop.point.id === review.state.to && stop.from === review.state.from) : undefined,
  );
  const total = $derived(comparison && comparisonTotals(comparison, seekStop?.notComparableRepoIds));
  const partialCount = $derived(total && (total.unavailable || total.notComparable || total.unknownContents));
  const search = $derived(query.trim().toLocaleLowerCase());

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
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local pure tree builder, not reactive state
    const childMaps = new Map<Directory, Map<string, Directory>>();
    for (const file of files) {
      const parts = file.path.split('/');
      let parent = root;
      for (let index = 0; index < parts.length - 1; index += 1) {
        const name = parts[index];
        let byName = childMaps.get(parent);
        if (!byName) {
          // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local pure tree builder, not reactive state
          byName = new Map<string, Directory>();
          childMaps.set(parent, byName);
        }
        let next = byName.get(name);
        if (!next) {
          next = { name, path: parent.path ? `${parent.path}/${name}` : name, directories: [], files: [] };
          byName.set(name, next);
          parent.directories.push(next);
        }
        parent = next;
      }
      parent.files.push(file);
    }
    return root;
  }

  const checkoutLabels = $derived.by(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- pure derived index, replaced wholesale
    const map = new Map<string, string>();
    for (const checkout of review.state.history?.scope ?? []) {
      map.set(checkout.id, checkout.label === '.' ? 'Root checkout' : checkout.label);
    }
    return map;
  });

  function checkoutLabel(checkoutId: string): string {
    return checkoutLabels.get(checkoutId) ?? checkoutId;
  }

  const repoTrees = $derived.by(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- pure derived index, replaced wholesale
    const trees = new Map<string, { filteredCount: number; root: Directory }>();
    for (const repo of review.state.comparison?.repositories ?? []) {
      if (repo.kind !== 'available') continue;
      const filtered = search ? repo.files.filter(matches) : repo.files;
      trees.set(repo.checkoutId, { filteredCount: filtered.length, root: directories(filtered) });
    }
    return trees;
  });

  let patchPane: HTMLElement | undefined = $state();
  let sheet: HTMLDialogElement | undefined = $state();
  let sheetOpen = $state(false);

  async function openFiles(): Promise<void> {
    sheet?.showModal();
    sheetOpen = true;
    await tick();
    sheet?.querySelector<HTMLElement>('[aria-pressed="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }

  function chooseFile(repoId: string, file: ChangeHistoryFile): void {
    if (sheet?.open) sheet.close();
    if (patchPane) patchPane.scrollTop = 0;
    void review.selectFile(repoId, file.key);
  }

  function stepFile(step: number): void {
    const option = fileOptions[selectedIndex + step];
    if (option) chooseFile(option.repoId, option.file);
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
        onclick={() => chooseFile(repoId, file)}
        onkeydown={treeKeydown}
      >
        <span class="change-icon" data-status={file.status} title={file.status} aria-hidden="true">
          {#if file.status === 'added'}<FilePlus size={15} />{:else if file.status === 'deleted'}<FileMinus size={15} />{:else if file.status === 'renamed'}<FileSymlink
              size={15}
            />{:else}<FilePenLine size={15} />{/if}
        </span>
        <span class="file-name">{file.path.split('/').at(-1)}</span>
        <span class="sr-only">{file.oldPath ? `Renamed from ${file.oldPath} · ` : ''}{file.status}</span>
        {@render counts(file.added, file.removed)}
      </button>
    </li>
  {/each}
{/snippet}

{#snippet counts(added: number | null, removed: number | null, partial = false)}
  <span class="counts">
    <span class="additions">+{added ?? '?'}{partial ? '?' : ''}</span>
    <span class="removals">−{removed ?? '?'}{partial ? '?' : ''}</span>
  </span>
{/snippet}

{#snippet fileBrowser()}
  {#if total}
    <div class="statistics" role="group" aria-label="Comparison statistics">
      <div class="statistics-heading">
        {#if (total.unavailable || total.notComparable) && !total.available}
          <span>File count unavailable · Line counts unavailable</span>
        {:else}
          <h2><span class="sr-only">Changed files: </span>{total.files}{partialCount ? ' known changed' : ''} {total.files === 1 ? 'file' : 'files'}</h2>
          {@render counts(total.added, total.removed, total.unknown || total.unavailable || total.notComparable)}
        {/if}
      </div>
      {#if total.unknown}<p>Some line counts unknown</p>{/if}
      {#if total.unknownContents}<p>Some file contents unknown</p>{/if}
      {#if total.unavailable}<p>Some captures unavailable</p>{/if}
      {#if total.notComparable}<p>Some changes lack a comparable prior capture</p>{/if}
    </div>
  {/if}
  <label class="file-search">
    <Search class="size-3.5 shrink-0" aria-hidden="true" /><input
      aria-label="Search changed files"
      data-review-focus="file-search"
      type="search"
      placeholder="Filter files"
      bind:value={query}
    />
  </label>
  <div class="tree-pane">
    {#if comparison?.repositories.length === 0}
      <p class="notice">Select a repository in review details to see its changes.</p>
    {:else}
      {#each comparison?.repositories ?? [] as repo (repo.checkoutId)}
        <section class="checkout">
          {#if multiRepo}<h3>{checkoutLabel(repo.checkoutId)}</h3>{/if}
          {#if repo.kind === 'unavailable'}
            <p class="notice">
              {seekStop?.notComparableRepoIds.includes(repo.checkoutId) ? 'No comparable prior capture for this change.' : 'Capture unavailable for this repository.'}
            </p>
          {:else if repo.files.length === 0}
            <p class="notice">{repo.summary.unknownContents ? 'No known file changes. Some file contents are unknown.' : 'No file changes.'}</p>
          {:else}
            {#if repo.incomplete}<p class="notice">Some captures are unavailable between these endpoints.</p>{/if}
            {@const repoTree = repoTrees.get(repo.checkoutId)}
            {#if repoTree && repoTree.filteredCount > 0}<ul>{@render tree(repoTree.root, repo.checkoutId)}</ul>{:else}<p class="notice">No matching files.</p>{/if}
          {/if}
        </section>
      {/each}
    {/if}
  </div>
{/snippet}

<div class="workspace">
  {#if compact}
    <dialog class="file-sheet" aria-label="Changed files" bind:this={sheet} closedby="any" onclose={() => (sheetOpen = false)}>
      <header>
        <h2>Changed files</h2>
        <button type="button" aria-label="Close file picker" onclick={() => sheet?.close()}><X size={18} aria-hidden="true" /></button>
      </header>
      {#if sheetOpen}{@render fileBrowser()}{/if}
    </dialog>
  {:else if !filesHidden}
    <section id={`${id}-files`} class="file-rail" aria-label="Changed files">{@render fileBrowser()}</section>
  {/if}

  <div class="reader">
    <div class="file-bar">
      {#if compact}
        <button class="picker" type="button" aria-label="Select changed file" data-review-focus="file-picker" aria-haspopup="dialog" onclick={() => void openFiles()}>
          <Files size={17} class="shrink-0" aria-hidden="true" />
          <strong class="file-name" title={selected?.path}>
            {filename ?? 'Changed files'}
            {#if ambiguous && fileContext}<small>{fileContext}</small>{/if}
          </strong>
          <ChevronDown size={14} class="shrink-0" aria-hidden="true" />
        </button>
      {:else}
        <button
          type="button"
          title="Toggle file list"
          aria-label="Toggle file list"
          aria-expanded={!filesHidden}
          aria-controls={filesHidden ? undefined : `${id}-files`}
          data-review-focus="toggle-files"
          onclick={() => (filesHidden = !filesHidden)}
        >
          <PanelLeft size={17} aria-hidden="true" />
        </button>
        {#if selected && filename}
          <h2 class="path" title={selected.path}>
            <span>{fileContext}</span><strong>{filename}</strong>
          </h2>
        {/if}
      {/if}
      {#if selected}{@render counts(selected.added, selected.removed)}{/if}
      {#if compact}
        <div class="file-nav">
          <button type="button" aria-label="Previous file" disabled={selectedIndex <= 0} onclick={() => stepFile(-1)}><ChevronLeft size={16} aria-hidden="true" /></button>
          <span>{selectedIndex + 1}/{fileOptions.length}{partialCount ? '?' : ''}</span>
          <button type="button" aria-label="Next file" disabled={selectedIndex < 0 || selectedIndex >= fileOptions.length - 1} onclick={() => stepFile(1)}>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>
      {:else}
        <div class="view-controls" role="group" aria-label="Diff layout">
          <button type="button" data-review-focus="unified" aria-pressed={mode === 'unified'} onclick={() => (mode = 'unified')}>
            <Rows2 size={14} aria-hidden="true" /> Unified
          </button>
          <button type="button" data-review-focus="split" aria-pressed={mode === 'split'} onclick={() => (mode = 'split')}><Columns2 size={14} aria-hidden="true" /> Split</button>
        </div>
      {/if}
    </div>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard readers can focus and scroll the patch.) -->
    <section class="patch-pane" bind:this={patchPane} aria-label="Selected patch" data-transcript-end={selected ? '' : undefined} data-review-focus="summary-patch" tabindex="0">
      {#if compact && (partialCount || total?.unknown)}
        <p class="notice" role="status">Partial comparison. Open the file list for details.</p>
      {/if}
      {#if selected}
        <h2 class="sr-only">{selected.path} · {selected.status} · {beforeLabel} → {afterLabel}</h2>
        {#if selected.oldPath}<p class="notice">Renamed from {selected.oldPath}</p>{/if}
        {#if review.state.patchLoading}
          <p class="notice">Loading patch…</p>
        {:else if review.state.patch}
          <PatchContent patch={review.state.patch} file={selected} mode={compact ? 'unified' : mode} {beforeLabel} {afterLabel} {feedback} scrollElement={patchPane ?? null} />
        {/if}
      {:else if !comparison?.repositories.length}
        <p class="notice">Select a repository in review details to see its changes.</p>
      {:else if !fileOptions.length}
        <p class="notice">{partialCount ? 'No known file changes.' : 'No file changes.'}</p>
      {/if}
    </section>
  </div>
</div>

<style>
  .workspace {
    display: flex;
    height: 100%;
    min-height: 0;
    font-size: 0.8125rem;
  }
  .reader,
  .file-rail,
  .file-sheet[open] {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .reader {
    flex: 1;
  }
  .file-rail {
    width: clamp(15rem, 21%, 19rem);
    background: color-mix(in srgb, var(--muted) 56%, var(--background));
    border-right: 1px solid var(--border);
  }
  .tree-pane,
  .patch-pane {
    flex: 1;
    min-height: 0;
    overflow: hidden auto;
    overscroll-behavior: contain;
  }
  .tree-pane {
    padding: 0.25rem 0.5rem 1rem;
  }
  .file-sheet {
    position: fixed;
    inset: auto 0 0;
    width: 100%;
    max-width: none;
    max-height: min(85dvh, 44rem);
    margin: 0 auto;
    border-radius: 1rem 1rem 0 0;
    padding-bottom: env(safe-area-inset-bottom);
    color: var(--popover-foreground);
    background: var(--popover);
  }
  .file-sheet::backdrop {
    background: var(--shadow-color);
  }
  .file-sheet header,
  .file-bar,
  .statistics-heading {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: space-between;
    gap: 0.625rem;
    min-height: 3.25rem;
    padding: 0 1rem;
  }
  .file-sheet header,
  .file-bar {
    border-bottom: 1px solid var(--border);
    padding: 0 0.75rem;
  }
  .file-sheet header {
    font-size: 0.9375rem;
  }
  h2,
  strong {
    font-weight: 600;
  }
  .statistics {
    max-height: 40%;
    overflow: auto;
    flex: none;
  }
  .statistics p,
  .notice {
    color: var(--muted-foreground);
    font-size: 0.75rem;
    overflow-wrap: anywhere;
  }
  .statistics p {
    padding: 0 1rem 0.375rem;
  }
  .notice {
    padding: 0.625rem;
  }
  .file-search {
    display: flex;
    align-items: center;
    flex: none;
    gap: 0.5rem;
    margin: 0 0.75rem 0.375rem;
    padding: 0 0.625rem;
    min-height: 2rem;
    border: 1px solid var(--border);
    border-radius: 0.4375rem;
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
  .checkout h3 {
    color: var(--muted-foreground);
    padding: 0.625rem 0.625rem 0.25rem;
    font-size: 0.75rem;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  ul {
    list-style: none;
    padding: 0;
    margin: 0;
  }
  .nested {
    padding-left: 0.75rem;
  }
  .nested .nested .nested .nested {
    padding-left: 0;
  }
  .folder-row,
  .file-row {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    min-height: 2.125rem;
    width: 100%;
    padding: 0.25rem 0.5rem;
    text-align: left;
    font-size: 0.78125rem;
    border-radius: 0.4375rem;
  }
  .folder-row {
    cursor: pointer;
    list-style: none;
    color: var(--muted-foreground);
    font-weight: 500;
    overflow-wrap: anywhere;
  }
  .folder-row :global(svg) {
    flex: none;
  }
  details:not([open]) > .folder-row :global(svg:first-child) {
    transform: rotate(-90deg);
  }
  .change-icon {
    color: var(--muted-foreground);
  }
  .change-icon[data-status='added'] {
    color: var(--status-connected);
  }
  .change-icon[data-status='deleted'] {
    color: var(--status-error);
  }
  .change-icon[data-status='modified'] {
    color: var(--status-active);
  }
  .file-row:hover,
  .folder-row:hover {
    background: var(--accent);
  }
  .file-row.selected {
    color: var(--status-active);
    background: color-mix(in srgb, var(--status-active) 12%, transparent);
    font-weight: 600;
  }
  button:focus-visible,
  .folder-row:focus-visible,
  .patch-pane:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
  .file-name,
  .path span,
  .path strong {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file-name {
    flex: 1;
    text-align: left;
  }
  .file-name small {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--muted-foreground);
    font-weight: 400;
  }
  .path {
    min-width: 0;
    display: flex;
  }
  .path span {
    color: var(--muted-foreground);
    font-weight: 400;
  }
  .path strong {
    flex-shrink: 0;
    max-width: 100%;
  }
  .additions {
    color: color-mix(in srgb, var(--status-connected) 75%, var(--foreground));
  }
  .removals {
    color: color-mix(in srgb, var(--status-error) 72%, var(--foreground));
  }
  .counts {
    display: inline-flex;
    gap: 0.375rem;
    font: 500 0.71875rem var(--font-mono, monospace);
    letter-spacing: -0.035em;
    white-space: nowrap;
  }
  .file-bar {
    justify-content: flex-start;
  }
  .file-bar button,
  .file-sheet header button {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.375rem;
    border-radius: 0.375rem;
    min-width: 2rem;
    min-height: 2rem;
    color: var(--muted-foreground);
  }
  .file-bar button:hover:not(:disabled),
  .file-sheet header button:hover {
    background: var(--accent);
  }
  .file-bar button:disabled {
    opacity: 0.4;
  }
  .view-controls,
  .file-nav {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 0.125rem;
    font-size: 0.75rem;
  }
  .view-controls {
    background: var(--muted);
    padding: 0.1875rem;
    border-radius: 0.5625rem;
  }
  .view-controls button {
    min-height: 1.625rem;
    padding: 0 0.625rem;
  }
  .view-controls button[aria-pressed='true'] {
    color: var(--foreground);
    background: var(--background);
    box-shadow: 0 1px 3px var(--shadow-color);
  }
  .file-bar .picker {
    min-width: 0;
    color: var(--foreground);
  }
  .file-nav {
    font-variant-numeric: tabular-nums;
    color: var(--muted-foreground);
  }
  @media (max-width: 740px) {
    .file-bar {
      gap: 0.5rem;
      padding: 0 0.375rem 0 0.75rem;
      min-height: 3rem;
    }
    .file-bar button,
    .file-sheet header button {
      min-height: 2.75rem;
    }
    .file-nav button,
    .file-sheet header button {
      min-width: 2.25rem;
    }
    .file-search {
      min-height: 2.5rem;
    }
    .file-search input {
      font-size: 1rem;
    }
    .file-row,
    .folder-row {
      min-height: 2.75rem;
      font-size: 0.875rem;
    }
    .file-row .file-name {
      white-space: normal;
      overflow-wrap: anywhere;
    }
  }
</style>
