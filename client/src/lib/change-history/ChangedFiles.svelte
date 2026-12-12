<script lang="ts">
  import { tick } from 'svelte';
  import { ChevronDown, File, FilePlus, FileMinus, FilePenLine, FileSymlink, Folder, Search, Rows2, Files, AlignLeft } from '@lucide/svelte';
  import type { ChangeHistoryFile } from '@pimote/shared';
  import type { ChangeHistoryReview } from './review.svelte.js';
  import PatchContent from './PatchContent.svelte';

  let {
    review,
    mode = 'split',
    beforeLabel = 'Before',
    afterLabel = 'After',
    rangeLabel = '',
    query = $bindable(''),
    compact = false,
    onShowTranscript = () => {},
  }: {
    review: ChangeHistoryReview;
    mode?: 'split' | 'unified';
    beforeLabel?: string;
    afterLabel?: string;
    rangeLabel?: string;
    query?: string;
    compact?: boolean;
    onShowTranscript?: (pointId: number) => void;
  } = $props();
  const id = $props.id();
  const fileOptions = $derived(
    review.state.comparison?.repositories.flatMap((repo) =>
      repo.kind === 'available' ? repo.files.map((file) => ({ repoId: repo.checkoutId, file, value: JSON.stringify([repo.checkoutId, file.key]) })) : [],
    ) ?? [],
  );
  const selectedIndex = $derived(fileOptions.findIndex((option) => option.repoId === review.state.selectedFile?.repoId && option.file.key === review.state.selectedFile.fileKey));

  async function selectFromPicker(event: Event): Promise<void> {
    if (!(event.currentTarget instanceof HTMLSelectElement)) return;
    const value = event.currentTarget.value;
    const option = fileOptions.find((item) => item.value === value);
    if (!option) return;
    review.setSummaryPane('patch');
    await review.selectFile(option.repoId, option.file.key);
  }

  function tabKeydown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const pane = event.key === 'Home' ? 'patch' : event.key === 'End' ? 'files' : review.state.summaryPane === 'patch' ? 'files' : 'patch';
    review.setSummaryPane(pane);
    workspace?.querySelector<HTMLElement>(`[role="tab"][data-pane="${pane}"]`)?.focus();
  }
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

  let workspace: HTMLDivElement | undefined = $state();
  let patchPane: HTMLElement | undefined = $state();
  const focusRequest = { version: 0 };
  const endpoint = $derived(review.state.history?.points.find((point) => point.id === review.state.to));
  const selected = $derived(
    review.state.comparison?.repositories.flatMap((repo) =>
      repo.kind === 'available' ? repo.files.filter((file) => repo.checkoutId === review.state.selectedFile?.repoId && file.key === review.state.selectedFile.fileKey) : [],
    )[0],
  );

  async function chooseFile(repoId: string, file: ChangeHistoryFile): Promise<void> {
    const version = ++focusRequest.version;
    review.setSummaryPane('patch');
    await review.selectFile(repoId, file.key);
    await tick();
    if (version === focusRequest.version && review.state.summaryPane === 'patch' && compact) patchPane?.focus({ preventScroll: true });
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
        onclick={() => void chooseFile(repoId, file)}
        onkeydown={treeKeydown}
      >
        {#if compact}<File class="size-4 shrink-0" aria-hidden="true" />{:else}
          <span class="change-icon" data-status={file.status} title={file.status} aria-hidden="true">
            {#if file.status === 'added'}<FilePlus class="size-3.5" />{:else if file.status === 'deleted'}<FileMinus
                class="size-3.5"
              />{:else if file.status === 'renamed'}<FileSymlink class="size-3.5" />{:else}<FilePenLine class="size-3.5" />{/if}
          </span>
        {/if}
        <span class="file-name">{file.path.split('/').at(-1)}</span>
        <span class="status" class:sr-only={!compact} title={file.status}><span class="sr-only">{file.oldPath ? `Renamed from ${file.oldPath} · ` : ''}</span>{file.status}</span>
        <span class="text-status-connected">+{file.added ?? '?'}</span>
        <span class="text-destructive">−{file.removed ?? '?'}</span>
      </button>
    </li>
  {/each}
{/snippet}

<div class="workspace" data-pane={review.state.summaryPane} bind:this={workspace}>
  {#if compact}
    <label class="mobile-file-picker">
      <File class="size-4 shrink-0" aria-hidden="true" />
      <span class="picker-path" title={selected?.path}>{selected?.path ?? 'No changed file'}</span>
      {#if selected}<span class="picker-counts">
          <span class="text-status-connected">+{selected.added ?? '?'}</span> <span class="text-destructive">−{selected.removed ?? '?'}</span>
        </span>{/if}
      <span class="file-position">{selectedIndex < 0 ? '0 files' : `File ${selectedIndex + 1} of ${fileCount}${partialCount ? ' known' : ''}`}</span>
      <ChevronDown class="size-3.5 shrink-0" aria-hidden="true" />
      <select
        aria-label="Select changed file"
        data-review-focus="file-picker"
        value={fileOptions[selectedIndex]?.value ?? ''}
        disabled={!fileOptions.length}
        onchange={(event) => void selectFromPicker(event)}
      >
        {#if !fileOptions.length}<option value="">No changed file</option>{/if}
        {#each fileOptions as option (option.value)}<option value={option.value}>
            {review.state.repoIds.length > 1 ? `${checkoutLabel(option.repoId)} / ` : ''}{option.file.path}
          </option>{/each}
      </select>
    </label>
    <div class="mobile-tabs">
      <div role="tablist" aria-label="Review view">
        <button
          type="button"
          role="tab"
          id={`${id}-patch-tab`}
          aria-controls={`${id}-patch`}
          aria-selected={review.state.summaryPane === 'patch'}
          tabindex={review.state.summaryPane === 'patch' ? 0 : -1}
          data-pane="patch"
          data-review-focus="diff-tab"
          onclick={() => review.setSummaryPane('patch')}
          onkeydown={tabKeydown}
        >
          <Rows2 class="size-3.5" aria-hidden="true" /> Unified diff
        </button>
        <button
          type="button"
          role="tab"
          id={`${id}-files-tab`}
          aria-controls={`${id}-files`}
          aria-selected={review.state.summaryPane === 'files'}
          tabindex={review.state.summaryPane === 'files' ? 0 : -1}
          data-pane="files"
          data-review-focus="files-tab"
          onclick={() => review.setSummaryPane('files')}
          onkeydown={tabKeydown}
        >
          <Files class="size-3.5" aria-hidden="true" /> Files ({fileCount}{partialCount ? ' known' : ''})
        </button>
      </div>
      <button
        type="button"
        class="transcript-link"
        data-review-focus="transcript-tab"
        disabled={endpoint?.anchor.kind !== 'available'}
        onclick={() => {
          if (endpoint?.anchor.kind === 'available') onShowTranscript(endpoint.id);
        }}
      >
        <AlignLeft class="size-3.5" aria-hidden="true" /> Transcript
      </button>
    </div>
  {/if}
  <section
    class="tree-pane"
    id={`${id}-files`}
    role={compact ? 'tabpanel' : undefined}
    aria-labelledby={compact ? `${id}-files-tab` : undefined}
    aria-label="Changed files"
    hidden={compact && review.state.summaryPane !== 'files'}
  >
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
            {@const repoTree = repoTrees.get(repo.checkoutId)}
            {#if repoTree && repoTree.filteredCount > 0}<ul>{@render tree(repoTree.root, repo.checkoutId)}</ul>{:else}<p class="notice">No matching files.</p>{/if}
          {/if}
        </section>
      {/each}
    {/if}
  </section>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard readers can focus the patch.) -->
  <section
    class="patch-pane"
    bind:this={patchPane}
    id={`${id}-patch`}
    role={compact ? 'tabpanel' : undefined}
    aria-labelledby={compact ? `${id}-patch-tab` : undefined}
    aria-label="Selected patch"
    hidden={compact && review.state.summaryPane !== 'patch'}
    data-transcript-end={selected ? '' : undefined}
    data-review-focus="summary-patch"
    tabindex="0"
  >
    {#if selected}
      {#if compact}<h2 class="sr-only">{selected.path} · {rangeLabel}</h2>{:else}
        <div class="pane-heading patch-heading">
          <h2>{selected.path}</h2>
          <span class="patch-status text-muted-foreground">{selected.status}</span>
          <span class="file-counts"><span class="text-status-connected">+{selected.added ?? '?'}</span> <span class="text-destructive">−{selected.removed ?? '?'}</span></span>
          {#if endpoint?.anchor.kind === 'available'}
            <button type="button" aria-label="Patch options" aria-haspopup="menu" title="Patch options" data-transcript-options data-review-focus="patch-options">•••</button>
          {/if}
        </div>
      {/if}
      {#if selected.oldPath}<p class="notice">Renamed from {selected.oldPath}</p>{/if}
      {#if review.state.patchLoading}
        <p class="notice">Loading patch…</p>
      {:else if review.state.patch}
        <PatchContent patch={review.state.patch} file={selected} {mode} {beforeLabel} {afterLabel} scrollElement={patchPane ?? null} />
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
    overflow: hidden auto;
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
    min-height: 1.75rem;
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
    padding-block: 0.1875rem;
  }
  .change-icon {
    display: grid;
    place-items: center;
    width: 1rem;
    color: var(--muted-foreground);
  }
  .change-icon[data-status='added'] {
    color: var(--status-connected);
  }
  .change-icon[data-status='deleted'] {
    color: var(--status-error, var(--destructive));
  }
  .change-icon[data-status='modified'] {
    color: var(--status-active);
  }
  .file-row .file-name {
    grid-column: 2;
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
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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
  .mobile-file-picker,
  .mobile-tabs {
    display: none;
  }
  @media (max-width: 740px) {
    .workspace {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: auto auto minmax(0, 1fr);
      gap: 0.375rem;
      padding: 0.375rem 0.5rem;
    }
    .mobile-file-picker {
      display: grid;
      grid-template-columns: 1.25rem minmax(0, 1fr) auto auto 1rem;
      align-items: center;
      position: relative;
      gap: 0.5rem;
      min-width: 0;
      min-height: 2.75rem;
      padding: 0.4rem 0.6rem;
      border: 1px solid var(--border);
      border-radius: 0.375rem;
      background: var(--background);
    }
    .mobile-file-picker:focus-within {
      outline: 2px solid var(--ring);
    }
    .mobile-file-picker select {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      opacity: 0;
      font-size: 1rem;
      cursor: pointer;
    }
    .picker-path {
      min-width: 0;
      flex: 1;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
      font: 0.8125rem/1.4 var(--font-sans, sans-serif);
    }
    .picker-counts {
      flex: none;
      padding: 0.125rem 0.25rem;
      border: 1px solid color-mix(in srgb, var(--status-connected) 25%, transparent);
      border-radius: 0.25rem;
      background: color-mix(in srgb, var(--status-connected) 10%, transparent);
      font-size: 0.6875rem;
      font-weight: 600;
      white-space: nowrap;
    }
    .file-position {
      flex: none;
      color: var(--muted-foreground);
      font-size: 0.75rem;
      white-space: nowrap;
    }
    .mobile-tabs {
      display: flex;
      grid-row: 2;
      gap: 0.125rem;
      min-width: 0;
      background: transparent;
      border-bottom: 1px solid var(--border);
      padding: 0;
    }
    .mobile-tabs [role='tablist'] {
      display: flex;
      flex: 2;
      min-width: 0;
    }
    .mobile-tabs button {
      display: flex;
      align-items: center;
      justify-content: center;
      flex: 1;
      min-width: 0;
      gap: 0.3rem;
      min-height: 2.5rem;
      padding: 0.25rem;
      border-radius: 0;
      font-size: 0.6875rem;
      color: var(--muted-foreground);
      white-space: nowrap;
    }
    .mobile-tabs button[aria-selected='true'] {
      color: var(--status-active);
      box-shadow: inset 0 -2px 0 var(--status-active);
      font-weight: 600;
    }
    .mobile-tabs button:disabled {
      opacity: 0.45;
    }
    .mobile-tabs .transcript-link {
      flex: 1;
    }
    .workspace > section {
      grid-row: 3;
      grid-column: 1;
      min-height: 0;
      border: 1px solid var(--border);
      border-radius: 0.375rem;
    }
    .workspace[data-pane='files'] .patch-pane,
    .workspace[data-pane='patch'] .tree-pane {
      display: none;
    }
    .tree-pane {
      background: var(--background);
    }
    .file-row,
    .folder-row {
      min-height: 2.75rem;
    }
    .file-row {
      padding-block: 0.5rem;
    }
    .file-row > :global(svg) {
      grid-row: 1 / 3;
    }
    .file-row .file-name {
      grid-column: 2 / -1;
      white-space: normal;
      overflow-wrap: anywhere;
      text-overflow: clip;
    }
    .file-search input {
      font-size: 1rem;
    }
  }
</style>
