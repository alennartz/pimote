export type ReplyChip = { source: string; ref: string; title: string; body: string };

function escapeXml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function unescapeXml(value: string) {
  return value.replaceAll('&quot;', '"').replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
}

function tag(chip: ReplyChip) {
  return `<answer ref="${escapeXml(chip.ref)}" source="${escapeXml(chip.source)}" title="${escapeXml(chip.title)}">${escapeXml(chip.body)}</answer>`;
}

export function encodeReply(chips: ReadonlyArray<ReplyChip>, text: string): string {
  if (!chips.length) {
    return text;
  }
  return chips.map(tag).join('\n') + (text ? `\n\n${text}` : '');
}

// Only consume a canonical prefix. Quoted markup, malformed answers and the user's
// own prose are not an instruction to parse or render arbitrary XML.
export function decodeReply(message: string) {
  const chips: Array<ReplyChip> = [];
  if (!message.startsWith('<answer ')) {
    return { chips, text: message };
  }
  const answer = /<answer ref="([\w.:-]{1,96})" source="([\w.:-]{1,96})" title="([^"<>\r\n]+)">([^<]*)<\/answer>/y;
  let offset = 0;
  while (offset < message.length) {
    answer.lastIndex = offset;
    const match = answer.exec(message);
    if (!match) {
      break;
    }
    const chip = { ref: match[1], source: match[2], title: unescapeXml(match[3]), body: unescapeXml(match[4]) };
    if (chip.title.length > 200 || chip.body.length > 8192 || tag(chip) !== match[0]) {
      break;
    }
    chips.push(chip);
    offset = answer.lastIndex;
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
  const parts = drafts.map(decodeReply);
  const chips = parts.flatMap((part) => part.chips);
  const text = parts.flatMap((part) => (part.text ? [part.text] : [])).join('\n');
  return encodeReply(chips, text);
}

export function replyPreview(message: string) {
  const { chips, text } = decodeReply(message);
  return [...chips.map((chip) => `[${chip.title}]`), text].filter(Boolean).join(' ');
}
