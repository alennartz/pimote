import type { PassageQuote } from './rich/interactive/replies.js';

// DOM offsets count characters across inline formatting. The browser also
// inserts visual line breaks between paragraphs when copying the selection.
export function passageRange(row: HTMLElement, quote: PassageQuote): Range | undefined {
  const block = Array.from(row.querySelectorAll<HTMLElement>('[data-passage-block]')).find((node) => node.dataset.passageBlock === quote.block);
  if (!block) {
    return;
  }
  const range = document.createRange();
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + (node.textContent?.length ?? 0);
    if (offset <= quote.start && quote.start < next) {
      range.setStart(node, quote.start - offset);
    }
    if (quote.end <= next) {
      range.setEnd(node, quote.end - offset);
      if (range.toString().replaceAll(/\s+/g, '') === quote.excerpt.replaceAll(/\s+/g, '')) {
        return range;
      }
      return;
    }
    offset = next;
  }
}

export function revealPassage(container: HTMLElement, range: Range) {
  const bounds = container.getBoundingClientRect();
  const rect = range.getBoundingClientRect();
  container.scrollTop += rect.top - bounds.top - Math.max(48, (bounds.height - rect.height) / 2);
  if (typeof Highlight === 'undefined' || !CSS.highlights) {
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    return;
  }
  const highlight = new Highlight(range);
  CSS.highlights.set('quoted-passage', highlight);
  const timer = setTimeout(clear, 3000);
  function clear() {
    clearTimeout(timer);
    if (CSS.highlights.get('quoted-passage') === highlight) {
      CSS.highlights.delete('quoted-passage');
    }
  }
  return clear;
}
