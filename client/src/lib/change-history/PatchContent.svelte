<script lang="ts">
  import { shouldAddQuote } from '#lib/quote-shortcuts.js';
  import { tick, untrack } from 'svelte';
  import { MessageSquareQuote, Quote, X } from '@lucide/svelte';
  import { createVirtualizer, type SvelteVirtualizer } from '@tanstack/svelte-virtual';
  import type { ChangeHistoryFile, ChangeHistoryPatch } from '@pimote/shared';
  import { highlightToHtml, resolveHighlightLanguageFromPath } from '#lib/code-highlight.js';
  import { formatDownloadSize } from '#lib/download-presentation.js';
  import { ScrollArea } from '#lib/components/ui/scroll-area/index.js';
  import type { ReviewFeedback } from './feedback.js';
  import { selectedLines } from './patch-draft.svelte.js';
  import { alignLines, parsePatchDocument, type PatchLine, type PatchRow } from './patch.js';

  const VIRTUALIZE_THRESHOLD = 250;
  type PatchEntry = { hunkIndex: number } & ({ kind: 'hunk' } | { kind: 'unified'; line: PatchLine } | { kind: 'split'; row: PatchRow });

  let {
    patch,
    file,
    mode = 'unified',
    beforeLabel = 'Before',
    afterLabel = 'After',
    scrollElement = null,
    inline = false,
    feedback,
  }: {
    patch: ChangeHistoryPatch;
    file?: ChangeHistoryFile;
    mode?: 'split' | 'unified';
    beforeLabel?: string;
    afterLabel?: string;
    scrollElement?: HTMLElement | null;
    inline?: boolean;
    feedback?: ReviewFeedback;
  } = $props();

  const parsed = $derived(parsePatchDocument('patch' in patch ? patch.patch : ''));
  const hunks = $derived(parsed.hunks);
  const split = $derived(mode === 'split');
  const entries = $derived.by(() => {
    const result: PatchEntry[] = [];
    for (const [hunkIndex, hunk] of hunks.entries()) {
      if (!inline || hunkIndex > 0) result.push({ kind: 'hunk', hunkIndex });
      if (split) {
        for (const row of alignLines(hunk.lines)) result.push({ kind: 'split', hunkIndex, row });
      } else {
        for (const line of hunk.lines) result.push({ kind: 'unified', hunkIndex, line });
      }
    }
    return result;
  });

  let language = $state<string | null>(null);
  $effect(() => {
    language = null;
    if (!file || !hunks.length || inline) return;
    let active = true;
    void resolveHighlightLanguageFromPath(file.path).then((result) => {
      if (active) language = result;
    });
    return () => {
      active = false;
    };
  });

  const id = $props.id();
  const canQuote = $derived(!inline && patch.kind === 'text' && feedback?.canQuote);
  const draft = $derived(feedback?.draft);
  const pending = $derived(draft?.selection?.replacing === feedback?.replacing?.title ? draft?.selection : undefined);
  const selection = $derived(canQuote && pending?.key === feedback?.selectionKey ? pending : undefined);
  const lines = $derived(selection ? selectedLines(hunks[selection.hunkIndex].lines, selection) : []);
  const selected = $derived(new Set(lines));
  let editor = $state<HTMLTextAreaElement>();
  let opener: HTMLElement | undefined;

  function showEditor(entry: PatchEntry): boolean {
    if (!selection || entry.hunkIndex !== selection.hunkIndex) return false;
    if (selection.head === undefined) return entry.kind === 'hunk';
    const head = hunks[entry.hunkIndex].lines[selection.head];
    if (entry.kind === 'split') return entry.row.before === head || entry.row.after === head;
    return entry.kind === 'unified' && entry.line === head;
  }

  async function quote(event: MouseEvent, hunkIndex: number, line?: PatchLine): Promise<void> {
    if (!feedback || !canQuote) return;
    opener = event.currentTarget as HTMLElement;
    const focus = event.detail === 0 || !window.matchMedia?.('(pointer: coarse)').matches;
    feedback.draft.select(feedback, file?.path.split('/').at(-1) ?? 'Changes', hunkIndex, hunks[hunkIndex].lines, line);
    await tick();
    if (focus) editor?.focus({ preventScroll: true });
    editor?.form?.scrollIntoView?.({ block: 'nearest' });
  }

  function clearQuote(): void {
    draft?.clear();
    if (opener?.isConnected) opener.focus({ preventScroll: true });
    else resolvedScrollElement?.focus({ preventScroll: true });
    opener = undefined;
  }

  function addToReply(): void {
    if (!feedback || !draft || !selection || !lines.length || !draft.comment.trim()) return;
    draft.error = feedback.add(lines, draft.comment);
    if (!draft.error) clearQuote();
  }

  function editorKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === 'Escape') clearQuote();
    else if (shouldAddQuote(event)) addToReply();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  const shouldVirtualize = $derived(entries.length > VIRTUALIZE_THRESHOLD);
  let tableEl = $state<HTMLTableElement | null>(null);
  let scrollMargin = $state(0);
  const resolvedScrollElement = $derived(scrollElement ?? tableEl?.closest<HTMLElement>('.patch-pane') ?? null);

  const virtualizer = createVirtualizer<HTMLElement, HTMLElement>({
    count: 0,
    getScrollElement: () => null,
    estimateSize: () => (inline ? 20 : 25),
    overscan: 24,
    initialRect: { width: 800, height: 600 },
    measureElement: (element) => element.getBoundingClientRect().height || 20,
  });

  $effect(() => {
    const count = shouldVirtualize ? entries.length : 0;
    const scroller = shouldVirtualize ? resolvedScrollElement : null;
    const margin = shouldVirtualize ? scrollMargin : 0;
    untrack(() => {
      $virtualizer.setOptions({ count, getScrollElement: () => scroller, scrollMargin: margin });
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

  const virtualItems = $derived(shouldVirtualize ? $virtualizer.getVirtualItems().filter((item) => entries[item.index] !== undefined) : []);
  const virtualPaddingTop = $derived(virtualItems.length > 0 ? Math.max(0, virtualItems[0].start - scrollMargin) : 0);
  const virtualPaddingBottom = $derived(virtualItems.length > 0 ? Math.max(0, $virtualizer.getTotalSize() - (virtualItems[virtualItems.length - 1].end - scrollMargin)) : 0);
  const visible = $derived(shouldVirtualize ? virtualItems.map((item) => item.index) : [...entries.keys()]);

  function measureRow(node: HTMLElement, instance: SvelteVirtualizer<HTMLElement, HTMLElement> | null) {
    instance?.measureElement(node);
    return {
      update(next: typeof instance) {
        next?.measureElement(node);
      },
      destroy() {
        instance?.measureElement(null);
      },
    };
  }
</script>

{#snippet note()}
  {#if draft && pending}
    <form
      class="note"
      onsubmit={(event) => {
        event.preventDefault();
        addToReply();
      }}
    >
      <header>
        <MessageSquareQuote size={15} aria-hidden="true" />
        <strong id="{id}-selection">{pending.title}</strong>
        <span>Draft</span>
        <button type="button" aria-label="Cancel quote" title="Cancel quote" onclick={clearQuote}><X size={16} aria-hidden="true" /></button>
      </header>
      <textarea
        bind:this={editor}
        bind:value={draft.comment}
        rows="2"
        maxlength="8192"
        aria-label="Feedback on quoted lines"
        aria-describedby="{id}-selection {id}-hint"
        placeholder="What should the agent change?"
        oninput={() => {
          if (draft) draft.error = undefined;
        }}
        onkeydown={editorKeydown}></textarea>
      <footer>
        <div id="{id}-hint">
          {#if !selection}
            <span role="status">Diff changed. Select lines on the latest diff to use this note.</span>
          {:else}
            {#if draft.error}<span role="alert">{draft.error}</span>
            {:else if selection.head === undefined}<span>Whole hunk selected</span>
            {:else}<span class="max-[740px]:hidden">Select another line number to extend the quote</span><span class="min-[741px]:hidden">Tap another number to extend</span>{/if}
          {/if}
        </div>
        {#if selection}
          <button type="submit" disabled={!draft.comment.trim()}>{feedback?.replacing ? 'Update reply' : 'Add to reply'}</button>
        {/if}
      </footer>
    </form>
  {/if}
{/snippet}

{#snippet lineNumbers(line: PatchLine, side: 'before' | 'after' | 'both')}
  {#if side !== 'after'}<span class="before-line" aria-label={line.beforeLine == null ? undefined : `Before line ${line.beforeLine}`}>{line.beforeLine ?? ''}</span>{/if}
  {#if side !== 'before'}<span class="after-line" aria-label={line.afterLine == null ? undefined : `After line ${line.afterLine}`}>{line.afterLine ?? ''}</span>{/if}
{/snippet}

{#snippet cell(hunkIndex: number, line: PatchLine | null, side: 'before' | 'after' | 'both')}
  {@const change = line?.kind ?? 'empty'}
  {@const picked = line !== null && selected.has(line)}
  <td class="number {change}" class:picked class:divider={side === 'after'} colspan={side === 'both' ? 2 : 1}>
    {#if line && canQuote}
      {@const old = side === 'before' || line.kind === 'deletion'}
      {@const label = old ? `Quote old line ${line.beforeLine}` : `Quote line ${line.afterLine}`}
      <button type="button" aria-label={label} title={label} aria-pressed={picked} onclick={(event) => void quote(event, hunkIndex, line)}>
        {@render lineNumbers(line, side)}
      </button>
    {:else if line}
      {@render lineNumbers(line, side)}
    {/if}
  </td>
  <td class="marker {change}" class:picked aria-hidden="true">{change === 'addition' ? '+' : change === 'deletion' ? '−' : ''}</td>
  <td class="source {change}" class:picked>
    {#if line}
      <code class:hljs-addition={inline && change === 'addition'} class:hljs-deletion={inline && change === 'deletion'}>
        {#if language && line.text.length <= 2000}
          <!-- eslint-disable-next-line svelte/no-at-html-tags -- highlightToHtml escapes source, including its fallback -->
          {@html highlightToHtml(line.text, language)}
        {:else}{line.text}{/if}
      </code>
      {#if line.noNewline}<span class="no-newline">No newline at end of file</span>{/if}
    {/if}
  </td>
{/snippet}

{#if pending && !selection && draft?.comment}{@render note()}{/if}
{#if file && !hunks.length && (file.beforeSize != null || file.afterSize != null)}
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
  {#if parsed.modes.length}
    <p class="notice modes">
      <span>File modes:</span>{#each parsed.modes as fileMode, index (index)}<code>{fileMode}</code>{/each}
    </p>
  {/if}
  {#if hunks.length === 0}
    <p class="notice">No text hunks in this patch.</p>
  {:else}
    <ScrollArea
      orientation="horizontal"
      class="min-[741px]:[--scroll-area-horizontal-track:0px]"
      viewportProps={{ class: 'patch-scroll', role: 'region', 'aria-label': 'Patch hunks', 'data-review-focus': 'patch-hunks' }}
    >
      <table class="patch" class:inline class:split bind:this={tableEl} aria-label={split ? 'Side-by-side diff' : 'Unified diff'}>
        {#if split && !inline}
          <thead>
            <tr>
              <th class="snapshot" colspan="3">{beforeLabel}</th>
              <th class="snapshot divider" colspan="3">{afterLabel}</th>
            </tr>
          </thead>
        {/if}
        <tbody>
          {#if virtualPaddingTop > 0}
            <tr class="virtual-spacer" aria-hidden="true">
              <td colspan={split ? 6 : 4} style:height={`${virtualPaddingTop}px`}></td>
            </tr>
          {/if}
          {#each visible as index (index)}
            {@const entry = entries[index]}
            <tr data-index={index} use:measureRow={shouldVirtualize ? $virtualizer : null}>
              {#if entry.kind === 'hunk'}
                {@const hunk = hunks[entry.hunkIndex]}
                <th class="hunk" colspan={split ? 6 : 4}>
                  {#if entry.hunkIndex > 0}<span aria-label="Unshown lines between hunks">⋯</span>{/if}
                  {#if !inline}<span>{hunk.header}</span>{/if}
                  {#if canQuote && hunk.lines.length}
                    <button type="button" onclick={(event) => void quote(event, entry.hunkIndex)}><Quote size={14} aria-hidden="true" />Quote hunk</button>
                  {/if}
                </th>
              {:else if entry.kind === 'split'}
                {@render cell(entry.hunkIndex, entry.row.before, 'before')}
                {@render cell(entry.hunkIndex, entry.row.after, 'after')}
              {:else}
                {@render cell(entry.hunkIndex, entry.line, 'both')}
              {/if}
              {#if showEditor(entry)}<td class="editor" colspan={split ? 6 : 4}>{@render note()}</td>{/if}
            </tr>
          {/each}
          {#if virtualPaddingBottom > 0}
            <tr class="virtual-spacer" aria-hidden="true">
              <td colspan={split ? 6 : 4} style:height={`${virtualPaddingBottom}px`}></td>
            </tr>
          {/if}
        </tbody>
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
    display: block;
    width: 100%;
    margin: 0;
    border-spacing: 0;
    color: var(--pimote-editor-foreground, var(--foreground));
    background: var(--pimote-editor-background, var(--background));
    font: 0.8125rem/1.5625rem var(--font-mono, monospace);
    tab-size: 4;
    --gutter: 3.25rem;
    --marker: 1.25rem;
  }
  .patch.inline {
    font-size: 0.875em;
    line-height: 1.5;
  }
  thead,
  tbody {
    display: block;
  }
  tr {
    display: grid;
    grid-template-columns: calc(2 * var(--gutter)) var(--marker) minmax(0, 1fr);
  }
  .split tr {
    grid-template-columns: repeat(2, var(--gutter) var(--marker) minmax(0, 1fr));
  }
  td,
  th {
    padding: 0;
  }
  .snapshot {
    grid-column: span 3;
    padding: 0.375rem 0.75rem;
    background: var(--muted);
    font: 500 0.6875rem/1.5 var(--font-sans, sans-serif);
    text-align: left;
    overflow-wrap: anywhere;
  }
  .divider {
    border-left: 1px solid var(--border);
  }
  .editor,
  .hunk,
  .virtual-spacer td {
    grid-column: 1 / -1;
  }
  .hunk {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.125rem 0.75rem;
    background: var(--muted);
    color: var(--muted-foreground);
    font-size: 0.75rem;
    font-weight: normal;
    text-align: left;
    overflow-wrap: anywhere;
  }
  button {
    cursor: pointer;
    touch-action: manipulation;
  }
  button:focus-visible {
    outline: 2px solid var(--link);
    outline-offset: -2px;
  }
  .hunk button,
  .note button {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    gap: 0.375rem;
    margin-left: auto;
    min-height: 2rem;
    border-radius: 0.375rem;
    padding: 0 0.5rem;
    color: var(--link);
    font: 500 0.75rem/1.5 var(--font-sans, sans-serif);
  }
  .hunk button:hover,
  .note header button:hover,
  .number button:hover {
    background: color-mix(in srgb, var(--link) 13%, transparent);
    color: var(--link);
  }
  .number,
  .marker {
    color: var(--muted-foreground);
    user-select: none;
    font-size: 0.75rem;
  }
  .number,
  .number button {
    display: flex;
    width: 100%;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .number span {
    flex: 1 1 0;
    min-width: 0;
    padding-inline: 0.25rem;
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
  .number.addition,
  .marker.addition {
    color: var(--pimote-editor-markup-inserted, var(--foreground));
  }
  .deletion {
    background: var(--pimote-editor-diff-deletion-background, var(--muted));
  }
  .number.deletion,
  .marker.deletion {
    color: var(--pimote-editor-markup-deleted, var(--foreground));
  }
  .inline .addition,
  .inline .deletion,
  .inline .hunk {
    background: transparent;
  }
  .empty {
    background: color-mix(in srgb, var(--pimote-editor-foreground, var(--foreground)) 4%, var(--pimote-editor-background, var(--background)));
  }
  .picked {
    box-shadow: inset 0 0 0 100vmax color-mix(in srgb, var(--link) 9%, transparent);
  }
  .number.picked {
    background: color-mix(in srgb, var(--link) 16%, var(--background));
    color: var(--link);
    box-shadow: inset 3px 0 var(--link);
  }
  .no-newline {
    display: block;
    color: var(--muted-foreground);
    font-size: 0.6875rem;
    font-style: italic;
  }
  .note {
    margin: 0.5rem 0.75rem;
    max-width: 48rem;
    border: 1px solid color-mix(in srgb, var(--link) 55%, var(--border));
    border-radius: var(--radius);
    overflow: hidden;
    color: var(--muted-foreground);
    background: var(--background);
    font: 0.75rem/1.4 var(--font-sans, sans-serif);
  }
  .note:focus-within {
    border-color: var(--link);
  }
  .note header,
  .note footer {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.375rem 0.625rem;
  }
  .note header {
    padding-block: 0.125rem;
    color: var(--link);
    background: color-mix(in srgb, var(--link) 6%, var(--background));
  }
  .note strong {
    margin-right: auto;
    overflow-wrap: anywhere;
    font-weight: 600;
  }
  .note header span,
  .note header button {
    color: var(--muted-foreground);
    margin-left: 0;
  }
  .note textarea {
    display: block;
    width: 100%;
    padding: 0.5rem 0.75rem;
    resize: vertical;
    color: var(--foreground);
    font-size: 0.875rem;
    outline: none;
  }
  .note footer button {
    color: var(--primary-foreground);
    background: var(--primary);
    padding-inline: 0.75rem;
  }
  .note footer button:disabled {
    cursor: default;
    opacity: 0.5;
  }
  [role='alert'] {
    color: var(--destructive);
  }
  @media (max-width: 740px) {
    .patch {
      --gutter: 2.75rem;
      --marker: 0.875rem;
      font-size: 0.75rem;
    }
    .patch:not(.split) tr {
      grid-template-columns: var(--gutter) var(--marker) minmax(0, 1fr);
    }
    .patch:not(.split) .number:not(.deletion) .before-line,
    .patch:not(.split) .deletion .after-line {
      display: none;
    }
    .number,
    .marker,
    .hunk {
      font-size: 0.6875rem;
    }
    .source {
      padding-right: 0.375rem;
    }
    .hunk {
      padding-inline: 0.5rem;
    }
    .note {
      margin-inline: 0.5rem;
      font-size: 0.6875rem;
    }
    .note textarea {
      font-size: 1rem;
    }
    .note footer button {
      min-height: 2.25rem;
    }
  }
</style>
