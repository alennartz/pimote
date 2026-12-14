<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { PimoteImageContent } from '@pimote/shared';
  import { extractBashCommand } from '#lib/bash-content.js';
  import { extractCodemodeCode } from '#lib/codemode-content.js';
  import { resolveHighlightLanguageFromPath } from '#lib/code-highlight.js';
  import type { EditEntry } from '#lib/edit-diff.js';
  import { createToolDraftStream } from '#lib/tool-call-rendering.js';
  import { extractWriteContent } from '#lib/write-content.js';
  import BoundedOutput from './BoundedOutput.svelte';
  import CodeBlock from './CodeBlock.svelte';
  import EditDiffBlock from './EditDiffBlock.svelte';
  import ImagePreview from './ImagePreview.svelte';

  const CODEMODE_OUTPUT_HEADER = /^Script (?:completed|failed)\nWall time \d+\.\d seconds\nOutput:\n\n?/;

  let {
    name,
    args,
    argumentText = '',
    streaming = false,
    inProgress = false,
    failed = false,
    hasCalls = false,
    result,
    data,
    images = [],
    expanded = true,
    embedded = false,
    calls,
  }: {
    name: string;
    args?: unknown;
    argumentText?: string;
    streaming?: boolean;
    inProgress?: boolean;
    failed?: boolean;
    hasCalls?: boolean;
    result?: unknown;
    data?: unknown;
    images?: ReadonlyArray<PimoteImageContent>;
    expanded?: boolean;
    embedded?: boolean;
    calls?: Snippet;
  } = $props();

  const EDIT_DRAFT_INTERVAL_MS = 75;
  let draft = $state.raw<string | ReadonlyArray<EditEntry>>('');

  $effect(() => {
    if (!streaming) return;
    const stream = createToolDraftStream(name);
    if (!stream) return;
    const isEdit = name === 'edit';
    const cursor = { length: 0 };
    let snapshotTimer: ReturnType<typeof setTimeout> | null = null;
    let dirty = false;

    const onSnapshotTimer = () => {
      if (dirty) {
        dirty = false;
        draft = stream.snapshot();
        snapshotTimer = setTimeout(onSnapshotTimer, EDIT_DRAFT_INTERVAL_MS);
      } else {
        snapshotTimer = null;
      }
    };

    $effect(() => {
      const text = argumentText;
      if (text.length <= cursor.length) return;
      stream.write(text.slice(cursor.length));
      cursor.length = text.length;
      if (!isEdit) {
        draft = stream.snapshot();
        return;
      }
      if (snapshotTimer === null) {
        draft = stream.snapshot();
        dirty = false;
        snapshotTimer = setTimeout(onSnapshotTimer, EDIT_DRAFT_INTERVAL_MS);
      } else {
        dirty = true;
      }
    });

    return () => {
      if (snapshotTimer !== null) {
        clearTimeout(snapshotTimer);
        snapshotTimer = null;
      }
      if (dirty) {
        dirty = false;
        draft = stream.snapshot();
      }
      stream.dispose();
    };
  });

  function isEditEntry(entry: unknown): entry is EditEntry {
    return !!entry && typeof entry === 'object' && 'oldText' in entry && typeof entry.oldText === 'string' && 'newText' in entry && typeof entry.newText === 'string';
  }

  function editEntriesFromArgs(args: unknown): ReadonlyArray<EditEntry> {
    if (!args || typeof args !== 'object' || !('edits' in args) || !Array.isArray(args.edits)) return [];
    return args.edits.filter(isEditEntry);
  }

  // Keep the draft visible between the last delta and the finalized arguments.
  let editEntries = $derived(name === 'edit' ? (args ? editEntriesFromArgs(args) : typeof draft === 'string' ? [] : draft) : []);
  let source = $derived.by(() => {
    if (!args) return typeof draft === 'string' ? draft : '';
    if (name === 'write') return extractWriteContent(args);
    if (name === 'codemode') return extractCodemodeCode(args);
    if (name === 'bash') return extractBashCommand(args);
    return '';
  });

  let filePath = $state('');
  $effect(() => {
    if (!expanded || (name !== 'write' && (name !== 'read' || failed || images.length))) {
      filePath = '';
      return;
    }
    if (args && typeof args === 'object' && 'path' in args && typeof args.path === 'string') {
      filePath = args.path;
      return;
    }
    // Stop scanning the growing draft once its path is complete.
    if (name !== 'write' || filePath) return;
    const match = argumentText.match(/"path"\s*:\s*("(?:[^"\\]|\\.)*")/);
    if (!match) return;
    try {
      filePath = JSON.parse(match[1]) as string;
    } catch {
      // Wait for finalized args or additional streamed bytes.
    }
  });

  let fileLanguage = $state<string | null>(null);
  $effect(() => {
    fileLanguage = null;
    if (!filePath) return;
    let cancelled = false;
    void resolveHighlightLanguageFromPath(filePath).then((language) => {
      if (!cancelled) fileLanguage = language;
    });
    return () => {
      cancelled = true;
    };
  });

  function formatValue(value: unknown): string {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value, null, 2) ?? '';
    } catch {
      return String(value);
    }
  }

  function prettyJson(text: string): string | undefined {
    if (!/^\s*(?:\{|\[)/.test(text)) return;
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      return;
    }
  }

  let fileTool = $derived(name === 'read' || name === 'write' || name === 'edit');
  let generic = $derived(!fileTool && name !== 'bash' && name !== 'codemode');
  let argsText = $derived(streaming && !args ? argumentText : formatValue(args));
  let readBounds = $derived.by(() => {
    if (!args || typeof args !== 'object') return '';
    const offset = 'offset' in args && args.offset != null ? `Offset ${args.offset}` : '';
    const limit = 'limit' in args && args.limit != null ? `Limit ${args.limit}` : '';
    return [offset, limit].filter(Boolean).join(' · ');
  });

  let resultText = $derived.by(() => {
    if (name === 'codemode') {
      if (typeof result === 'string' && !inProgress) return result.replace(CODEMODE_OUTPUT_HEADER, '');
      return formatValue(result);
    }
    if (fileTool && !failed) {
      const text = formatValue(result);
      if (name === 'read' && images.length && text.startsWith('Read image file [')) return '';
      if (name === 'write' && /^Successfully wrote (?:\d+ bytes? )?to .+$/.test(text)) return '';
      if (name === 'edit' && /^Successfully replaced (?:text|\d+ block\(s\)) in .+$/.test(text)) return '';
      return text;
    }
    return formatValue(result === undefined && typeof data !== 'string' ? data : result);
  });
</script>

{#snippet fileContent(text: string, live: boolean)}
  <CodeBlock
    tool
    content={text}
    mode={fileLanguage === 'markdown' ? 'markdown' : 'code'}
    language={fileLanguage}
    streaming={live}
    copyable={name === 'write'}
    copyLabel="Copy file contents"
  />
{/snippet}

{#snippet value(text: string, live: boolean, output: boolean)}
  {@const label = output ? 'Copy output' : 'Copy input'}
  {@const json = live ? undefined : prettyJson(text)}
  {#if json}
    <CodeBlock tool content={json} copyText={text} mode="code" language="json" copyLabel={label} />
  {:else}
    <BoundedOutput tool {text} streaming={live} bounded={output} copyable copyLabel={label} />
  {/if}
{/snippet}

{#snippet imageBody(label: string)}
  <div class="tool-image-body">
    {#each images as image, i (i)}
      <ImagePreview {image} alt={`${label} ${i + 1}`} />
    {/each}
  </div>
{/snippet}

{#if expanded}
  <div class="tool-content" class:embedded>
    {#if name === 'edit' && editEntries.length}
      <EditDiffBlock entries={editEntries} {streaming} />
    {:else if name === 'write' && (source || args)}
      {@render fileContent(source, streaming)}
    {:else if name === 'codemode' && (streaming || source || args)}
      <CodeBlock tool content={source} mode="code" language="typescript" {streaming} copyable={!streaming} copyLabel="Copy script" />
    {:else if name === 'bash' && (source || args)}
      <CodeBlock tool content={source} mode="code" language="bash" {streaming} copyLabel="Copy command" />
    {:else if name === 'read'}
      {#if readBounds}<span class="tool-section-label">{readBounds}</span>{/if}
    {:else if argsText}
      <div class="tool-section">
        <span class="tool-section-label">Input</span>
        {@render value(argsText, streaming, false)}
      </div>
    {/if}

    {@render calls?.()}

    {#if resultText || images.length}
      <div class="tool-section">
        {#if generic || (name === 'codemode' && hasCalls)}
          <span class="tool-section-label">Output</span>
        {/if}
        {#if resultText}
          {#if name === 'read' && !failed && !images.length}
            {@render fileContent(resultText, inProgress)}
          {:else if fileTool || name === 'bash'}
            <BoundedOutput tool text={resultText} streaming={inProgress} bounded renderAnsi={name === 'bash'} copyable={!fileTool} />
          {:else}
            {@render value(resultText, inProgress, true)}
          {/if}
        {/if}
        {#if images.length}
          {@render imageBody(name === 'read' ? 'Image read by agent' : name === 'codemode' ? 'Codemode output image' : 'Tool output image')}
        {/if}
      </div>
    {/if}
  </div>
{:else if name === 'codemode' && images.length}
  <div class="tool-content" class:embedded>
    {@render imageBody('Codemode output image')}
  </div>
{/if}

<style>
  .tool-content,
  .tool-section,
  .tool-image-body {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 8px;
  }

  .tool-section {
    gap: 4px;
  }

  .tool-section-label {
    font-size: 0.75rem;
    color: var(--muted-foreground);
  }

  @media (width < 48rem) {
    .tool-content:not(.embedded) {
      padding: 6px;
    }
  }
</style>
