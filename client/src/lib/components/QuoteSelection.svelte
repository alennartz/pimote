<script lang="ts">
  import { shouldAddQuote } from '#lib/quote-shortcuts.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import Quote from '@lucide/svelte/icons/quote';
  import { MAX_QUOTE_LENGTH, passageChip, type ReplyChip } from '#lib/rich/interactive/replies.js';

  let { container, addToReply }: { container: HTMLElement; addToReply: (chip: ReplyChip) => boolean | Promise<true | string> } = $props();
  let draft = $state.raw<{ chip: ReplyChip; range: Range }>();
  let comment = $state('');
  let adding = $state(false);
  let error = $state('');
  let selection = $state.raw<{ block: HTMLElement; range: Range; excerpt: string; x: number; y: number }>();

  function update() {
    if (draft) return;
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
    const touch = isMobileViewport() || window.matchMedia?.('(pointer: coarse)').matches;
    const above = rect.top - 50;
    const below = rect.bottom + (touch ? 24 : 14);
    const showBelow = (touch && below + 48 <= bounds.bottom) || above < bounds.top + 4;
    const x = Math.max(bounds.left + 52, Math.min(rect.left + rect.width / 2, bounds.right - 52));
    const y = Math.max(bounds.top + 4, Math.min(showBelow ? below : above, bounds.bottom - 48));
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
    const { passageConversation: conversationId, passageMessage: message, passageBlock: key } = block.dataset;
    if (!conversationId || !message || !key || !container.contains(block) || !block.contains(range.commonAncestorContainer)) return;
    const before = document.createRange();
    before.selectNodeContents(block);
    before.setEnd(range.startContainer, range.startOffset);
    const start = before.toString().length;
    const end = start + range.toString().length;
    if (start === end) return;
    draft = { chip: passageChip({ conversationId, message, block: key, start, end, excerpt }), range: range.cloneRange() };
    comment = '';
    error = '';
    selection = undefined;
    window.getSelection()?.removeAllRanges();
  }

  function anchor(editor: HTMLFormElement) {
    const viewport = window.visualViewport;
    function place() {
      if (!draft) return;
      const rect = draft.range.getBoundingClientRect();
      const bounds = container.getBoundingClientRect();
      const left = Math.max(bounds.left, viewport?.offsetLeft ?? 0) + 8;
      const right = Math.min(bounds.right, viewport ? viewport.offsetLeft + viewport.width : window.innerWidth) - 8;
      // The keyboard can shrink the visible area without resizing the reader.
      const top = (viewport?.offsetTop ?? 0) + 8;
      const bottom = top + (viewport?.height ?? window.innerHeight) - 16;
      editor.style.maxWidth = `${right - left}px`;
      editor.style.maxHeight = `${bottom - top}px`;
      const { width, height } = editor.getBoundingClientRect();
      let minY = Math.max(bounds.top + 8, top);
      let maxY = Math.min(bounds.bottom - 8, bottom) - height;
      if (minY > maxY) {
        minY = top;
        maxY = bottom - height;
      }
      const below = rect.bottom + 8;
      const above = rect.top - height - 8;
      const y = below <= maxY || above < minY ? below : above;
      editor.style.left = `${Math.max(left, Math.min(rect.left, right - width))}px`;
      editor.style.top = `${Math.max(minY, Math.min(y, maxY))}px`;
    }
    place();
    editor.querySelector('textarea')?.focus({ preventScroll: true });
    editor.addEventListener('keydown', keydown);
    const observer = new ResizeObserver(place);
    observer.observe(container);
    observer.observe(editor);
    container.addEventListener('scroll', place, true);
    viewport?.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    return {
      destroy() {
        editor.removeEventListener('keydown', keydown);
        observer.disconnect();
        container.removeEventListener('scroll', place, true);
        viewport?.removeEventListener('resize', place);
        viewport?.removeEventListener('scroll', place);
      },
    };
  }

  async function attach() {
    if (!draft || adding) return;
    adding = true;
    try {
      const result = await addToReply({ ...draft.chip, body: comment });
      if (result === true) draft = undefined;
      else error = result || 'Clear the command before adding to your reply.';
    } finally {
      adding = false;
    }
  }

  function keydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' && event.key !== 'Enter') return;
    event.stopPropagation();
    if (event.isComposing || adding) return;
    if (event.key === 'Escape') draft = undefined;
    else if (event.target instanceof HTMLTextAreaElement && shouldAddQuote(event)) void attach();
    else return;
    event.preventDefault();
  }
</script>

<svelte:document onselectionchange={update} />
<svelte:window onresize={update} />

{#if draft}
  <form
    use:anchor
    aria-label="Quote passage"
    class="bg-popover text-popover-foreground border-border fixed z-40 grid w-96 gap-2 overflow-auto overscroll-contain rounded-xl border p-3 text-sm shadow-lg"
    onsubmit={(event) => {
      event.preventDefault();
      void attach();
    }}
  >
    <blockquote class="max-h-16 overflow-auto border-l-2 border-(--link) pl-2 [overflow-wrap:anywhere] whitespace-pre-wrap">{draft.chip.passage?.excerpt}</blockquote>
    <textarea
      class="block w-full resize-none rounded-md border border-(--link)/55 bg-(--surface-subtle) px-2 py-1.5 text-base md:text-sm"
      aria-label="Comment on quote"
      placeholder="Add a comment…"
      rows="2"
      maxlength="8192"
      readonly={adding}
      bind:value={comment}></textarea>
    {#if error}<p role="alert" class="text-xs text-(--error-foreground)">{error}</p>{/if}
    <div class="flex justify-end gap-2">
      <button type="button" class="hover:bg-accent min-h-10 rounded-lg px-3" disabled={adding} onclick={() => (draft = undefined)}>Cancel</button>
      <button type="submit" class="bg-primary text-primary-foreground min-h-10 rounded-lg px-3 font-medium disabled:opacity-50" disabled={adding}>Add to reply</button>
    </div>
  </form>
{:else if selection}
  <button
    type="button"
    class="bg-popover text-popover-foreground border-border hover:bg-accent fixed z-40 flex min-h-11 -translate-x-1/2 items-center gap-1.5 rounded-xl border px-3.5 text-sm font-medium shadow-lg select-none"
    style:left={selection.x + 'px'}
    style:top={selection.y + 'px'}
    onpointerdown={(event) => event.preventDefault()}
    onclick={quote}
    disabled={selection.excerpt.length > MAX_QUOTE_LENGTH}
  >
    <Quote size={16} aria-hidden="true" />
    {selection.excerpt.length > MAX_QUOTE_LENGTH ? 'Select less text' : 'Quote'}
  </button>
{/if}
