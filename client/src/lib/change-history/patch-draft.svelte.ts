import type { ReviewFeedback } from './feedback.js';
import type { PatchLine } from './patch.js';
import { patchLineLabel } from './patch.js';

type Selection = Readonly<{
  key: string;
  replacing?: string;
  hunkIndex: number;
  anchor: number;
  head: number | undefined;
  title: string;
}>;

export function selectedLines(lines: ReadonlyArray<PatchLine>, { anchor, head }: Pick<Selection, 'anchor' | 'head'>): ReadonlyArray<PatchLine> {
  return head === undefined ? lines : lines.slice(Math.min(anchor, head), Math.max(anchor, head) + 1);
}

/** Lives with the review, not a particular mount of its (possibly virtualized) patch. */
export class PatchDraft {
  selection = $state.raw<Selection>();
  comment = $state('');
  error = $state<string>();

  select(feedback: ReviewFeedback, filename: string, hunkIndex: number, lines: ReadonlyArray<PatchLine>, line?: PatchLine): void {
    const previous = this.selection;
    const replacing = feedback.replacing?.title;
    const head = line ? lines.indexOf(line) : undefined;
    const extend = previous && previous.key === feedback.selectionKey && previous.replacing === replacing && previous.hunkIndex === hunkIndex && previous.head !== undefined;
    const anchor = head !== undefined && extend ? previous.anchor : (head ?? 0);
    const selected = selectedLines(lines, { anchor, head });
    if (!previous || previous.replacing !== replacing) {
      this.comment = feedback.replacing?.comment ?? '';
    }
    this.error = undefined;
    this.selection = { key: feedback.selectionKey, replacing, hunkIndex, anchor, head, title: `${filename} · ${patchLineLabel(selected)}` };
  }

  clear(): void {
    this.selection = undefined;
    this.comment = '';
    this.error = undefined;
  }
}
