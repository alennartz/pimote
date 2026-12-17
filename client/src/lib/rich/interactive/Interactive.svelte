<script lang="ts">
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import CornerDownLeft from '@lucide/svelte/icons/corner-down-left';
  import { untrack } from 'svelte';
  import { ScrollArea } from '../../components/ui/scroll-area/index.js';
  import Controls from './Controls.svelte';
  import { evaluate, type Answers, type Interaction } from './recipe.js';
  import type { Statement } from './parser.js';
  import type { ReplyChip } from './replies.js';
  import type { Answer } from './types.js';

  let {
    statements,
    initial,
    remember,
    replySource,
    addToReply,
  }: {
    statements: Statement[];
    initial: Interaction;
    remember: (answers?: Answers) => void;
    replySource: string;
    addToReply?: (chip: ReplyChip) => void;
  } = $props();

  let current = $state.raw(untrack(() => initial));
  let resetKey = $state(0);
  let error = $state('');

  function change(name: string, answer: Answer) {
    try {
      current = evaluate(statements, { ...current.answers, [name]: answer });
      remember(current.answers);
      error = '';
    } catch (reason) {
      error = reason instanceof Error ? reason.message : 'Invalid combination';
      resetKey++;
    }
  }

  function stageReply() {
    remember(current.answers);
    addToReply?.({ source: replySource, ref: current.replyId ?? replySource, title: current.replyTitle, body: current.reply });
  }

  function reset() {
    current = evaluate(statements);
    remember();
    error = '';
    resetKey++;
  }
</script>

{#snippet sequence(values: string[])}
  <span class="flex min-w-0 flex-wrap items-center gap-1">
    {#each values as value, index (index)}
      <span class="rounded-md bg-(--surface-subtle) px-2 py-1 font-mono text-xs">{value}</span>
    {:else}
      <span class="text-muted-foreground">None</span>
    {/each}
  </span>
{/snippet}

<div
  class="interaction bg-card text-card-foreground border-border/70 my-2 grid min-w-0 gap-4 rounded-xl border px-4 py-3 text-sm leading-normal [overflow-wrap:anywhere]"
  data-reply-source={addToReply && current.reply ? replySource : undefined}
  tabindex="-1"
>
  {#key resetKey}
    {#each current.views as view, index (index)}
      {#if view.kind === 'control'}
        <Controls control={view.control} onchange={(answer) => change(view.control.name, answer)} />
      {:else if view.kind === 'text'}
        <div class="font-medium whitespace-pre-wrap tabular-nums">{view.text}</div>
      {:else if view.kind === 'list' && view.rows.length}
        <div class="bg-muted/50 grid gap-1.5 rounded-lg px-3 py-2">
          {#if view.title}<div class="font-medium">{view.title}</div>{/if}
          {#each view.rows as row (row.id)}
            <div class="flex flex-wrap justify-between gap-x-3">
              <span>{row.label}</span>
              {#if row.detail}<span class="text-muted-foreground">{row.detail}</span>{/if}
            </div>
          {/each}
        </div>
      {:else if view.kind === 'table'}
        <ScrollArea orientation="horizontal" class="min-w-0" viewportProps={{ role: 'region', 'aria-label': 'Interactive table' }}>
          <table class="w-full text-left text-sm tabular-nums">
            <thead>
              <tr>
                {#each view.columns as column, i (i)}<th class="font-medium">{column}</th>{/each}
              </tr>
            </thead>
            <tbody>
              {#each view.cells as row, i (i)}
                <tr>
                  {#each row as cell, j (j)}<td>{cell}</td>{/each}
                </tr>
              {:else}
                <tr><td colspan={view.columns.length} class="text-muted-foreground">No items</td></tr>
              {/each}
            </tbody>
          </table>
        </ScrollArea>
      {:else if view.kind === 'compare'}
        <div class="comparison grid items-center gap-x-3 gap-y-2">
          <span class="font-medium">Expected</span>
          {@render sequence(view.expected)}
          {#each view.alternatives as item, i (i)}
            <span class="col-start-1">{item.title}</span>
            {@render sequence(item.items)}
            <span class="text-right text-xs font-medium {item.matches ? 'text-(--status-connected)' : 'text-muted-foreground'}">{item.matches ? 'Match' : 'Mismatch'}</span>
          {/each}
        </div>
      {/if}
    {/each}
  {/key}
  {#if error}<div role="alert" class="text-destructive">Change not applied: {error}</div>{/if}
  <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
    {#if current.reply}
      <div class="text-muted-foreground min-w-0 flex-[1_1_14rem] text-xs whitespace-pre-wrap" aria-live="polite">{current.constraint ?? current.reply}</div>
    {/if}
    <div class="ms-auto flex items-center gap-2">
      <button type="button" class="text-muted-foreground hover:text-foreground flex min-h-9 cursor-pointer items-center gap-1.5 rounded px-1.5 text-xs" onclick={reset}>
        <RotateCcw size={14} aria-hidden="true" />Reset
      </button>
      {#if addToReply && current.reply}
        <button
          type="button"
          class="flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-(--link)/10 px-3 font-medium text-(--link) hover:bg-(--link)/15 disabled:cursor-not-allowed disabled:opacity-50"
          disabled={!!current.constraint || !!error}
          onclick={stageReply}
        >
          <CornerDownLeft size={15} aria-hidden="true" />Add to reply
        </button>
      {/if}
    </div>
  </div>
</div>

<style>
  .interaction {
    grid-template-columns: minmax(0, 1fr);
  }
  .interaction :global(:focus-visible) {
    outline: 2px solid var(--link);
    outline-offset: 1px;
  }
  .comparison {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.6fr) auto;
  }
  th,
  td {
    min-width: 5rem;
    padding: 0.375rem 0.5rem;
  }
  th {
    color: var(--muted-foreground);
    font-size: 0.75rem;
  }
  tbody tr:nth-child(odd) {
    background: var(--surface-subtle);
  }
  td:first-child {
    border-start-start-radius: 0.5rem;
    border-end-start-radius: 0.5rem;
  }
  td:last-child {
    border-start-end-radius: 0.5rem;
    border-end-end-radius: 0.5rem;
  }
</style>
