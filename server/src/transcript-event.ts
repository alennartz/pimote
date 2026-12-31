import type { PimoteEvent, PimoteSessionEvent, PimoteMessageContent } from '../../shared/dist/index.js';
import type { SessionSurface } from './session-surface.js';
import { lightMessage } from './transcript-light.js';

function previewCall(block: Partial<Extract<PimoteMessageContent, { type: 'tool_call' }>>) {
  const message = lightMessage({ role: 'assistant', content: [{ ...block, type: 'tool_call' }] });
  const call = message.content[0];
  return call.type === 'tool_call' ? call : undefined;
}

/** Project before replay byte accounting, without changing the shared event buffer. */
export function transcriptEvent(event: PimoteSessionEvent, history: Pick<SessionSurface['history'], 'reference'>): PimoteSessionEvent;
export function transcriptEvent(event: PimoteEvent, history: Pick<SessionSurface['history'], 'reference'>): PimoteEvent;
export function transcriptEvent(event: PimoteEvent, history: Pick<SessionSurface['history'], 'reference'>): PimoteEvent {
  switch (event.type) {
    case 'agent_end':
      return { ...event, messageEntryIds: undefined };
    case 'tool_execution_start':
      return { ...event, args: previewCall({ toolName: event.toolName, args: event.args })?.args };
    case 'tool_execution_end':
      // The persisted toolResult follows with its own ID and preview.
      return { ...event, result: null };
    case 'codemode_call_update':
      return { ...event, call: { ...event.call, details: undefined } };
    case 'message_end':
    case 'custom_entry': {
      const id = event.message.entryId;
      const entry = id ? history.reference(id) : undefined;
      if (entry && !entry.visible && messageIsHidden(event.message.role, entry.ownerEntryId)) {
        return { ...event, entry, message: { role: event.message.role, entryId: id, content: [], display: false } };
      }
      const message = lightMessage(event.message);
      if (event.type === 'message_end' && event.toolCallPresentation) {
        const card = previewCall({ presentation: event.toolCallPresentation })?.presentation;
        return { ...event, entry, message, toolCallPresentation: card ?? null };
      }
      return { ...event, entry, message };
    }
    default:
      return event;
  }
}

function messageIsHidden(role: string, owner?: string): boolean {
  return role !== 'toolResult' || !owner;
}
