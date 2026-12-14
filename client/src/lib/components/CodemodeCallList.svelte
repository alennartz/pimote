<script lang="ts">
  import type { PimoteCodemodeCall } from '@pimote/shared';
  import { SvelteSet } from 'svelte/reactivity';
  import CheckCircle from '@lucide/svelte/icons/check-circle-2';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import CircleSlash from '@lucide/svelte/icons/circle-slash';
  import Loader2 from '@lucide/svelte/icons/loader-2';
  import XCircle from '@lucide/svelte/icons/x-circle';
  import { formatCompactToolDuration, toolResultImages } from '#lib/tool-call-rendering.js';
  import { hasSubagentRenderer } from '#lib/subagent-card.js';
  import SubagentContent from './SubagentContent.svelte';
  import ToolCallBody from './ToolCallBody.svelte';

  const VISIBLE_CALLS = 5;

  let { calls, rootSessionId = '', readOnly = false }: { calls: ReadonlyArray<PimoteCodemodeCall>; rootSessionId?: string; readOnly?: boolean } = $props();

  const id = $props.id();
  const expandedCalls = new SvelteSet<string>();
  let list: HTMLUListElement | undefined = $state();
  let listHeight = $state(0);
  let viewportHeight = $state(0);
  let scrollTop = $state(0);

  let manyCalls = $derived(calls.length > VISIBLE_CALLS);
  let runningCount = $derived(calls.filter((call) => call.status === 'running').length);
  let visibleRange = $derived.by(() => {
    if (!manyCalls || !list || !viewportHeight || !listHeight) return `1–${VISIBLE_CALLS}`;
    const rows = Array.from(list.children) as HTMLElement[];
    const first = rows.findIndex((row) => row.offsetTop + row.offsetHeight > scrollTop) + 1 || rows.length;
    const end = rows.findIndex((row) => row.offsetTop >= scrollTop + viewportHeight);
    const last = end === -1 ? rows.length : end;
    return first === last ? `${first}` : `${first}–${last}`;
  });

  function toggleCall(callId: string): void {
    if (!expandedCalls.delete(callId)) expandedCalls.add(callId);
  }
</script>

{#snippet summary(call: PimoteCodemodeCall, expandable: boolean, expanded: boolean)}
  <span class="call-name" title={call.name}>{call.name}</span>
  <span class="call-preview" title={call.argsPreview}>{call.argsPreview}</span>
  <span class="call-status" data-status={call.status}>
    {#if call.status === 'running'}
      <Loader2 size={13} class="motion-safe:animate-spin" aria-hidden="true" /> Running
    {:else if call.status === 'ok'}
      <span class="call-success"><CheckCircle size={13} aria-hidden="true" /></span>
      <span class="sr-only">Completed</span>
    {:else if call.status === 'error'}
      <XCircle size={13} aria-hidden="true" /> Error
    {:else}
      <CircleSlash size={13} aria-hidden="true" /> Cancelled
    {/if}
    {#if call.durationMs !== undefined && call.status !== 'running'}
      <span class="call-duration">{formatCompactToolDuration(call.durationMs)}</span>
    {/if}
  </span>
  {#if expandable}
    <span class="call-chevron" class:open={expanded}><ChevronDown size={13} aria-hidden="true" /></span>
  {/if}
{/snippet}

<div class="codemode-calls" class:many={manyCalls} style:--visible-calls={VISIBLE_CALLS}>
  <div class="call-list-heading">
    <span id={`${id}-label`}>Tool calls</span>
    <span class="call-count">{calls.length}</span>
    {#if runningCount > 0}<span class="running-count">{runningCount} running</span>{/if}
  </div>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scroll region needs keyboard focus.) -->
  <div
    class="call-viewport"
    role="region"
    aria-labelledby={`${id}-label`}
    tabindex={manyCalls || listHeight > viewportHeight ? 0 : undefined}
    bind:clientHeight={viewportHeight}
    onscroll={(event) => (scrollTop = event.currentTarget.scrollTop)}
  >
    <ul class="call-list" role="list" bind:this={list} bind:offsetHeight={listHeight}>
      {#each calls as call, i (call.id)}
        {@const details = call.details}
        {@const expanded = expandedCalls.has(call.id)}
        <li>
          {#if details?.presentation && hasSubagentRenderer(details.presentation)}
            <SubagentContent
              presentation={call.status === 'cancelled' ? { ...details.presentation, state: 'aborted' } : details.presentation}
              {rootSessionId}
              {readOnly}
              durationMs={call.durationMs}
              embedded={{ expanded, onToggle: () => toggleCall(call.id) }}
            />
          {:else if details}
            {@const panelId = `${id}-details-${i}`}
            <button class="call-summary" type="button" aria-expanded={expanded} aria-controls={panelId} onclick={() => toggleCall(call.id)}>
              {@render summary(call, true, expanded)}
            </button>
            <div class="call-details" id={panelId} hidden={!expanded}>
              {#if expanded}
                <div class="call-details-body">
                  <ToolCallBody
                    name={call.name}
                    args={details.args}
                    result={details.result}
                    data={details.data}
                    images={toolResultImages(call.name, details.images, details.data)}
                    inProgress={call.status === 'running'}
                    failed={call.status === 'error' || call.status === 'cancelled'}
                    embedded
                  />
                </div>
              {/if}
            </div>
          {:else}
            <div class="call-summary">{@render summary(call, false, false)}</div>
          {/if}
        </li>
      {/each}
    </ul>
  </div>
  {#if manyCalls}<div class="call-range">{visibleRange} of {calls.length} calls</div>{/if}
</div>

<style>
  .codemode-calls {
    --call-row-height: 2.125rem;
    border-block: 1px solid var(--border);
    background: var(--background);
  }

  .codemode-calls:last-child {
    border-bottom: 0;
  }

  .call-list-heading {
    display: flex;
    min-height: 1.875rem;
    align-items: center;
    gap: 6px;
    padding: 0 11px;
    border-bottom: 1px solid var(--border);
    color: var(--foreground);
    font-size: 0.75rem;
    font-weight: 600;
  }

  .call-count {
    min-width: 1.25rem;
    padding: 1px 5px;
    border-radius: 1rem;
    background: var(--muted);
    color: var(--muted-foreground);
    font-size: 0.625rem;
    font-weight: 500;
    text-align: center;
  }

  .running-count {
    margin-inline-start: auto;
    color: var(--status-active);
    font-size: 0.6875rem;
    font-weight: 500;
  }

  .call-viewport {
    max-height: min(55dvh, 24rem);
    overflow: hidden auto;
    overscroll-behavior-y: contain;
    scrollbar-width: thin;
    scrollbar-color: var(--muted-foreground) var(--surface-subtle);
  }

  .many .call-viewport {
    max-height: min(55dvh, calc(var(--visible-calls) * var(--call-row-height)));
  }

  .call-list {
    position: relative;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .call-list > li {
    position: relative;
  }

  .call-list > li:not(:last-child)::after {
    position: absolute;
    right: 11px;
    bottom: 0;
    left: 11px;
    border-bottom: 1px solid var(--border);
    content: '';
    pointer-events: none;
  }

  .call-summary {
    display: flex;
    width: 100%;
    height: var(--call-row-height);
    align-items: center;
    gap: 9px;
    padding: 0 11px;
    border: 0;
    background: transparent;
    color: var(--foreground);
    font-size: 0.8rem;
    text-align: start;
  }

  button.call-summary {
    cursor: pointer;
  }

  button.call-summary:hover,
  button.call-summary[aria-expanded='true'] {
    background: var(--surface-hover);
  }

  button.call-summary:focus-visible,
  .call-viewport:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }

  .call-name,
  .call-preview {
    overflow: hidden;
    font-family: var(--font-mono, 'JetBrains Mono Variable', monospace);
    font-variant-ligatures: none;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .call-name {
    min-width: 2.25rem;
    max-width: 36%;
    flex: none;
    font-weight: 600;
  }

  .call-preview {
    min-width: 0;
    flex: 1;
    color: var(--muted-foreground);
    font-size: 0.75rem;
  }

  .call-status {
    display: inline-flex;
    min-width: 3.75rem;
    flex: none;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    color: var(--muted-foreground);
    font-size: 0.6875rem;
    white-space: nowrap;
  }

  .call-status[data-status='running'] {
    color: var(--status-active);
  }

  .call-status[data-status='error'] {
    color: var(--error-foreground);
  }

  .call-success {
    color: var(--status-connected);
  }

  .call-duration {
    color: var(--muted-foreground);
    font-family: var(--font-mono, 'JetBrains Mono Variable', monospace);
    font-variant-numeric: tabular-nums;
  }

  .call-chevron {
    display: inline-flex;
    flex: none;
    color: var(--muted-foreground);
  }

  .call-chevron.open {
    transform: rotate(180deg);
    color: var(--status-active);
  }

  .call-details {
    padding: 0 11px 9px;
    background: var(--surface-sunken);
  }

  .call-details-body {
    border-inline-start: 2px solid var(--avatar-bg);
  }

  .call-range {
    padding: 4px 11px;
    border-top: 1px solid var(--border);
    background: var(--surface-subtle);
    color: var(--muted-foreground);
    font-size: 0.6875rem;
  }

  @media (min-width: 641px) {
    .codemode-calls {
      --call-row-height: 1.875rem;
    }
  }

  @media (min-width: 48rem) {
    .codemode-calls {
      margin: 9px 0 10px 7px;
      border: none;
      background: transparent;
    }

    .call-list-heading {
      min-height: 23px;
      padding-inline: 0;
      border: none;
      color: var(--muted-foreground);
      font-weight: 500;
    }

    .call-viewport {
      padding-inline-start: 17px;
      border-inline-start: 1px solid color-mix(in srgb, var(--border) 65%, transparent);
    }

    .call-list > li:not(:last-child)::after {
      content: none;
    }

    .call-summary {
      padding-inline-start: 1px;
      border-radius: 6px;
    }

    button.call-summary[aria-expanded='true']:not(:hover) {
      background: transparent;
    }

    button.call-summary:hover {
      background: var(--muted);
    }

    .call-details,
    .call-range {
      padding-inline: 0;
      border: 0;
      background: transparent;
    }

    .call-details-body {
      border: 0;
    }
  }
</style>
