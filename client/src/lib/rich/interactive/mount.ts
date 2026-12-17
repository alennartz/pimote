import { mount, unmount } from 'svelte';
import Interactive from './Interactive.svelte';
import { parseRecipe } from './parser.js';
import { evaluate } from './recipe.js';
import type { Answers } from './recipe.js';

// Only edited blocks need to survive transcript windowing. Never serialize answers into session history.
const drafts = new Map<string, Answers>();

export type InteractionContext = {
  addToReply?: (text: string) => void;
  key?: string;
  savedKey?: string;
};

export function mountInteractive(target: HTMLElement, source: string, index: number, { addToReply, key, savedKey }: InteractionContext) {
  if (source.length > 32_768) {
    return;
  }
  const local = key && `${key}:${index}:${source}`;
  const identity = savedKey ? `${savedKey}:${index}:${source}` : local;
  function remember(answers?: Answers) {
    if (!identity) {
      return;
    }
    drafts.delete(identity);
    if (answers) {
      drafts.set(identity, answers);
      if (drafts.size > 48) {
        const oldest = drafts.keys().next();
        if (!oldest.done) {
          drafts.delete(oldest.value);
        }
      }
    }
  }
  try {
    const statements = parseRecipe(source);
    // A streamed message gets a persistent entry ID on settlement. Migrate any
    // in-progress answer before a later resync replaces the local row keys.
    if (savedKey && local && drafts.has(local)) {
      remember(drafts.get(local));
      drafts.delete(local);
    }
    const initial = evaluate(statements, identity ? drafts.get(identity) : undefined);
    const component = mount(Interactive, { target, props: { statements, initial, remember, addToReply } });
    return () => void unmount(component);
  } catch {
    // Malformed or unsupported recipes stay readable as fenced source.
    return;
  }
}
