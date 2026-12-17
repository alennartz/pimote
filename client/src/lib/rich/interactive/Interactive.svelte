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
      <span class="bg-muted rounded px-1.5 py-0.5 font-mono text-xs">{value}</span>
    {:else}
      <span class="text-muted-foreground">None</span>
    {/each}
  </span>
{/snippet}

<div
  class="interaction bg-card text-card-foreground my-3 grid min-w-0 gap-3 rounded-xl border p-3 text-sm leading-normal [overflow-wrap:anywhere] sm:p-4"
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
        <div class="grid gap-2 rounded-lg border p-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2 font-medium">Expected {@render sequence(view.expected)}</div>
          {#each view.alternatives as item, i (i)}
            <div class="flex flex-wrap items-center gap-2 border-t pt-2">
              <span class="me-auto">{item.title}</span>
              {@render sequence(item.items)}
              <span class={item.matches ? 'text-(--link)' : 'text-muted-foreground'}>{item.matches ? 'Match' : 'Mismatch'}</span>
            </div>
          {/each}
        </div>
      {/if}
    {/each}
  {/key}
  {#if error}<div role="alert" class="text-destructive">Change not applied: {error}</div>{/if}
  <div class="grid gap-2 border-t pt-2">
    {#if current.reply}
      <div class="text-muted-foreground whitespace-pre-wrap" aria-live="polite">{current.constraint ?? current.reply}</div>
    {/if}
    <div class="flex flex-wrap items-center justify-between gap-2">
      <button type="button" class="text-muted-foreground hover:text-foreground flex min-h-9 cursor-pointer items-center gap-1.5 rounded px-1.5 text-xs" onclick={reset}>
        <RotateCcw size={14} aria-hidden="true" />Reset
      </button>
      {#if addToReply && current.reply}
        <button
          type="button"
          class="bg-primary text-primary-foreground flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg px-3 font-medium disabled:cursor-not-allowed disabled:opacity-50"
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
  th,
  td {
    min-width: 5rem;
    padding: 0.375rem 0.5rem;
    border-bottom: 1px solid var(--border);
  }
</style>
