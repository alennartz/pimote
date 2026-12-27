<script lang="ts">
  import Quote from '@lucide/svelte/icons/quote';
  import { MAX_QUOTE_LENGTH, passageChip, type ReplyChip } from '#lib/rich/interactive/replies.js';

  let { container, addToReply }: { container: HTMLElement; addToReply: (chip: ReplyChip) => void } = $props();
  let selection = $state.raw<{ block: HTMLElement; range: Range; excerpt: string; x: number; y: number }>();

  function update() {
    selection = undefined;
    const selected = window.getSelection();
    if (!selected?.rangeCount || selected.isCollapsed) return;
    const range = selected.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const element = node instanceof Element ? node : node.parentElement;
    const block = element?.closest<HTMLElement>('[data-passage-block]');
    if (!block || !container.contains(block) || element?.closest('button, input, textarea, [contenteditable]')) return;
    const excerpt = selected.toString().trim();
    if (!excerpt) return;
    const rect = range.getBoundingClientRect();
    const bounds = container.getBoundingClientRect();
    if (rect.bottom < bounds.top || rect.top > bounds.bottom) return;
    const below = rect.top < bounds.top + 52 || window.matchMedia?.('(pointer: coarse)').matches;
    const x = Math.max(bounds.left + 52, Math.min(rect.left + rect.width / 2, bounds.right - 52));
    const y = Math.max(bounds.top + 4, Math.min(below ? rect.bottom + 14 : rect.top - 46, bounds.bottom - 44));
    selection = { block, range, excerpt, x, y };
  }

  $effect(() => {
    const scroller = container;
    scroller.addEventListener('scroll', reposition, true);
    return () => scroller.removeEventListener('scroll', reposition, true);
  });

  function reposition() {
    if (selection) update();
  }

  function quote() {
    if (!selection) return;
    const { block, range, excerpt } = selection;
    const { passageSession: sessionId, passageMessage: message, passageBlock: key } = block.dataset;
    if (!sessionId || !message || !key || !container.contains(block) || !block.contains(range.commonAncestorContainer)) return;
    const before = document.createRange();
    before.selectNodeContents(block);
    before.setEnd(range.startContainer, range.startOffset);
    const start = before.toString().length;
    const end = start + range.toString().length;
    if (start === end) return;
    window.getSelection()?.removeAllRanges();
    selection = undefined;
    addToReply(passageChip({ sessionId, message, block: key, start, end, excerpt }));
  }
</script>

<svelte:document onselectionchange={update} />
<svelte:window onresize={update} />

{#if selection}
  <button
    type="button"
    class="bg-popover text-popover-foreground border-border hover:bg-accent fixed z-40 flex min-h-10 -translate-x-1/2 items-center gap-2 rounded-xl border px-3.5 text-sm font-medium shadow-lg select-none"
    style:left={selection.x + 'px'}
    style:top={selection.y + 'px'}
    onpointerdown={(event) => event.preventDefault()}
    onclick={quote}
    disabled={selection.excerpt.length > MAX_QUOTE_LENGTH}
  >
    <Quote size={15} aria-hidden="true" />
    {selection.excerpt.length > MAX_QUOTE_LENGTH ? 'Select less text' : 'Quote'}
  </button>
{/if}
