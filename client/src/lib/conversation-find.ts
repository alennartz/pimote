import type { PimoteAgentMessage, PimoteMessageContent } from '@pimote/shared';

export interface FindMatch {
  messageKey: string;
  blockIndex: number;
  offset: number;
  length: number;
}

interface SearchText {
  source: string;
  lowered: string;
  sourceOffsets?: Array<number>;
}

const blockTexts = new WeakMap<PimoteMessageContent, SearchText>();

function searchText(source: string, block?: PimoteMessageContent): SearchText {
  const cached = block && blockTexts.get(block);
  if (cached?.source === source) {
    return cached;
  }

  const lowered = source.toLowerCase();
  const text: SearchText = { source, lowered };
  // Most strings keep their UTF-16 offsets when lowercased. Characters such as
  // İ expand, so matches in those strings need offsets into the original text.
  if (lowered.length !== source.length) {
    const offsets: Array<number> = [];
    let start = 0;
    for (const char of source) {
      const length = char.toLowerCase().length;
      for (let i = 0; i < length; i++) {
        offsets.push(start + Math.min(i, char.length - 1));
      }
      start += char.length;
    }
    text.sourceOffsets = offsets;
  }
  if (block) {
    blockTexts.set(block, text);
  }
  return text;
}

export function createTextSearch(query: string) {
  const needle = query.toLowerCase();
  const matches: Array<FindMatch> = [];
  return {
    matches,
    search(source: string, messageKey: string, blockIndex: number, block?: PimoteMessageContent): void {
      if (!needle) {
        return;
      }
      const { lowered, sourceOffsets } = searchText(source, block);
      let start = lowered.indexOf(needle);
      while (start !== -1) {
        const end = start + needle.length;
        const offset = sourceOffsets?.[start] ?? start;
        const length = sourceOffsets ? sourceOffsets[end - 1] + 1 - offset : needle.length;
        matches.push({ messageKey, blockIndex, offset, length });
        start = lowered.indexOf(needle, end);
      }
    },
  };
}

/** Find query matches in visible user and assistant text blocks. */
export function findInConversation(messages: ReadonlyArray<PimoteAgentMessage>, query: string): Array<FindMatch> {
  if (!query) {
    return [];
  }
  const finder = createTextSearch(query);
  for (const [messageIndex, message] of messages.entries()) {
    if (message.display === false || (message.role !== 'user' && message.role !== 'assistant')) {
      continue;
    }

    const messageKey = message.entryId ?? `message-${messageIndex}`;
    for (const [blockIndex, block] of message.content.entries()) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        finder.search(block.text, messageKey, blockIndex, block);
      }
    }
  }
  return finder.matches;
}
