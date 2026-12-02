import { createToolArgumentStream } from './tool-argument-stream.js';

/**
 * Edit tool diff rendering helpers.
 *
 * The display of edit tool calls bypasses the streaming-markdown pipeline
 * entirely — it renders directly from structured entries via
 * `EditDiffBlock.svelte`. This avoids the append-only contract imposed by
 * smd and lets us color each `-`/`+` line the moment it arrives, rather
 * than waiting for a closing fence.
 *
 * Two producers of entries:
 *
 *   - Finalized path: `content.args.edits` is already an array of
 *     `{ oldText, newText }`. Pass it straight to the component.
 *   - Streaming path: `createEditDiffStreamer()` consumes raw JSON deltas
 *     from `content.text` and exposes a live `entries` array that grows
 *     character-by-character as values come in.
 *
 * `buildEditLines()` turns one entry into the per-line rendering shape
 * used by the component; it's also the natural unit test surface.
 */

export interface EditArgs {
  path: string;
  edits: Array<{ oldText: string; newText: string }>;
}

export interface EditEntry {
  oldText: string;
  newText: string;
}

/** Kind of diff line, maps 1:1 to highlight.js diff-language span classes. */
export type EditLineKind = 'deletion' | 'addition';

export interface EditLine {
  kind: EditLineKind;
  /** Full line text including the `- ` or `+ ` prefix. */
  text: string;
}

/**
 * Turn one edit entry into an ordered list of diff lines.
 *
 * - Every line of `oldText` becomes a `deletion` line with a `- ` prefix.
 * - Every line of `newText` becomes an `addition` line with a `+ ` prefix.
 * - Empty `oldText`/`newText` contributes no lines on that side.
 * - An entry with both sides empty produces an empty array.
 *
 * Splitting on `\n` means a trailing newline produces a trailing empty
 * line (prefix only). This matches how the previous markdown renderer
 * behaved and is what users see when they stream an oldText value like
 * `"a\n"` mid-edit.
 */
export function buildEditLines(entry: EditEntry): Array<EditLine> {
  const lines: Array<EditLine> = [];
  if (entry.oldText !== '') {
    for (const line of entry.oldText.split('\n')) {
      lines.push({ kind: 'deletion', text: `- ${line}` });
    }
  }
  if (entry.newText !== '') {
    for (const line of entry.newText.split('\n')) {
      lines.push({ kind: 'addition', text: `+ ${line}` });
    }
  }
  return lines;
}

export interface EditDiffStreamer {
  /** Push the next chunk of raw JSON text received from the wire. */
  write(jsonDelta: string): void;
  /**
   * Live view of parsed entries. The returned array is the same reference
   * each time; callers that need reactivity should copy it or snapshot
   * individual fields when updating Svelte state.
   */
  readonly entries: ReadonlyArray<EditEntry>;
  /** Release parser resources. Safe to call multiple times. */
  dispose(): void;
}

export function createEditDiffStreamer(): EditDiffStreamer {
  const entries: Array<EditEntry> = [];
  const stream = createToolArgumentStream(['$.edits.*.oldText', '$.edits.*.newText'], ({ key, value, stack }) => {
    if (key !== 'oldText' && key !== 'newText') {
      return;
    }
    const index = stack.at(-1)?.key;
    if (typeof index !== 'number') {
      return;
    }
    while (entries.length <= index) {
      entries.push({ oldText: '', newText: '' });
    }
    entries[index][key] = typeof value === 'string' ? value : '';
  });
  return { ...stream, entries };
}
