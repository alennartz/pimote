import { contentText } from '@earendil-works/pi-ai';
import { defineExtension, defineTool, section } from '@earendil-works/pi-durable';
import type { EntryRecord } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { DEFAULT_DONE_CRITERIA } from '../config.js';
import { humanInput, queueNotice, voiceGreeting } from './posts.js';

const name = 'pimote_request_done';

export function requestDoneExtension(criteria = DEFAULT_DONE_CRITERIA) {
  return defineExtension({
    name: 'pimote-request-completion',
    sections: [
      section(
        'request-completion',
        () => `Apply these criteria to the current request, not the ongoing conversation. When they are met, call pimote_request_done before your final reply.\n\n${criteria}`,
      ),
    ],
    tools: [
      defineTool({
        name,
        description: 'Marks this request Done in the work queue once your reply finishes. The chat stays open and the next request clears Done.',
        parameters: obj({}),
        callers: ['model'],
        replay: 'safe',
        async execute() {
          return { output: [{ type: 'text', text: 'Declared complete.' }] };
        },
      }),
    ],
  });
}

// Use the committed result, not the attempted call. A steer or a previous answer bounds the request even when the watch batches multiple turns.
export function requestDone(entries: ReadonlyArray<EntryRecord>): boolean {
  let answered = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const message = entry.model?.[0];
    if (humanInput.is(entry) || queueNotice.is(entry) || voiceGreeting.is(entry)) {
      return false;
    }
    if (entry.kind === 'pi.assistant' && message?.role === 'assistant' && message.stopReason !== 'toolUse') {
      if (answered || message.stopReason !== 'stop' || !contentText(message.content).trim()) {
        return false;
      }
      answered = true;
    }
    if (entry.kind === 'pi.tool-result' && message?.role === 'toolResult' && message.toolName === name) {
      return answered && !message.isError;
    }
  }
  return false;
}
