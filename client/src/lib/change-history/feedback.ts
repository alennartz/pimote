import { MAX_DIFF_QUOTES } from '@pimote/shared';
import { decodeReply, encodeReply, MAX_QUOTE_LENGTH } from '../rich/interactive/replies.js';
import type { DiffQuote, ReplyChip } from '../rich/interactive/replies.js';
import type { PatchDraft } from './patch-draft.svelte.js';
import { patchLineLabel } from './patch.js';
import type { PatchLine } from './patch.js';
import type { ReviewState } from './review.svelte.js';
import { reviewHref } from './route.js';

export interface ReviewFeedback {
  readonly draft: PatchDraft;
  readonly count: number;
  readonly canQuote: boolean;
  readonly selectionKey: string;
  readonly replacing?: { title: string; comment: string; cancel(): void };
  openReply(): void;
  add(lines: ReadonlyArray<PatchLine>, comment: string): string | undefined;
}

export function reviewQuoteUrl(chip: ReplyChip): string {
  if (!chip.diff) {
    throw new Error('Not a diff quote');
  }
  const { conversationId, historyId, repoId } = chip.diff;
  return `${reviewHref(conversationId, historyId, [repoId])}&quote=${encodeURIComponent(chip.source)}`;
}

export function findQuote(draft: string, state: ReviewState, source: string | null) {
  if (!source) {
    return;
  }
  return decodeReply(draft).chips.find((chip) => chip.source === source && chip.diff?.conversationId === state.conversationId && chip.diff.historyId === state.historyId);
}

function excerpt(lines: ReadonlyArray<PatchLine>): string {
  const header = (['beforeLine', 'afterLine'] as const).flatMap((side) => {
    const numbered = lines.filter((line) => line[side] !== null);
    return numbered.length ? [`${side === 'beforeLine' ? '-' : '+'}${numbered[0][side]},${numbered.length}`] : [];
  });
  const patch = lines.map((line) => {
    const marker = line.kind === 'addition' ? '+' : line.kind === 'deletion' ? '-' : ' ';
    return marker + line.text + (line.noNewline ? '\n\\ No newline at end of file' : '');
  });
  return [`@@ ${header.join(' ')} @@`, ...patch].join('\n');
}

function quoteTarget(state: ReviewState): Omit<DiffQuote, 'patch'> | undefined {
  const { conversationId, historyId, history, from, to, comparison, revision, selectedFile } = state;
  const end = history?.points.at(-1);
  if (!end || end.id !== to || !revision || revision.through !== to || end.anchor.kind !== 'available' || end.anchor.branch !== 'current') {
    return;
  }
  if (from === null || from >= to || !selectedFile || comparison?.from !== from || comparison.to !== to || state.patch?.kind !== 'text') {
    return;
  }
  if (state.loading || state.comparing || state.patchLoading || state.error) {
    return;
  }
  const { repoId, fileKey } = selectedFile;
  const repo = comparison.repositories.find((item) => item.checkoutId === repoId);
  const file = repo?.kind === 'available' && repo.files.find((item) => item.key === fileKey);
  const checkout = history?.scope.find((item) => item.id === repoId);
  if (!file || file.content !== 'text' || !checkout || end.availability[repoId] !== 'available') {
    return;
  }
  return { conversationId, historyId, repoId, fileKey, from, to, revision, repoLabel: checkout.label, path: file.path, oldPath: file.oldPath };
}

interface ReplyTarget {
  read(): string | undefined;
  write(message: string): void;
  open(): void;
  finishReplacement(): void;
}

export function reviewFeedback(state: ReviewState, draft: PatchDraft, replacing: ReplyChip | undefined, reply: ReplyTarget): ReviewFeedback {
  const target = quoteTarget(state);
  const selectionKey = JSON.stringify([state.historyId, state.revision?.digest, state.from, state.to, state.selectedFile?.repoId, state.selectedFile?.fileKey]);
  return {
    draft,
    selectionKey,
    canQuote: !!target,
    get count() {
      return decodeReply(reply.read() ?? '').chips.filter((chip) => chip.diff).length;
    },
    openReply: () => reply.open(),
    replacing: replacing && { title: replacing.title, comment: replacing.body, cancel: () => reply.finishReplacement() },
    add(lines, comment) {
      const message = reply.read();
      if (message === undefined) {
        return 'The conversation is no longer open.';
      }
      if (!target || draft.selection?.key !== selectionKey || !lines.length) {
        return 'Select lines in the latest diff.';
      }
      if (!comment.trim() || comment.length > 8192) {
        return 'Enter a comment of up to 8,192 characters.';
      }
      const patch = excerpt(lines);
      if (patch.length > MAX_QUOTE_LENGTH) {
        return 'This quote is too large. Select fewer lines.';
      }
      const { chips, text } = decodeReply(message);
      if (/^[!/]/.test(text.trimStart())) {
        return 'Clear the command in your reply before adding a quote.';
      }
      if (!replacing && chips.filter((chip) => chip.diff).length >= MAX_DIFF_QUOTES) {
        return `A reply can include at most ${MAX_DIFF_QUOTES} diff quotes.`;
      }
      const source = replacing?.source ?? `diff:${crypto.randomUUID()}`;
      const filename =
        target.path
          .split('/')
          .at(-1)
          ?.replaceAll(/[\r\n]/g, ' ') ?? '';
      const title = `${filename.slice(-140)} · ${patchLineLabel(lines)}`;
      const chip = { source, ref: source, title, body: comment, diff: { ...target, patch } };
      if (replacing) {
        const index = chips.findIndex((item) => item.diff && item.source === source);
        if (index < 0) {
          return 'The original quote is no longer in your reply.';
        }
        chips[index] = chip;
      } else {
        chips.push(chip);
      }
      reply.write(encodeReply(chips, text));
      if (replacing) {
        reply.finishReplacement();
      }
    },
  };
}
