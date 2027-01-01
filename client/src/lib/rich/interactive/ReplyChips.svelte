<script lang="ts">
  import { tick } from 'svelte';
  import { resolve } from '$app/paths';
  import { reviewQuoteUrl } from '#lib/change-history/feedback.js';
  import FileDiff from '@lucide/svelte/icons/file-diff';
  import GripVertical from '@lucide/svelte/icons/grip-vertical';
  import X from '@lucide/svelte/icons/x';
  import Quote from '@lucide/svelte/icons/quote';
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import Pencil from '@lucide/svelte/icons/pencil';
  import type { DiffQuote, ReplyChip, ShowPassage } from './replies.js';

  let {
    chips,
    openSource = $bindable(),
    staleQuotes = [],
    onchange,
    onPlainText,
    onRemoveQuote,
    showPassage,
  }: {
    chips: ReplyChip[];
    openSource?: string;
    staleQuotes?: readonly DiffQuote[];
    onchange?: (chips: ReplyChip[]) => void;
    onPlainText?: (index: number) => void;
    onRemoveQuote?: (index: number) => void;
    showPassage?: ShowPassage;
  } = $props();

  let list = $state<HTMLDivElement>();
  // Recalled answers can repeat a source. Prefer the clicked copy while it stays in place.
  let preferredIndex = $state(-1);
  const index = $derived.by(() => {
    if (!openSource) return -1;
    if (chips[preferredIndex]?.source === openSource) return preferredIndex;
    return chips.findIndex((chip) => chip.source === openSource);
  });
  const answer = $derived(chips[index]);
  const stale = (chip: ReplyChip) => !!chip.diff && staleQuotes.includes(chip.diff);
  const needsReview = $derived(answer && stale(answer) ? answer : chips.find(stale));

  let comment = $state<HTMLTextAreaElement>();
  let unavailable = $state<string>();

  export async function preview(chip: ReplyChip, focus: boolean) {
    const index = chips.indexOf(chip);
    if (index < 0) return;
    preferredIndex = index;
    openSource = chip.source;
    await tick();
    if (focus && answer === chip) comment?.focus({ preventScroll: true });
  }

  async function jump(chip: ReplyChip) {
    if (!chip.passage) return;
    unavailable = undefined;
    if (!(await showPassage?.(chip.passage))) unavailable = chip.source;
  }

  function toggle(chip: ReplyChip, i: number) {
    if (index === i) return close();
    preferredIndex = i;
    openSource = chip.source;
    if (chip.passage) void jump(chip);
  }

  function clearComment() {
    onchange?.(chips.with(index, { ...answer, body: '' }));
    comment?.focus({ preventScroll: true });
  }

  function question(source: string) {
    return list?.closest('.conversation-column')?.querySelector<HTMLElement>(`[data-reply-source="${source}"]`);
  }

  function showQuestion() {
    const target = question(answer.source);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'center' });
  }

  function close() {
    list?.children[index]?.querySelector('button')?.focus();
    openSource = undefined;
  }

  function changeOrder(next: ReplyChip[]) {
    preferredIndex = next.indexOf(answer);
    if (preferredIndex < 0) openSource = undefined;
    onchange?.(next);
  }

  async function remove(i: number) {
    changeOrder(chips.toSpliced(i, 1));
    await tick();
    list?.children[Math.min(i, chips.length - 1)]?.querySelector('button')?.focus();
  }

  async function move(from: number, to: number) {
    if (from === to || !chips[to]) return;
    changeOrder(chips.toSpliced(from, 1).toSpliced(to, 0, chips[from]));
    await tick();
    list?.children[to]?.querySelector<HTMLElement>('[role="slider"]')?.focus();
  }

  function reorder(event: KeyboardEvent, from: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || drag) return;
    const to = { ArrowLeft: from - 1, ArrowUp: from - 1, ArrowRight: from + 1, ArrowDown: from + 1, Home: 0, End: chips.length - 1 }[event.key];
    if (typeof to !== 'number') return;
    event.preventDefault();
    event.stopPropagation();
    move(from, to);
  }

  function key(event: KeyboardEvent) {
    if (event.key === 'Enter' || event.key === 'Escape') event.stopPropagation();
    if (event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    if (drag) gesture = undefined;
    else if (answer) close();
  }

  // Keep the captured grip in its original slot until drop, including across wrapped rows.
  type Drag = { chips: ReplyChip[]; pointer: number; from: number; boxes: DOMRect[]; x: number; y: number; dx: number; dy: number; to: number };
  let gesture = $state.raw<Drag>();
  const drag = $derived(gesture?.chips === chips ? gesture : undefined);

  function start(event: PointerEvent & { currentTarget: HTMLElement }, from: number) {
    if (!list || drag || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    const boxes = Array.from(list.children, (el) => el.getBoundingClientRect());
    gesture = { chips, pointer: event.pointerId, from, boxes, x: event.clientX, y: event.clientY, dx: 0, dy: 0, to: from };
  }

  function track(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointer) return;
    const { clientX: x, clientY: y } = event;
    const to = drag.boxes.findIndex((box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
    if (event.type === 'pointermove') {
      gesture = { ...drag, dx: x - drag.x, dy: y - drag.y, to };
    } else {
      if (event.type === 'pointerup') move(drag.from, to);
      gesture = undefined;
    }
  }
</script>

{#if chips.length}
  <div role="presentation" class="replies mb-1.5 min-w-0 text-left text-sm whitespace-normal" onkeydown={key}>
    <div class="flex flex-wrap gap-1.5 {onchange ? 'max-h-[25dvh] overflow-y-auto overscroll-contain p-0.5' : ''}" bind:this={list}>
      {#each chips as chip, i (i)}
        {@const lifted = drag?.from === i}
        {@const position = (lifted && drag.to >= 0 ? drag.to : i) + 1}
        <div
          class="chip flex max-w-full items-stretch rounded-lg bg-(--link)/10 text-[13px] font-medium text-(--link) select-none {chip.passage && chips.length > 1
            ? 'max-md:max-w-[calc(50%-0.1875rem)]'
            : ''}"
          class:lifted
          class:target={drag?.to === i && !lifted}
          class:active={index === i}
          style:transform={lifted ? `translate(${drag.dx}px, ${drag.dy}px)` : undefined}
        >
          {#if onchange && chips.length > 1}
            <span
              class="grid w-6 shrink-0 touch-none place-items-center rounded-l-lg hover:bg-(--link)/10"
              role="slider"
              tabindex="0"
              aria-label="Reorder {chip.title}"
              title="Drag or use arrow keys to reorder"
              aria-valuemin="1"
              aria-valuemax={chips.length}
              aria-valuenow={position}
              aria-valuetext="Position {position} of {chips.length}"
              onkeydown={(event) => reorder(event, i)}
              onpointerdown={(event) => start(event, i)}
              onpointermove={track}
              onpointerup={track}
              onpointercancel={track}
              onlostpointercapture={track}
            >
              <GripVertical size={16} aria-hidden="true" />
            </span>
          {/if}
          <button
            type="button"
            class="min-h-8 truncate rounded px-1 first:ps-2.5 last:pe-2.5 hover:bg-(--link)/10"
            aria-label={stale(chip) ? `Stale quote: ${chip.title}` : chip.title}
            title={chip.title}
            aria-expanded={index === i}
            onclick={() => toggle(chip, i)}
          >
            {#if chip.passage}
              <span class="flex min-w-0 items-center gap-1.5">
                <Quote size={14} class="shrink-0" aria-hidden="true" />
                <span class="max-w-48 truncate">{chip.title}</span>
                {#if chip.body.trim()}<Pencil size={13} class="shrink-0" aria-label="Has comment" />{/if}
              </span>
            {:else if chip.diff}
              {#if stale(chip)}<span class="me-1 text-(--status-reconnecting)">Stale</span>{/if}
              <FileDiff size={14} class="me-1 inline-block" aria-hidden="true" />{chip.title}
            {:else}
              {chip.title.trim().split(/\s+/, 2).join(' ')}
            {/if}
          </button>
          {#if onchange && !chip.passage}
            <button type="button" class="grid w-8 shrink-0 place-items-center rounded-r-lg hover:bg-(--link)/10" aria-label="Remove {chip.title}" onclick={() => remove(i)}>
              <X size={15} aria-hidden="true" />
            </button>
          {/if}
        </div>
      {/each}
    </div>
    {#if needsReview}
      <div role="alert" class="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-(--status-reconnecting)">
        Review or remove stale quotes before sending.
        <a class="py-1 font-medium text-(--link) underline" href={resolve(reviewQuoteUrl(needsReview).slice(1) as `change-history/${string}/${string}`)}> Review latest </a>
      </div>
    {/if}
    {#if answer}
      <div
        class="text-card-foreground bg-card mt-1.5 rounded-lg p-2.5 [overflow-wrap:anywhere]"
        class:quote-editor={(answer.diff || answer.passage) && onchange}
        class:passage-editor={answer.passage && onchange}
      >
        {#if answer.passage}
          {@const passage = answer.passage}
          <div class="mb-2 flex items-start gap-1">
            <button
              type="button"
              class="min-w-0 flex-1 rounded-r-md border-l-2 border-(--link) px-2 py-1 text-left hover:bg-(--link)/5"
              title="Show original passage"
              onclick={() => jump(answer)}
            >
              <ArrowUpRight size={15} class="float-right ml-1 text-(--link)" aria-hidden="true" />
              <span class="block max-h-28 overflow-auto whitespace-pre-wrap">{passage.excerpt}</span>
            </button>
          </div>
          {#if unavailable === answer.source}
            <p class="text-muted-foreground mb-1 text-xs" role="status">Original passage unavailable</p>
          {/if}
          {#if passage.edited !== undefined}
            <div class="mb-2">
              <span class="text-muted-foreground text-xs">Edited quote</span>
              <div class="whitespace-pre-wrap">{passage.edited}</div>
            </div>
          {/if}
        {:else}
          <div class="text-muted-foreground mb-1 text-xs font-medium">
            {#if answer.diff}
              <span class="text-foreground">{answer.diff.repoLabel} / {answer.diff.oldPath ? `${answer.diff.oldPath} → ` : ''}{answer.diff.path}</span>
              · Snapshots {answer.diff.from} → {answer.diff.to}
            {:else}
              {answer.title}{#if answer.ref !== answer.source}
                · {answer.ref}{/if}
            {/if}
          </div>
        {/if}
        {#if answer.diff}
          <pre
            class="mb-2 max-h-40 overflow-auto rounded-md bg-(--surface-subtle) py-1 font-mono text-xs leading-5 whitespace-pre-wrap">{#each answer.diff.patch.split(/(?<=\n)/) as line, i (i)}<span
                class="block px-2"
                class:added={line.startsWith('+')}
                class:removed={line.startsWith('-')}
                class:text-muted-foreground={i === 0}>{line}</span
              >{/each}</pre>
        {/if}
        {#if onchange}
          <textarea
            class="text-foreground block max-h-40 w-full resize-y rounded-md bg-(--surface-subtle) px-2 py-1.5 text-base md:text-sm"
            bind:this={comment}
            placeholder={answer.passage ? 'Add a comment…' : undefined}
            aria-label={answer.diff || answer.passage ? `Edit comment for ${answer.title}` : `Edit answer for ${answer.title}`}
            rows="2"
            maxlength="8192"
            value={answer.body}
            oninput={(event) => onchange?.(chips.with(index, { ...answer, body: event.currentTarget.value }))}></textarea>
          <div class="mt-1 flex flex-wrap justify-end gap-1 text-(--link)">
            {#if answer.passage}
              <button
                type="button"
                class="hover:bg-destructive/10 me-auto min-h-9 rounded px-2 text-(--error-foreground)"
                onclick={() => {
                  onRemoveQuote?.(index);
                  openSource = undefined;
                }}
              >
                Remove quote
              </button>
              <button type="button" class="min-h-9 rounded px-2 hover:bg-(--link)/10 disabled:opacity-50" disabled={!answer.body} onclick={clearComment}>Clear comment</button>
            {/if}
            {#if !answer.diff && !answer.passage && question(answer.source)}
              <button type="button" class="me-auto min-h-8 rounded px-2 hover:bg-(--link)/10" onclick={showQuestion}>Show question ↑</button>
            {/if}
            {#if !answer.diff && !answer.passage && onPlainText}
              <button
                type="button"
                class="min-h-8 rounded px-2 hover:bg-(--link)/10"
                onclick={() => {
                  onPlainText?.(index);
                  openSource = undefined;
                }}
              >
                Make text
              </button>
            {/if}
            <button type="button" class="min-h-8 rounded px-2 font-medium hover:bg-(--link)/10" onclick={close}>Done</button>
          </div>
        {:else}
          <div class="whitespace-pre-wrap">{answer.body}</div>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  .quote-editor {
    max-height: 40dvh;
    overflow: auto;
    overscroll-behavior: contain;
  }
  .passage-editor {
    border: 1px solid var(--border);
    border-radius: 12px;
    font-size: 13px;
  }
  .passage-editor textarea {
    border: 1px solid color-mix(in srgb, var(--link) 55%, transparent);
  }
  .added {
    background: color-mix(in srgb, var(--status-connected) 12%, transparent);
  }
  .removed {
    background: color-mix(in srgb, var(--status-error) 12%, transparent);
  }
  .replies button {
    cursor: pointer;
  }
  .replies :focus-visible {
    outline: 2px solid var(--link);
    outline-offset: -1px;
  }
  .active {
    background: color-mix(in srgb, var(--link) 18%, transparent);
  }
  [role='slider'] {
    cursor: grab;
    -webkit-touch-callout: none;
  }
  .lifted {
    position: relative;
    z-index: 1;
    background: var(--card);
    box-shadow: 0 2px 8px var(--shadow-color);
  }
  .lifted [role='slider'] {
    cursor: grabbing;
  }
  .target {
    box-shadow: 0 0 0 2px currentColor;
  }
</style>
