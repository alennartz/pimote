<script lang="ts">
  import { tick } from 'svelte';
  import GripVertical from '@lucide/svelte/icons/grip-vertical';
  import X from '@lucide/svelte/icons/x';
  import type { ReplyChip } from './replies.js';

  let {
    chips,
    onchange,
    onPlainText,
  }: {
    chips: ReplyChip[];
    onchange?: (chips: ReplyChip[]) => void;
    onPlainText?: (index: number) => void;
  } = $props();

  let list = $state<HTMLDivElement>();
  let open = $state<{ index: number; source: string }>();
  const index = $derived(open && chips[open.index]?.source === open.source ? open.index : -1);
  const answer = $derived(chips[index]);

  function question(source: string) {
    return list?.closest('.session-column')?.querySelector<HTMLElement>(`[data-reply-source="${source}"]`);
  }

  function showQuestion() {
    const target = question(answer.source);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'center' });
  }

  function close() {
    list?.children[index]?.querySelector('button')?.focus();
    open = undefined;
  }

  function changeOrder(next: ReplyChip[]) {
    const position = next.indexOf(answer);
    open = position < 0 ? undefined : { index: position, source: answer.source };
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
          class="chip flex max-w-full items-stretch rounded-lg border border-(--link)/30 bg-(--link)/10 text-[13px] font-medium text-(--link) select-none"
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
            aria-label={chip.title}
            title={chip.title}
            aria-expanded={index === i}
            onclick={() => (open = index === i ? undefined : { index: i, source: chip.source })}
          >
            {chip.title.trim().split(/\s+/, 2).join(' ')}
          </button>
          {#if onchange}
            <button type="button" class="grid w-8 shrink-0 place-items-center rounded-r-lg hover:bg-(--link)/10" aria-label="Remove {chip.title}" onclick={() => remove(i)}>
              <X size={15} aria-hidden="true" />
            </button>
          {/if}
        </div>
      {/each}
    </div>
    {#if answer}
      <div class="bg-card text-card-foreground mt-1.5 rounded-lg border p-2.5 [overflow-wrap:anywhere]">
        <div class="text-muted-foreground mb-1 text-xs font-medium">
          {answer.title}{#if answer.ref !== answer.source}
            · {answer.ref}{/if}
        </div>
        {#if onchange}
          <textarea
            class="bg-background text-foreground border-input block max-h-40 w-full resize-y rounded-md border px-2 py-1.5 text-base md:text-sm"
            aria-label="Edit answer for {answer.title}"
            rows="2"
            maxlength="8192"
            value={answer.body}
            oninput={(event) => onchange?.(chips.with(index, { ...answer, body: event.currentTarget.value }))}></textarea>
          <div class="mt-1 flex flex-wrap justify-end gap-1 text-(--link)">
            {#if question(answer.source)}
              <button type="button" class="me-auto min-h-8 rounded px-2 hover:bg-(--link)/10" onclick={showQuestion}>Show question ↑</button>
            {/if}
            {#if onPlainText}
              <button
                type="button"
                class="min-h-8 rounded px-2 hover:bg-(--link)/10"
                onclick={() => {
                  onPlainText?.(index);
                  open = undefined;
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
  .replies button {
    cursor: pointer;
  }
  .replies :focus-visible {
    outline: 2px solid var(--link);
    outline-offset: -1px;
  }
  .active {
    border-color: currentColor;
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
