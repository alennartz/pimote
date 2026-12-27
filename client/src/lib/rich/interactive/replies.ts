import { attachmentPreview, splitAttachments, withAttachments } from '@pimote/shared';
import type { ChangeQuoteRef } from '@pimote/shared';

export const MAX_QUOTE_LENGTH = 16_384;

export interface DiffQuote extends ChangeQuoteRef {
  sessionId: string;
  repoLabel: string;
  path: string;
  oldPath?: string;
  patch: string;
}

export interface PassageSource {
  sessionId: string;
  message: string;
  block: string;
}

export interface PassageQuote extends PassageSource {
  start: number;
  end: number;
  excerpt: string;
  edited?: string;
}

export type ShowPassage = (quote: PassageQuote) => Promise<boolean>;

export type ReplyChip = { source: string; ref: string; title: string; body: string; diff?: DiffQuote; passage?: PassageQuote };

export function passageChip(passage: PassageQuote): ReplyChip {
  const source = `passage:${crypto.randomUUID()}`;
  const line = passage.excerpt.trim().replaceAll(/\s+/g, ' ');
  const title = line.length > 48 ? line.slice(0, 47).toWellFormed().trimEnd() + '…' : line;
  return { source, ref: source, title, body: '', passage };
}

function escapeXml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function unescapeXml(value: string) {
  return value.replaceAll('&quot;', '"').replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
}

function tag(chip: ReplyChip) {
  const attrs = `ref="${escapeXml(chip.ref)}" source="${escapeXml(chip.source)}" title="${escapeXml(chip.title)}"`;
  const p = chip.passage;
  if (p) {
    const anchor = `session="${escapeXml(p.sessionId)}" message="${escapeXml(p.message)}" block="${escapeXml(p.block)}" start="${p.start}" end="${p.end}"`;
    const edit = p.edited === undefined ? '' : `\n<edited>${escapeXml(p.edited)}</edited>`;
    return `<passage ${attrs} ${anchor}>\n<excerpt>${escapeXml(p.excerpt)}</excerpt>${edit}\n<comment>${escapeXml(chip.body)}</comment>\n</passage>`;
  }
  const d = chip.diff;
  if (!d) {
    return `<answer ${attrs}>${escapeXml(chip.body)}</answer>`;
  }
  const range = `session="${escapeXml(d.sessionId)}" history="${escapeXml(d.historyId)}" from="${d.from}" to="${d.to}" revision="${escapeXml(d.revision.digest)}"`;
  const file = `repo="${escapeXml(d.repoId)}" key="${escapeXml(d.fileKey)}" checkout="${escapeXml(d.repoLabel)}" path="${escapeXml(d.path)}"`;
  const rename = d.oldPath ? ` oldPath="${escapeXml(d.oldPath)}"` : '';
  return `<diff ${attrs} ${range} ${file}${rename}>\n<patch>${escapeXml(d.patch)}</patch>\n<comment>${escapeXml(chip.body)}</comment>\n</diff>`;
}

export function encodeReply(chips: ReadonlyArray<ReplyChip>, text: string): string {
  if (!chips.length) {
    return text;
  }
  return chips.map(tag).join('\n') + (text ? `\n\n${text}` : '');
}

function readDiff(match: RegExpExecArray): DiffQuote | undefined {
  const [, sessionId, historyId, from, to, digest, repoId, fileKey, repoLabel, path, oldPath, patch] = match;
  if (!Number.isSafeInteger(+from) || !Number.isSafeInteger(+to) || +from >= +to) {
    return;
  }
  return {
    sessionId: unescapeXml(sessionId),
    historyId: unescapeXml(historyId),
    from: +from,
    to: +to,
    revision: { through: +to, digest: unescapeXml(digest) },
    repoId: unescapeXml(repoId),
    fileKey: unescapeXml(fileKey),
    repoLabel: unescapeXml(repoLabel),
    path: unescapeXml(path),
    ...(oldPath && { oldPath: unescapeXml(oldPath) }),
    patch: unescapeXml(patch),
  };
}

function readPassage(match: RegExpExecArray): PassageQuote | undefined {
  const [, sessionId, message, block, start, end, excerpt, edited] = match;
  if (!/^(entry|row):.+/.test(message) || !Number.isSafeInteger(+start) || !Number.isSafeInteger(+end) || +start >= +end) {
    return;
  }
  const text = unescapeXml(excerpt);
  const edit = edited === undefined ? undefined : unescapeXml(edited);
  if (!text.trim() || text.length > MAX_QUOTE_LENGTH || (edit && edit.length > MAX_QUOTE_LENGTH)) {
    return;
  }
  return {
    sessionId: unescapeXml(sessionId),
    message: unescapeXml(message),
    block: unescapeXml(block),
    start: +start,
    end: +end,
    excerpt: text,
    ...(edit !== undefined && { edited: edit }),
  };
}

// Only consume a canonical prefix. Quoted markup, malformed answers and the user's
// own prose are not an instruction to parse or render arbitrary XML.
export function decodeReply(message: string) {
  const chips: Array<ReplyChip> = [];
  if (!message.startsWith('<answer ') && !message.startsWith('<diff ') && !message.startsWith('<passage ')) {
    return { chips, text: message };
  }
  const prefix = /<(answer|diff|passage) ref="([\w.:-]{1,96})" source="([\w.:-]{1,96})" title="([^"<>\r\n]+)"/y;
  const answer = />([^<]*)<\/answer>/y;
  const quote =
    / session="([^"<>]+)" history="([^"<>]+)" from="(\d+)" to="(\d+)" revision="([^"<>]+)" repo="([^"<>]+)" key="([^"<>]+)" checkout="([^"<>]*)" path="([^"<>]+)"(?: oldPath="([^"<>]+)")?>\n<patch>([^<]+)<\/patch>\n<comment>([^<]*)<\/comment>\n<\/diff>/y;
  const passageFields =
    / session="([^"<>]+)" message="([^"<>]+)" block="([^"<>]+)" start="(\d+)" end="(\d+)">\n<excerpt>([^<]+)<\/excerpt>(?:\n<edited>([^<]*)<\/edited>)?\n<comment>([^<]*)<\/comment>\n<\/passage>/y;
  let offset = 0;
  while (offset < message.length) {
    prefix.lastIndex = offset;
    const match = prefix.exec(message);
    if (!match) {
      break;
    }
    const [, kind, ref, source, title] = match;
    const content = kind === 'diff' ? quote : kind === 'passage' ? passageFields : answer;
    content.lastIndex = prefix.lastIndex;
    const fields = content.exec(message);
    if (!fields) {
      break;
    }
    const diff = kind === 'diff' ? readDiff(fields) : undefined;
    if (kind === 'diff' && (!diff || diff.patch.length > MAX_QUOTE_LENGTH)) {
      break;
    }
    const passage = kind === 'passage' ? readPassage(fields) : undefined;
    if (kind === 'passage' && !passage) {
      break;
    }
    const chip: ReplyChip = { ref, source, title: unescapeXml(title), body: unescapeXml(fields.at(-1) ?? ''), ...(diff && { diff }), ...(passage && { passage }) };
    if (chip.title.length > 200 || chip.body.length > 8192 || tag(chip) !== message.slice(offset, content.lastIndex)) {
      break;
    }
    chips.push(chip);
    offset = content.lastIndex;
    if (offset === message.length || message.startsWith('\n\n', offset)) {
      return { chips, text: message.slice(offset + 2) };
    }
    if (message[offset] !== '\n') {
      break;
    }
    offset++;
  }
  return { chips: [], text: message };
}

export function joinDrafts(drafts: ReadonlyArray<string>) {
  const messages = drafts.map(splitAttachments);
  const parts = messages.map(({ text }) => decodeReply(text));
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
    messages.flatMap(({ files }) => files),
  );
}

export function replyPreview(message: string) {
  const { chips, text } = decodeReply(attachmentPreview(message));
  return [...chips.map((chip) => `[${chip.title}]`), text].filter(Boolean).join(' ');
}
