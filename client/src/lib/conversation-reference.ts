import { conversationMentionSpans } from '@pimote/shared';
import type { ConversationMember } from '@pimote/shared';

export function conversationReference(name: string, id: string) {
  const label = name
    .replaceAll(/\s+/g, ' ')
    .trim()
    .replaceAll(/[\\[\]]/g, String.raw`\$&`);
  return `[#${label}](conversation:${id})`;
}

export interface ReferencePart {
  text: string;
  raw: string;
  id?: string;
  mention?: ConversationMember;
  start: number;
}

/** The textarea uses visible offsets, while saved drafts and messages use Markdown. */
export function projectReferences(raw: string, members: Array<ConversationMember> = []) {
  const mentions = conversationMentionSpans(raw, members);
  const parts: Array<ReferencePart> = [];
  let nextMention = 0;
  let text = '';
  let cursor = 0;
  function append(value: string, source = value, id?: string, mention?: ConversationMember) {
    if (!value) {
      return;
    }
    parts.push({ text: value, raw: source, id, mention, start: text.length });
    text += value;
  }
  function appendProse(end: number) {
    while (mentions[nextMention]?.start < end) {
      const mention = mentions[nextMention++];
      append(raw.slice(cursor, mention.start));
      const token = raw.slice(mention.start, mention.end);
      append(token, token, undefined, mention.member);
      cursor = mention.end;
    }
    append(raw.slice(cursor, end));
  }
  for (const match of raw.matchAll(/\[(#(?:[^[\]\\\r\n]|\\[\\[\]])+)\]\(conversation:([\w~-]+)\)/g)) {
    appendProse(match.index);
    append(match[1].replaceAll(/\\(.)/g, '$1'), match[0], match[2]);
    cursor = match.index + match[0].length;
  }
  appendProse(raw.length);

  function slice(start: number, end = text.length) {
    let result = '';
    for (const part of parts) {
      const stop = part.start + part.text.length;
      if (stop <= start || part.start >= end) {
        continue;
      }
      // Editing inside a label turns it into ordinary text, never a renamed destination.
      result += start <= part.start && end >= stop ? part.raw : part.text.slice(Math.max(0, start - part.start), end - part.start);
    }
    return result;
  }

  function edit(next: string, caret: number) {
    if (text === raw) {
      return next;
    }
    let start = 0;
    while (start < caret && start < text.length && text[start] === next[start]) {
      start++;
    }
    let end = text.length;
    let tail = next.length;
    while (end > start && tail > caret && text[end - 1] === next[tail - 1]) {
      end--;
      tail--;
    }
    return slice(0, start) + next.slice(start, tail) + slice(end);
  }
  return { parts, text, slice, edit, mentions, hasReferences: text !== raw };
}
