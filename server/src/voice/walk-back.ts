import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { SpeechCorrection } from './resident.js';

/** Pi clones messages for context hooks and only assigns persistent IDs after
 * message_end. Count same-millisecond assistant messages to disambiguate them. */
export class VoiceContext {
  private readonly counts = new Map<number, number>();
  private readonly edits = new Map<string, Map<number, string>>();

  identify(timestamp: number): string {
    const ordinal = (this.counts.get(timestamp) ?? 0) + 1;
    this.counts.set(timestamp, ordinal);
    return `${timestamp}:${ordinal}`;
  }

  correct(changes: ReadonlyArray<SpeechCorrection>): void {
    for (const { entryId, contentIndex, heard } of changes) {
      if (entryId) {
        const blocks = this.edits.get(entryId) ?? new Map<number, string>();
        blocks.set(contentIndex, heard);
        this.edits.set(entryId, blocks);
      }
    }
  }

  apply(messages: Array<AgentMessage>): { messages: Array<AgentMessage> } | undefined {
    let end = messages.length;
    // Aborted runs can leave a synthetic empty assistant in Pi's in-memory context.
    while (end > 0) {
      const last = messages[end - 1];
      if (last.role !== 'assistant' || last.stopReason !== 'aborted' || last.content.some((block) => block.type !== 'text' || block.text.trim())) {
        break;
      }
      end--;
    }
    if (this.edits.size === 0) {
      return end === messages.length ? undefined : { messages: messages.slice(0, end) };
    }
    const corrected: Array<AgentMessage> = [];
    const remaining = new Map(this.counts);
    // The beginning of the conversation may have been compacted away.
    for (let i = end - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role !== 'assistant') {
        corrected.push(message);
        continue;
      }
      const ordinal = remaining.get(message.timestamp) ?? 0;
      if (ordinal) {
        remaining.set(message.timestamp, ordinal - 1);
      }
      const edits = this.edits.get(`${message.timestamp}:${ordinal}`);
      if (!edits) {
        corrected.push(message);
        continue;
      }
      const content: typeof message.content = [];
      for (const [index, block] of message.content.entries()) {
        const heard = edits.get(index);
        if (block.type !== 'text' || heard === undefined) {
          content.push(block);
        } else if (heard) {
          content.push({ ...block, text: heard });
        }
      }
      if (content.length) {
        corrected.push({ ...message, content });
      }
    }
    return { messages: corrected.reverse() };
  }
}
