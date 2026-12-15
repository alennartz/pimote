<script lang="ts">
  import { untrack } from 'svelte';
  import { createVirtualizer, type SvelteVirtualizer } from '@tanstack/svelte-virtual';
  import type { ChangeHistoryFile, ChangeHistoryPatch } from '@pimote/shared';
  import { formatDownloadSize } from '#lib/download-presentation.js';
  import { ScrollArea } from '#lib/components/ui/scroll-area/index.js';
  import { alignLines, parsePatchDocument, type PatchLine, type PatchRow } from './patch.js';

  const VIRTUALIZE_THRESHOLD = 250;

  type FlatPatchEntry = { kind: 'hunk'; hunkIndex: number; header: string } | { kind: 'unified'; line: PatchLine } | { kind: 'split'; row: PatchRow };

  let {
    patch,
    file,
    mode = 'unified',
    beforeLabel = 'Before',
    afterLabel = 'After',
    scrollElement = null,
    inline = false,
  }: {
    patch: ChangeHistoryPatch;
    file?: ChangeHistoryFile;
    mode?: 'split' | 'unified';
    beforeLabel?: string;
    afterLabel?: string;
    scrollElement?: HTMLElement | null;
    inline?: boolean;
  } = $props();

  const parsed = $derived(parsePatchDocument('patch' in patch ? patch.patch : ''));
  const hunks = $derived(parsed.hunks);
  const modes = $derived(parsed.modes);
  // Compute side-by-side alignment only when split mode is active.
  const splitRowsByHunk = $derived(mode === 'split' ? hunks.map((hunk) => alignLines(hunk.lines)) : null);
  const totalRowCount = $derived.by(() => {
    let count = hunks.length;
    if (splitRowsByHunk) {
      for (const rows of splitRowsByHunk) count += rows.length;
    } else {
      for (const hunk of hunks) count += hunk.lines.length;
    }
    return count;
  });
  const shouldVirtualize = $derived(totalRowCount > VIRTUALIZE_THRESHOLD);
  const flatEntries = $derived.by<Array<FlatPatchEntry>>(() => {
    if (!shouldVirtualize) return [];
    const entries: Array<FlatPatchEntry> = [];
    for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
      const hunk = hunks[hunkIndex];
      if (!inline || hunkIndex > 0) entries.push({ kind: 'hunk', hunkIndex, header: hunk.header });
      if (splitRowsByHunk) {
        for (const row of splitRowsByHunk[hunkIndex]) {
          entries.push({ kind: 'split', row });
        }
      } else {
        for (const line of hunk.lines) {
          entries.push({ kind: 'unified', line });
        }
      }
    }
    return entries;
  });

  let tableEl = $state<HTMLTableElement | null>(null);
  let scrollMargin = $state(0);

  const resolvedScrollElement = $derived(scrollElement ?? tableEl?.closest<HTMLElement>('.patch-pane') ?? null);

  const virtualizer = createVirtualizer<HTMLElement, HTMLElement>({
    count: 0,
    getScrollElement: () => null,
    estimateSize: () => 20,
    overscan: 24,
    initialRect: { width: 800, height: 600 },
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : 20;
    },
  });

  $effect(() => {
    const active = shouldVirtualize;
    const count = active ? flatEntries.length : 0;
    const scroller = active ? resolvedScrollElement : null;
    const margin = active ? scrollMargin : 0;
    untrack(() => {
      $virtualizer.setOptions({
        count,
        getScrollElement: () => scroller,
        scrollMargin: margin,
      });
    });
  });

  $effect(() => {
    const table = tableEl;
    const scroller = resolvedScrollElement;
    if (!shouldVirtualize || !table || !scroller) {
      scrollMargin = 0;
      return;
    }
    const updateOffset = () => {
      scrollMargin = Math.max(0, table.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop + scroller.scrollTop);
    };
    updateOffset();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateOffset);
    observer.observe(table);
    observer.observe(scroller);
    return () => observer.disconnect();
  });

  const virtualItems = $derived(shouldVirtualize ? $virtualizer.getVirtualItems().filter((item) => flatEntries[item.index] !== undefined) : []);
  const virtualPaddingTop = $derived(virtualItems.length > 0 ? Math.max(0, virtualItems[0].start - scrollMargin) : 0);
  const virtualPaddingBottom = $derived(virtualItems.length > 0 ? Math.max(0, $virtualizer.getTotalSize() - (virtualItems[virtualItems.length - 1].end - scrollMargin)) : 0);

  function measureVirtualCell(node: HTMLElement, instance: SvelteVirtualizer<HTMLElement, HTMLElement>) {
    instance.measureElement(node);
    return {
      destroy: () => {
        instance.measureElement(null);
      },
    };
  }
</script>

{#snippet source(line: PatchLine | null)}
  {#if line}
    <code class:hljs-addition={inline && line.kind === 'addition'} class:hljs-deletion={inline && line.kind === 'deletion'}>{line.text}</code>
    {#if line.noNewline}<span class="no-newline">No newline at end of file</span>{/if}
  {/if}
{/snippet}

{#if file && (file.beforeSize != null || file.afterSize != null)}
  <p class="notice sizes">
    Before: {file.beforeSize == null ? 'unknown' : formatDownloadSize(file.beforeSize)} · After: {file.afterSize == null ? 'unknown' : formatDownloadSize(file.afterSize)}
  </p>
{/if}
{#if patch.kind === 'binary'}
  <p class="notice">Binary file. Text patch unavailable.</p>
{:else if patch.kind === 'omitted'}
  <p class="notice">File contents were omitted from this recording.</p>
{:else if patch.kind === 'unavailable'}
  <p class="notice">Patch unavailable for this capture.</p>
{:else}
  {#if patch.kind === 'preview'}<p class="notice">Preview only. The patch exceeds the display limit.</p>{/if}
  {#if modes.length}
    <p class="notice modes">
      <span>File modes:</span>{#each modes as fileMode, index (index)}<code>{fileMode}</code>{/each}
    </p>
  {/if}
  {#if hunks.length === 0}
    <p class="notice">No text hunks in this patch.</p>
  {:else}
    {#if !inline}<p class="notice scope">Changed hunks only. Lines outside these hunks are not shown.</p>{/if}
    <ScrollArea
      orientation="horizontal"
      class="min-[741px]:[--scroll-area-horizontal-track:0px]"
      viewportProps={{ class: 'patch-scroll', role: 'region', 'aria-label': 'Patch hunks', 'data-review-focus': 'patch-hunks' }}
    >
      <table class="patch" class:inline class:split={mode === 'split'} bind:this={tableEl} aria-label={mode === 'split' ? 'Side-by-side diff' : 'Unified diff'}>
        {#if !inline}<thead>
            <tr>
              {#if mode === 'split'}
                <th class="snapshot before-heading" colspan="3">{beforeLabel}</th>
                <th class="snapshot after-heading" colspan="3">{afterLabel}</th>
              {:else}
                <th class="snapshot unified-heading" colspan="4">
                  <span>Before: {beforeLabel}</span><span class="snapshot-arrow" aria-hidden="true"> → </span><span>After: {afterLabel}</span>
                </th>
              {/if}
            </tr>
          </thead>{/if}
        {#if shouldVirtualize}
          <tbody>
            {#if virtualPaddingTop > 0}
              <tr class="virtual-spacer" aria-hidden="true">
                <td class="virtual-spacer-cell" colspan={mode === 'split' ? 6 : 4} style:height={`${virtualPaddingTop}px`}></td>
              </tr>
            {/if}
            {#each virtualItems as item (item.index)}
              {@const entry = flatEntries[item.index]}
              {#if entry.kind === 'hunk'}
                <tr>
                  <th class="hunk" colspan={mode === 'split' ? 6 : 4} scope="rowgroup" data-index={item.index} use:measureVirtualCell={$virtualizer}>
                    {#if entry.hunkIndex > 0}<span class="gap" aria-label="Unshown lines between hunks">⋯ </span>{/if}{inline ? '' : entry.header}
                  </th>
                </tr>
              {:else if entry.kind === 'split'}
                {@const row = entry.row}
                <tr>
                  <td
                    class="number"
                    class:deletion={row.before?.kind === 'deletion'}
                    class:empty={!row.before}
                    aria-label={row.before ? `Before line ${row.before.beforeLine}` : undefined}
                  >
                    {row.before?.beforeLine ?? ''}
                  </td>
                  <td class="marker" class:deletion={row.before?.kind === 'deletion'} class:empty={!row.before} aria-hidden="true">{row.before?.kind === 'deletion' ? '−' : ''}</td>
                  <td class="source" class:deletion={row.before?.kind === 'deletion'} class:empty={!row.before}>{@render source(row.before)}</td>
                  <td
                    class="number after-number"
                    class:addition={row.after?.kind === 'addition'}
                    class:empty={!row.after}
                    aria-label={row.after ? `After line ${row.after.afterLine}` : undefined}
                  >
                    {row.after?.afterLine ?? ''}
                  </td>
                  <td class="marker" class:addition={row.after?.kind === 'addition'} class:empty={!row.after} aria-hidden="true">{row.after?.kind === 'addition' ? '+' : ''}</td>
                  <td class="source" class:addition={row.after?.kind === 'addition'} class:empty={!row.after} data-index={item.index} use:measureVirtualCell={$virtualizer}>
                    {@render source(row.after)}
                  </td>
                </tr>
              {:else}
                {@const line = entry.line}
                <tr>
                  <td
                    class="number before-line"
                    class:addition={line.kind === 'addition'}
                    class:deletion={line.kind === 'deletion'}
                    aria-label={line.beforeLine == null ? undefined : `Before line ${line.beforeLine}`}
                  >
                    {line.beforeLine ?? ''}
                  </td>
                  <td
                    class="number after-line"
                    class:addition={line.kind === 'addition'}
                    class:deletion={line.kind === 'deletion'}
                    aria-label={line.afterLine == null ? undefined : `After line ${line.afterLine}`}
                  >
                    {line.afterLine ?? ''}
                  </td>
                  <td class="marker" class:addition={line.kind === 'addition'} class:deletion={line.kind === 'deletion'} aria-hidden="true">
                    {line.kind === 'addition' ? '+' : line.kind === 'deletion' ? '−' : ''}
                  </td>
                  <td
                    class="source"
                    class:addition={line.kind === 'addition'}
                    class:deletion={line.kind === 'deletion'}
                    data-index={item.index}
                    use:measureVirtualCell={$virtualizer}
                  >
                    {@render source(line)}
                  </td>
                </tr>
              {/if}
            {/each}
            {#if virtualPaddingBottom > 0}
              <tr class="virtual-spacer" aria-hidden="true">
                <td class="virtual-spacer-cell" colspan={mode === 'split' ? 6 : 4} style:height={`${virtualPaddingBottom}px`}></td>
              </tr>
            {/if}
          </tbody>
        {:else}
          {#each hunks as hunk, index (index)}
            <tbody>
              {#if !inline || index > 0}<tr>
                  <th class="hunk" colspan={mode === 'split' ? 6 : 4} scope="rowgroup">
                    {#if index > 0}<span class="gap" aria-label="Unshown lines between hunks">⋯ </span>{/if}{inline ? '' : hunk.header}
                  </th>
                </tr>{/if}
              {#if splitRowsByHunk}
                {#each splitRowsByHunk[index] as row, rowIndex (rowIndex)}
                  <tr>
                    <td
                      class="number"
                      class:deletion={row.before?.kind === 'deletion'}
                      class:empty={!row.before}
                      aria-label={row.before ? `Before line ${row.before.beforeLine}` : undefined}
                    >
                      {row.before?.beforeLine ?? ''}
                    </td>
                    <td class="marker" class:deletion={row.before?.kind === 'deletion'} class:empty={!row.before} aria-hidden="true">
                      {row.before?.kind === 'deletion' ? '−' : ''}
                    </td>
                    <td class="source" class:deletion={row.before?.kind === 'deletion'} class:empty={!row.before}>{@render source(row.before)}</td>
                    <td
                      class="number after-number"
                      class:addition={row.after?.kind === 'addition'}
                      class:empty={!row.after}
                      aria-label={row.after ? `After line ${row.after.afterLine}` : undefined}
                    >
                      {row.after?.afterLine ?? ''}
                    </td>
                    <td class="marker" class:addition={row.after?.kind === 'addition'} class:empty={!row.after} aria-hidden="true">{row.after?.kind === 'addition' ? '+' : ''}</td>
                    <td class="source" class:addition={row.after?.kind === 'addition'} class:empty={!row.after}>{@render source(row.after)}</td>
                  </tr>
                {/each}
              {:else}
                {#each hunk.lines as line, lineIndex (lineIndex)}
                  <tr>
                    <td
                      class="number before-line"
                      class:addition={line.kind === 'addition'}
                      class:deletion={line.kind === 'deletion'}
                      aria-label={line.beforeLine == null ? undefined : `Before line ${line.beforeLine}`}
                    >
                      {line.beforeLine ?? ''}
                    </td>
                    <td
                      class="number after-line"
                      class:addition={line.kind === 'addition'}
                      class:deletion={line.kind === 'deletion'}
                      aria-label={line.afterLine == null ? undefined : `After line ${line.afterLine}`}
                    >
                      {line.afterLine ?? ''}
                    </td>
                    <td class="marker" class:addition={line.kind === 'addition'} class:deletion={line.kind === 'deletion'} aria-hidden="true">
                      {line.kind === 'addition' ? '+' : line.kind === 'deletion' ? '−' : ''}
                    </td>
                    <td class="source" class:addition={line.kind === 'addition'} class:deletion={line.kind === 'deletion'}>{@render source(line)}</td>
                  </tr>
                {/each}
              {/if}
            </tbody>
          {/each}
        {/if}
      </table>
    </ScrollArea>
  {/if}
{/if}

<style>
  .notice {
    margin: 0;
    padding: 0.625rem 0.75rem;
    color: var(--muted-foreground);
    font-size: 0.75rem;
  }
  .sizes {
    font-variant-numeric: tabular-nums;
  }
  .scope {
    padding-block: 0.375rem;
    font-size: 0.6875rem;
  }
  .modes {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.25rem 0.75rem;
  }
  .modes code {
    font: inherit;
    font-family: var(--font-mono, monospace);
  }
  .patch {
    display: grid;
    grid-template-columns: 3.25rem 3.25rem 1.125rem minmax(0, 1fr);
    width: 100%;
    margin: 0;
    border-spacing: 0;
    color: var(--pimote-editor-foreground, var(--foreground));
    background: var(--pimote-editor-background, var(--background));
    font: 0.75rem/1.65 var(--font-mono, monospace);
    tab-size: 4;
  }
  .patch.inline {
    font-size: 0.875em;
    line-height: 1.5;
    --row-added: var(--pimote-editor-background, var(--background));
    --row-deleted: var(--pimote-editor-background, var(--background));
  }
  .inline .addition,
  .inline .deletion,
  .inline .hunk {
    background: var(--pimote-editor-background, var(--background));
  }
  .patch.split {
    grid-template-columns: 3.25rem 1.125rem minmax(0, 1fr) 3.25rem 1.125rem minmax(0, 1fr);
  }
  thead,
  tbody,
  tr {
    display: contents;
  }
  .snapshot {
    padding: 0.375rem 0.75rem;
    border-block: 1px solid var(--border);
    background: var(--muted);
    color: var(--foreground);
    font: 500 0.6875rem/1.5 var(--font-sans, sans-serif);
    text-align: left;
    overflow-wrap: anywhere;
  }
  .before-heading {
    grid-column: 1 / 4;
  }
  .after-heading {
    grid-column: 4 / 7;
    border-left: 1px solid var(--border);
  }
  .unified-heading,
  .hunk,
  .virtual-spacer-cell {
    grid-column: 1 / -1;
  }
  .virtual-spacer-cell {
    padding: 0;
    border: 0;
  }
  .hunk {
    padding: 0.25rem 0.75rem;
    background: var(--muted);
    color: var(--muted-foreground);
    font-weight: normal;
    text-align: left;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .gap {
    padding-right: 0.5rem;
  }
  .number,
  .marker {
    padding: 0;
    color: var(--muted-foreground);
    user-select: none;
  }
  .number {
    padding-inline: 0.375rem;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .after-number {
    border-left: 1px solid var(--border);
  }
  .marker {
    text-align: center;
  }
  .source {
    padding: 0 0.75rem 0 0.25rem;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .source code {
    font: inherit;
  }
  .addition {
    background: var(--pimote-editor-diff-addition-background, var(--muted));
  }
  .source.addition,
  .marker.addition {
    color: var(--pimote-editor-markup-inserted, var(--foreground));
  }
  .deletion {
    background: var(--pimote-editor-diff-deletion-background, var(--muted));
  }
  .source.deletion,
  .marker.deletion {
    color: var(--pimote-editor-markup-deleted, var(--foreground));
  }
  .empty {
    background: color-mix(in srgb, var(--pimote-editor-foreground, var(--foreground)) 4%, var(--pimote-editor-background, var(--background)));
  }
  .no-newline {
    display: block;
    color: var(--muted-foreground);
    font-size: 0.6875rem;
    font-style: italic;
  }
  @media (max-width: 740px) {
    .snapshot,
    .scope {
      display: none;
    }
    .patch {
      grid-template-columns: 1.75rem 0.875rem minmax(max-content, 1fr);
      width: max-content;
      min-width: 100%;
      --row-added: color-mix(in srgb, var(--pimote-editor-diff-addition-background, var(--muted)) 65%, var(--pimote-editor-background, var(--background)));
      --row-deleted: color-mix(in srgb, var(--pimote-editor-diff-deletion-background, var(--muted)) 65%, var(--pimote-editor-background, var(--background)));
      font-size: 0.6875rem;
      line-height: 1.6;
    }
    .source {
      white-space: pre;
      overflow-wrap: normal;
    }
    .number {
      padding-inline: 0.25rem;
    }
    .patch:not(.split) .before-line {
      display: none;
    }
    .patch:not(.split) .before-line.deletion {
      display: block;
    }
    .patch:not(.split) .after-line.deletion {
      display: none;
    }
    .patch:not(.split) .number,
    .patch:not(.split) .marker {
      position: sticky;
      z-index: 1;
      background: var(--pimote-editor-background, var(--background));
    }
    .patch:not(.split) .number {
      left: 0;
    }
    .patch:not(.split) .marker {
      left: 1.75rem;
    }
    .patch:not(.split) .addition {
      background: var(--row-added);
    }
    .patch:not(.split) .deletion {
      background: var(--row-deleted);
    }
    .hunk {
      font-size: 0.625rem;
      padding: 0.2rem 0.5rem;
    }
    .unified-heading > span {
      display: block;
    }
    .unified-heading .snapshot-arrow {
      display: none;
    }
  }
</style>
