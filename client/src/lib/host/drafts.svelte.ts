import { SvelteSet } from 'svelte/reactivity';
import { androidHost } from './index.js';

const dirty = new SvelteSet<symbol>();

/** Each mounted editor contributes its own guard to native server switching. */
export function guardHostDraft(hasDraft: () => boolean): void {
  if (!androidHost) {
    return;
  }
  const editor = Symbol();
  const unsent = $derived(hasDraft());
  $effect(() => {
    if (!unsent) {
      return;
    }
    dirty.add(editor);
    return () => {
      dirty.delete(editor);
    };
  });
}

export function hasHostDrafts(): boolean {
  return dirty.size > 0;
}
