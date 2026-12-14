<script lang="ts">
  import type { PimoteCodemodeCall, PimoteImageContent, PimoteMessageContent } from '@pimote/shared';
  import { isInlineVisual } from '@pimote/shared';
  import { resolve } from '$app/paths';
  import NativeVisual from './NativeVisual.svelte';
  import { untrack } from 'svelte';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { observeFullyOffscreen } from '#lib/auto-collapse.js';
  import { askUserPromptFromArgs, formatToolDuration, legacyAskUserOutcome, questionFromToolData, toolResultImages } from '#lib/tool-call-rendering.js';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import ImageIcon from '@lucide/svelte/icons/image';
  import Wrench from '@lucide/svelte/icons/wrench';
  import CheckCircle from '@lucide/svelte/icons/check-circle-2';
  import XCircle from '@lucide/svelte/icons/x-circle';
  import Loader2 from '@lucide/svelte/icons/loader-2';
  import CodemodeCallList from './CodemodeCallList.svelte';
  import QuestionResult from './QuestionResult.svelte';
  import ToolCallBody from './ToolCallBody.svelte';

  let {
    content,
    streaming = false,
    inProgress = false,
    completed = false,
    partialResult = '',
    result = undefined,
    data = undefined,
    images = undefined,
    isError = false,
    durationMs = undefined,
    codemodeCalls,
    rootSessionId = '',
    readOnly = false,
  }: {
    content: PimoteMessageContent;
    streaming?: boolean;
    inProgress?: boolean;
    completed?: boolean;
    partialResult?: string;
    result?: unknown;
    data?: unknown;
    images?: PimoteImageContent[];
    isError?: boolean;
    durationMs?: number;
    codemodeCalls?: ReadonlyArray<PimoteCodemodeCall>;
    rootSessionId?: string;
    readOnly?: boolean;
  } = $props();

  let expanded = $state(untrack(() => content.toolName === 'codemode' && !!codemodeCalls?.length));
  let rootEl: HTMLDivElement | undefined = $state();

  let toolName = $derived(content.toolName ?? 'unknown');
  let isResult = $derived(content.type === 'tool_result');
  let isCodemode = $derived(toolName === 'codemode');
  let isCompleted = $derived(isResult || result !== undefined || completed);
  let resultData = $derived(content.type === 'tool_result' ? content.data : data);
  let failed = $derived(isError || (content.type === 'tool_result' && content.isError === true));
  let question = $derived(isCompleted && !failed ? questionFromToolData(resultData) : undefined);
  let questionPrompt = $derived(toolName === 'ask_user' ? askUserPromptFromArgs(content.args) : undefined);
  let effectiveDurationMs = $derived(content.durationMs ?? durationMs);
  let durationText = $derived(effectiveDurationMs === undefined ? '' : formatToolDuration(effectiveDurationMs, isCodemode ? ' ' : ''));
  let isWriting = $derived(streaming && !inProgress && !isCompleted);
  let resultImages = $derived(toolResultImages(toolName, content.type === 'tool_result' ? content.images : images, isResult ? undefined : data));
  let hasReadImages = $derived(toolName === 'read' && resultImages.length > 0);
  let resultValue = $derived(isResult ? content.result : completed || result !== undefined ? result : partialResult);
  let questionOutcome = $derived(
    question?.outcome ?? (questionPrompt && isCompleted && !failed ? legacyAskUserOutcome(resultValue, resultData, questionPrompt.options) : undefined),
  );
  let specialized = $derived(toolName === 'edit' || toolName === 'write' || isCodemode || toolName === 'bash');

  $effect(() => {
    if ((specialized && (streaming || inProgress)) || hasReadImages) expanded = true;
  });

  // Keep the settled preview open until it scrolls fully out of view.
  $effect(() => {
    if (!specialized || streaming || inProgress || !expanded || !rootEl) return;
    return observeFullyOffscreen(rootEl, () => (expanded = false));
  });

  const PATH_SEGMENT_THRESHOLD = 80;

  function shortenPath(fullPath: string, basePath: string): string {
    let display = fullPath;
    const base = basePath.endsWith('/') ? basePath.slice(0, -1) : basePath;
    if (base && display.startsWith(base + '/')) {
      display = display.slice(base.length + 1);
    }
    if (display.length > PATH_SEGMENT_THRESHOLD) {
      const segments = display.split('/');
      while (segments.length > 1 && segments.join('/').length > PATH_SEGMENT_THRESHOLD) {
        segments.shift();
      }
      display = '…/' + segments.join('/');
    }
    return display;
  }

  let toolDetail = $derived.by(() => {
    const args = content.args;
    if (!args || typeof args !== 'object') return '';
    const a = args as Record<string, unknown>;
    if ((toolName === 'read' || toolName === 'write' || toolName === 'edit') && typeof a.path === 'string') {
      return shortenPath(a.path, sessionRegistry.viewed?.workspacePath ?? '');
    }
    if (toolName === 'bash' && typeof a.command === 'string') {
      return a.command
        .replace(/[\n\r]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
    return '';
  });
</script>

{#snippet renderCodemodeCalls()}
  {#if codemodeCalls?.length}
    <CodemodeCallList calls={codemodeCalls} {rootSessionId} {readOnly} />
  {/if}
{/snippet}

{#if toolName === 'pimote_render' && isCompleted && !failed && isInlineVisual(resultData)}
  <NativeVisual visual={resultData} />
{:else if question || questionPrompt}
  <QuestionResult title={question?.title ?? questionPrompt?.title ?? ''} options={questionPrompt?.options} outcome={questionOutcome} pending={!isCompleted} {failed} />
{:else}
  <div
    class="tool-block"
    bind:this={rootEl}
    class:tool-codemode={isCodemode}
    class:tool-result={isResult}
    class:tool-completed={isCompleted}
    class:tool-error={failed}
    class:in-progress={inProgress}
  >
    <button type="button" class="tool-header" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
      <ChevronRight class="tool-chevron" size={14} aria-hidden="true" />
      {#if inProgress || isWriting}
        <Loader2 size={14} class="shrink-0 motion-safe:animate-spin" aria-hidden="true" />
      {:else if isCompleted && failed}
        <XCircle size={14} class="tool-icon-error shrink-0" aria-hidden="true" />
      {:else if isCompleted}
        <CheckCircle size={14} class="tool-icon-success shrink-0" aria-hidden="true" />
      {:else}
        <Wrench size={14} class="shrink-0" aria-hidden="true" />
      {/if}
      {#if hasReadImages}
        <ImageIcon size={14} class="tool-image-indicator shrink-0" aria-hidden="true" />
      {/if}
      <span class="tool-name">{toolName}</span>
      {#if toolDetail}
        <span class="tool-detail" title={toolDetail}>{toolDetail}</span>
      {/if}
      {#if isWriting || inProgress || isCompleted}
        <span class="tool-status">
          {#if isWriting}
            {isCodemode || toolName === 'bash' ? 'Writing script' : 'Preparing…'}
          {:else if inProgress}
            {isCodemode ? 'Running' : 'running…'}
          {:else}
            {#if failed}
              Error{durationText ? ` · ${durationText}` : ''}
            {:else}
              <span class="md:sr-only">{isCodemode ? 'Completed' : 'completed'}{durationText ? ' · ' : ''}</span>{durationText}
            {/if}
          {/if}
        </span>
      {/if}
    </button>

    {#if toolName === 'pimote_ask_manager' && isCompleted && !failed && resultData && typeof resultData === 'object' && 'sessionId' in resultData && typeof resultData.sessionId === 'string'}
      <a class="ml-6 text-sm underline" href={resolve('/sessions/[sessionId]', { sessionId: encodeURIComponent(resultData.sessionId) })}>Open Manager session</a>
    {/if}

    <ToolCallBody
      name={toolName}
      args={content.args}
      argumentText={content.text}
      streaming={streaming && !isCompleted}
      {inProgress}
      {failed}
      hasCalls={!!codemodeCalls?.length}
      {expanded}
      result={resultValue}
      {data}
      images={resultImages}
      calls={isCodemode ? renderCodemodeCalls : undefined}
    />
  </div>
{/if}

<style>
  .tool-block {
    margin: 0.25em 0;
    border-radius: 6px;
    border: 1px solid var(--border);
    overflow: hidden;
  }

  .tool-header {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 6px 10px;
    background: var(--surface-raised);
    color: var(--muted-foreground);
    font-size: 0.8rem;
    cursor: pointer;
    border: none;
    text-align: left;
    transition: background-color 0.15s;
  }

  .tool-header:hover {
    background: var(--surface-hover);
  }

  .tool-header:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }

  .tool-header :global(.tool-chevron) {
    flex: none;
  }

  .tool-header[aria-expanded='true'] :global(.tool-chevron) {
    transform: rotate(90deg);
  }

  .tool-name {
    flex-shrink: 0;
    font-family: var(--font-mono, 'JetBrains Mono Variable', monospace);
    font-variant-ligatures: none;
    font-weight: 500;
    color: var(--foreground);
  }

  .tool-detail {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-mono);
    font-variant-ligatures: none;
    font-size: 0.75rem;
    color: var(--muted-foreground);
  }

  .tool-status {
    flex-shrink: 0;
    margin-left: auto;
    font-size: 0.75rem;
    font-style: italic;
    opacity: 0.7;
  }

  :global(.tool-image-indicator) {
    color: var(--muted-foreground);
  }

  .in-progress .tool-header {
    background: var(--surface-raised);
  }

  .tool-completed .tool-header :global(.tool-icon-success) {
    color: var(--status-connected);
  }

  .tool-completed .tool-header :global(.tool-icon-error) {
    color: var(--destructive);
  }

  .tool-codemode {
    border-radius: 8px;
  }

  .tool-codemode .tool-header {
    min-height: 2.375rem;
    padding: 6px 12px 6px 10px;
  }

  @media (min-width: 641px) {
    .tool-codemode .tool-header {
      min-height: 2.125rem;
    }
  }

  @media (min-width: 48rem) {
    .tool-block {
      border: 0;
      overflow: visible;
    }

    .tool-block > :global(.tool-content) {
      padding-inline-start: 20px;
    }

    .tool-block .tool-header {
      background: transparent;
      padding-inline: 0;
      border-radius: 6px;
      min-height: 32px;
      transition: none;
    }

    .tool-block .tool-header:hover {
      background: var(--muted);
    }

    .tool-name {
      overflow: hidden;
      max-width: 60%;
      white-space: nowrap;
      text-overflow: ellipsis;
    }

    .tool-status {
      font-style: normal;
      padding-inline-end: 6px;
    }

    .in-progress .tool-status,
    .in-progress .tool-header :global(svg:not(.tool-chevron)) {
      color: var(--status-active);
      opacity: 1;
    }

    .tool-error .tool-status {
      color: var(--destructive);
      opacity: 1;
    }
  }
</style>
