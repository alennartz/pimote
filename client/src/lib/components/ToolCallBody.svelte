<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { PimoteImageContent } from '@pimote/shared';
  import CodeXml from '@lucide/svelte/icons/code-xml';
  import Terminal from '@lucide/svelte/icons/terminal';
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

  // Resolve the write path once so subsequent content tokens don't re-run the
  // regex, JSON.parse, and async language lookup on every streamed delta.
  let extractedWritePath = $state('');
  $effect(() => {
    if (name !== 'write' || !expanded) {
      extractedWritePath = '';
      return;
    }
    if (args && typeof args === 'object' && 'path' in args && typeof args.path === 'string') {
      extractedWritePath = args.path;
      return;
    }
    if (extractedWritePath) return;
    const match = argumentText.match(/"path"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (!match) return;
    try {
      extractedWritePath = JSON.parse(`"${match[1]}"`) as string;
    } catch {
      // Wait for finalized args or additional streamed bytes.
    }
  });

  let writeLanguage = $state<string | null>(null);
  let resolvedLanguagePath = '';
  $effect(() => {
    if (name !== 'write' || !expanded) {
      writeLanguage = null;
      resolvedLanguagePath = '';
      return;
    }
    const path = extractedWritePath;
    if (!path) {
      writeLanguage = null;
      resolvedLanguagePath = '';
      return;
    }
    if (path === resolvedLanguagePath) return;
    const request = { cancelled: false };
    void resolveHighlightLanguageFromPath(path).then((language) => {
      if (!request.cancelled) {
        resolvedLanguagePath = path;
        writeLanguage = language;
      }
    });
    return () => {
      request.cancelled = true;
    };
  });

  function formatValue(value: unknown, indent = 2): string {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value, null, indent) ?? '';
    } catch {
      return String(value);
    }
  }

  function preferStructuredResult(text: unknown, structured: unknown): unknown {
    if (structured === undefined || typeof structured === 'string') return text;
    if (text === undefined) return structured;
    try {
      return text === JSON.stringify(structured) ? structured : text;
    } catch {
      return text;
    }
  }

  let hasScriptSections = $derived(name === 'codemode' || name === 'bash');
  let argsText = $derived(streaming && !args ? argumentText : formatValue(args, embedded ? 0 : 2));
  let resultText = $derived.by(() => {
    if (name !== 'codemode') return formatValue(preferStructuredResult(result, data));
    if (typeof result === 'string' && !inProgress) return result.replace(CODEMODE_OUTPUT_HEADER, '');
    return formatValue(result);
  });
</script>

{#snippet scriptHeading()}
  <span class="tool-section-label"><CodeXml size={14} aria-hidden="true" /> Script</span>
{/snippet}

{#snippet argumentsHeading()}
  <span class="tool-section-label">Arguments</span>
{/snippet}

{#snippet resultHeading()}
  <span class="tool-section-label">
    {#if hasScriptSections}
      <Terminal size={14} aria-hidden="true" /> {inProgress ? 'Output' : 'Final output'}
    {:else}
      Tool result
    {/if}
  </span>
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
    {#if name === 'read' && images.length > 0}
      {@render imageBody('Image read by agent')}
    {:else}
      {#if name === 'edit' && editEntries.length > 0}
        <div class="tool-section">
          <EditDiffBlock entries={editEntries} />
        </div>
      {:else if name === 'write' && (source !== '' || args)}
        <div class="tool-section tool-section-code">
          <CodeBlock content={source} mode={writeLanguage === 'markdown' ? 'markdown' : 'code'} language={writeLanguage} {streaming} copyLabel="Copy file contents" />
        </div>
      {:else if name === 'codemode' && (streaming || source !== '' || args)}
        <div class="tool-section tool-section-code">
          <CodeBlock content={source} mode="code" language="typescript" {streaming} copyable={!streaming} copyLabel="Copy script" heading={scriptHeading} lineNumbers />
        </div>
      {:else if name === 'bash' && (source !== '' || args)}
        <div class="tool-section tool-section-code">
          <CodeBlock content={source} mode="code" language="bash" {streaming} copyLabel="Copy command" heading={scriptHeading} />
        </div>
      {:else if argsText}
        <div class="tool-section tool-section-output">
          <BoundedOutput text={argsText} {streaming} copyable heading={embedded ? argumentsHeading : undefined} />
        </div>
      {/if}

      {@render calls?.()}

      {#if resultText || images.length > 0}
        <div class="tool-section tool-section-output" class:script-output={hasScriptSections}>
          {#if resultText}
            <BoundedOutput
              text={resultText}
              streaming={inProgress}
              bounded
              renderAnsi={name === 'bash'}
              copyable
              heading={hasScriptSections || embedded ? resultHeading : undefined}
            />
          {:else}
            {@render resultHeading()}
          {/if}
          {#if images.length > 0}
            {@render imageBody(name === 'codemode' ? 'Codemode output image' : 'Tool output image')}
          {/if}
        </div>
      {/if}
    {/if}
  </div>
{:else if name === 'codemode' && images.length > 0}
  <div class="tool-content" class:embedded>
    {@render imageBody('Codemode output image')}
  </div>
{/if}

<style>
  .tool-content {
    min-width: 0;
    border-top: 1px solid var(--border);
    background: var(--surface-sunken);
  }

  .tool-content.embedded {
    border-top: 0;
  }

  .tool-section {
    padding: 6px 12px;
  }

  .tool-section-code {
    padding: 0;
  }

  .tool-section-output {
    padding: 6px 6px 6px 12px;
  }

  .tool-section-output :global(.output-copy-btn) {
    right: 0;
  }

  .tool-section + .tool-section {
    border-top: 1px solid var(--border);
  }

  .embedded .tool-section + .tool-section {
    border-top: 0;
    padding-top: 0;
  }

  .tool-section-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--foreground);
  }

  .tool-section-label :global(svg),
  .embedded .tool-section-label {
    color: var(--muted-foreground);
  }

  .script-output {
    padding: 4px 8px 8px 11px;
  }

  .script-output :global(.bounded-output-text) {
    padding-inline-start: 20px;
  }

  .tool-image-body {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 6px 12px;
  }

  .script-output .tool-image-body {
    padding: 6px 20px 0;
  }
</style>
