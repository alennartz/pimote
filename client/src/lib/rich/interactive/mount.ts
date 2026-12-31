import { mount, unmount } from 'svelte';
import Interactive from './Interactive.svelte';
import { parseRecipe } from './parser.js';
import { evaluate } from './recipe.js';
import type { Answers } from './recipe.js';
import type { ReplyChip } from './replies.js';

// Only edited or staged blocks need to survive transcript windowing.
type Draft = { recipe: string; answers?: Answers; source: string };
const drafts = new Map<string, Draft>();

export function snapshotInteractions(keys: Array<string>) {
  return [...drafts].filter(([id]) => keys.some((key) => id.startsWith(key + ':')));
}

export function restoreInteractions(entries: Array<[string, Draft]>) {
  for (const [key, draft] of entries) {
    drafts.set(key, draft);
  }
}

function fenceSource(key: string, index: number) {
  // FNV-1a keeps the conversation and transcript keys out of the sent message.
  let hash = 0xcb_f2_9c_e4_84_22_23_25n;
  for (let i = 0; i < key.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(key.charCodeAt(i))) * 0x1_00_00_00_01_b3n);
  }
  return `q${hash.toString(36)}:${index + 1}`;
}

export type InteractionContext = {
  addToReply?: (chip: ReplyChip) => void;
  key?: string;
  savedKey?: string;
};

// Keep the aggregate rendering bound of six full-size recipes, but let
// smaller interactions share the space. Ordinals identify fences, not cost.
export function interactiveRenderer(context: InteractionContext) {
  const budget = { rows: 2400, views: 192 };
  let ordinal = 0;
  return (target: HTMLElement, source: string) => {
    const index = ordinal++;
    if (index >= 32 || budget.views === 0) {
      return;
    }
    return mountInteractive(target, source, index, context, budget);
  };
}

function mountInteractive(target: HTMLElement, source: string, index: number, { addToReply, key, savedKey }: InteractionContext, budget: { rows: number; views: number }) {
  if (source.length > 32_768) {
    return;
  }
  const local = key && `${key}:${index}`;
  const identity = savedKey ? `${savedKey}:${index}` : local;
  const pending = savedKey && local ? drafts.get(local) : undefined;
  const draft = pending ?? (identity ? drafts.get(identity) : undefined);
  // The chip belongs to the fence; only restore controls for an unchanged recipe.
  const replySource = draft?.source ?? fenceSource(savedKey ?? key ?? '', index);
  const previous = draft?.recipe === source ? draft.answers : undefined;
  function remember(answers?: Answers) {
    if (!identity) {
      return;
    }
    drafts.delete(identity);
    drafts.set(identity, { recipe: source, answers, source: replySource });
    if (drafts.size > 48) {
      const oldest = drafts.keys().next();
      if (!oldest.done) {
        drafts.delete(oldest.value);
      }
    }
  }
  try {
    const statements = parseRecipe(source);
    // A streamed message gets a persistent entry ID on settlement. Migrate any
    // in-progress answer before a later resync replaces the local row keys.
    if (pending && local) {
      drafts.delete(local);
      remember(previous);
    }
    const initial = evaluate(statements, previous);
    if (initial.rowCount > budget.rows || initial.views.length > budget.views) {
      return;
    }
    const component = mount(Interactive, { target, props: { statements, initial, remember, replySource, addToReply } });
    budget.rows -= initial.rowCount;
    budget.views -= initial.views.length;
    return () => void unmount(component);
  } catch {
    // Malformed or unsupported recipes stay readable as fenced source.
    return;
  }
}
