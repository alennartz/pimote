export function sessionReference(name: string, id: string) {
  const label = name
    .replaceAll(/\s+/g, ' ')
    .trim()
    .replaceAll(/[\\[\]]/g, String.raw`\$&`);
  return `[#${label}](session:${id})`;
}

export interface ReferencePart {
  text: string;
  raw: string;
  id?: string;
  start: number;
}

/** The textarea uses visible offsets, while saved drafts and messages use Markdown. */
export function projectReferences(raw: string) {
  const parts: Array<ReferencePart> = [];
  let text = '';
  let cursor = 0;
  function append(value: string, source = value, id?: string) {
    if (!value) {
      return;
    }
    parts.push({ text: value, raw: source, id, start: text.length });
    text += value;
  }
  for (const match of raw.matchAll(/\[(#(?:[^[\]\\\r\n]|\\[\\[\]])+)\]\(session:([\w~-]+)\)/g)) {
    append(raw.slice(cursor, match.index));
    append(match[1].replaceAll(/\\(.)/g, '$1'), match[0], match[2]);
    cursor = match.index + match[0].length;
  }
  append(raw.slice(cursor));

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
  return { parts, text, slice, edit, hasReferences: text !== raw };
}
