import { decodeReply, encodeReply, splitAttachments, withAttachments } from '@pimote/shared';
import type { PassageQuote, ReplyChip } from '@pimote/shared';

export { MAX_QUOTE_LENGTH, decodeReply, encodeReply, type DiffQuote, type PassageSource, type PassageQuote, type ReplyChip } from '@pimote/shared';

export type ShowPassage = (quote: PassageQuote) => Promise<boolean>;

export function passageChip(passage: PassageQuote): ReplyChip {
  const source = `passage:${crypto.randomUUID()}`;
  const line = passage.excerpt.trim().replaceAll(/\s+/g, ' ');
  const title = line.length > 48 ? line.slice(0, 47).toWellFormed().trimEnd() + '…' : line;
  return { source, ref: source, title, body: '', passage };
}

export function replyParts(message: string) {
  const { text, files } = splitAttachments(message);
  return { ...decodeReply(text), files };
}

export function joinDrafts(drafts: ReadonlyArray<string>) {
  const parts = drafts.map(replyParts);
  const chips = parts.flatMap((part) => part.chips);
  // A recalled message and the current draft can both contain the same quote.
  // Each copy must have its own review link.
  const seen = new Set<string>();
  for (const chip of chips) {
    if (!chip.diff && !chip.passage) {
      continue;
    }
    if (seen.has(chip.source)) {
      chip.source = `${chip.diff ? 'diff' : 'passage'}:${crypto.randomUUID()}`;
      chip.ref = chip.source;
    }
    seen.add(chip.source);
  }
  const text = parts.flatMap((part) => (part.text ? [part.text] : [])).join('\n');
  return withAttachments(
    encodeReply(chips, text),
    parts.flatMap(({ files }) => files),
  );
}

export function replyPreview(message: string) {
  const { chips, text, files } = replyParts(message);
  return [...chips.map((chip) => `[${chip.title}]`), text, ...files.map((file) => `[${file.name}]`)].filter(Boolean).join(' ');
}
