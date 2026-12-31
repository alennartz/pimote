import type { ChangeQuoteRef } from './protocol.js';

export const MAX_QUOTE_LENGTH = 16_384;

export interface DiffQuote extends ChangeQuoteRef {
  conversationId: string;
  repoLabel: string;
  path: string;
  oldPath?: string;
  patch: string;
}

export interface PassageSource {
  conversationId: string;
  message: string;
  block: string;
}

export interface PassageQuote extends PassageSource {
  start: number;
  end: number;
  excerpt: string;
  edited?: string;
}

export type ReplyChip = { source: string; ref: string; title: string; body: string; diff?: DiffQuote; passage?: PassageQuote };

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
    const anchor = `conversation="${escapeXml(p.conversationId)}" message="${escapeXml(p.message)}" block="${escapeXml(p.block)}" start="${p.start}" end="${p.end}"`;
    const edit = p.edited === undefined ? '' : `\n<edited>${escapeXml(p.edited)}</edited>`;
    return `<passage ${attrs} ${anchor}>\n<excerpt>${escapeXml(p.excerpt)}</excerpt>${edit}\n<comment>${escapeXml(chip.body)}</comment>\n</passage>`;
  }
  const d = chip.diff;
  if (!d) {
    return `<answer ${attrs}>${escapeXml(chip.body)}</answer>`;
  }
  const range = `conversation="${escapeXml(d.conversationId)}" history="${escapeXml(d.historyId)}" from="${d.from}" to="${d.to}" revision="${escapeXml(d.revision.digest)}"`;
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
  const [, conversationId, historyId, from, to, digest, repoId, fileKey, repoLabel, path, oldPath, patch] = match;
  if (!Number.isSafeInteger(+from) || !Number.isSafeInteger(+to) || +from >= +to) {
    return;
  }
  return {
    conversationId: unescapeXml(conversationId),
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
  const [, conversationId, message, block, start, end, excerpt, edited] = match;
  if (!/^(entry|row):.+/.test(message) || !Number.isSafeInteger(+start) || !Number.isSafeInteger(+end) || +start >= +end) {
    return;
  }
  const text = unescapeXml(excerpt);
  const edit = edited === undefined ? undefined : unescapeXml(edited);
  if (!text.trim() || text.length > MAX_QUOTE_LENGTH || (edit && edit.length > MAX_QUOTE_LENGTH)) {
    return;
  }
  return {
    conversationId: unescapeXml(conversationId),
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
    / conversation="([^"<>]+)" history="([^"<>]+)" from="(\d+)" to="(\d+)" revision="([^"<>]+)" repo="([^"<>]+)" key="([^"<>]+)" checkout="([^"<>]*)" path="([^"<>]+)"(?: oldPath="([^"<>]+)")?>\n<patch>([^<]+)<\/patch>\n<comment>([^<]*)<\/comment>\n<\/diff>/y;
  const passageFields =
    / conversation="([^"<>]+)" message="([^"<>]+)" block="([^"<>]+)" start="(\d+)" end="(\d+)">\n<excerpt>([^<]+)<\/excerpt>(?:\n<edited>([^<]*)<\/edited>)?\n<comment>([^<]*)<\/comment>\n<\/passage>/y;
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

export function replyForModel(message: string): string {
  const { chips, text } = decodeReply(message);
  if (!chips.some((chip) => chip.passage)) {
    return message;
  }
  let result = '';
  for (const [index, chip] of chips.entries()) {
    const { passage, body } = chip;
    if (index) {
      result += passage || chips[index - 1].passage ? '\n\n' : '\n';
    }
    if (!passage) {
      result += tag(chip);
      continue;
    }
    result += `<quote>\n  <excerpt>${escapeXml(passage.excerpt)}</excerpt>`;
    if (passage.edited !== undefined) {
      result += `\n  <edited>${escapeXml(passage.edited)}</edited>`;
    }
    if (body.trim()) {
      result += `\n  <comment>${escapeXml(body)}</comment>`;
    }
    result += '\n</quote>';
  }
  return text ? `${result}\n\n${text}` : result;
}
