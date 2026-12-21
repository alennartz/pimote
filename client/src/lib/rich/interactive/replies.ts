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

export type ReplyChip = { source: string; ref: string; title: string; body: string; diff?: DiffQuote };

function escapeXml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function unescapeXml(value: string) {
  return value.replaceAll('&quot;', '"').replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
}

function tag(chip: ReplyChip) {
  const attrs = `ref="${escapeXml(chip.ref)}" source="${escapeXml(chip.source)}" title="${escapeXml(chip.title)}"`;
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

// Only consume a canonical prefix. Quoted markup, malformed answers and the user's
// own prose are not an instruction to parse or render arbitrary XML.
export function decodeReply(message: string) {
  const chips: Array<ReplyChip> = [];
  if (!message.startsWith('<answer ') && !message.startsWith('<diff ')) {
    return { chips, text: message };
  }
  const prefix = /<(answer|diff) ref="([\w.:-]{1,96})" source="([\w.:-]{1,96})" title="([^"<>\r\n]+)"/y;
  const answer = />([^<]*)<\/answer>/y;
  const quote =
    / session="([^"<>]+)" history="([^"<>]+)" from="(\d+)" to="(\d+)" revision="([^"<>]+)" repo="([^"<>]+)" key="([^"<>]+)" checkout="([^"<>]*)" path="([^"<>]+)"(?: oldPath="([^"<>]+)")?>\n<patch>([^<]+)<\/patch>\n<comment>([^<]*)<\/comment>\n<\/diff>/y;
  let offset = 0;
  while (offset < message.length) {
    prefix.lastIndex = offset;
    const match = prefix.exec(message);
    if (!match) {
      break;
    }
    const [, kind, ref, source, title] = match;
    const content = kind === 'diff' ? quote : answer;
    content.lastIndex = prefix.lastIndex;
    const fields = content.exec(message);
    if (!fields) {
      break;
    }
    const diff = kind === 'diff' ? readDiff(fields) : undefined;
    if (kind === 'diff' && (!diff || diff.patch.length > MAX_QUOTE_LENGTH)) {
      break;
    }
    const chip: ReplyChip = { ref, source, title: unescapeXml(title), body: unescapeXml(fields.at(-1) ?? ''), ...(diff && { diff }) };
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
    if (!chip.diff) {
      continue;
    }
    if (seen.has(chip.source)) {
      chip.source = `diff:${crypto.randomUUID()}`;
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
