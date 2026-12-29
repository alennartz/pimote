import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';

export function shouldAddQuote(event: KeyboardEvent): boolean {
  return event.key === 'Enter' && !event.shiftKey && (event.ctrlKey || event.metaKey || (!event.altKey && !isMobileViewport()));
}
