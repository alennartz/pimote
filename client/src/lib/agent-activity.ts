import type { PimoteMessageContent, StreamingMessage } from '@pimote/shared';
import { subagentCardDetail, subagentCardReferences, subagentCardTitle } from './subagent-card.js';
import type { ObservedSubagent, PerSessionState } from './stores/session-registry.svelte.js';
import { createToolArgumentStream } from './tool-argument-stream.js';

const detailKeys = ['command', 'path', 'query', 'url', 'title', 'message', 'pattern', 'code'];

export interface Activity {
  action: string;
  detail: string;
  failed?: boolean;
  durationMs?: number;
}

function preview(text: string): string {
  const line = text.slice(0, 480).replaceAll(/\s+/g, ' ').trim();
  return text.length > 480 ? `${line}…` : line;
}

function toolDetail(block: PimoteMessageContent): string {
  if (block.type === 'tool_call' && block.presentation) {
    const references = subagentCardReferences(block.presentation).map((ref) => ('path' in ref ? ref.path.join('/') : ref.label));
    return preview(references.join(', ') || subagentCardDetail(block.presentation));
  }
  const args = block.args;
  if (typeof args === 'object' && args) {
    for (const [key, value] of Object.entries(args)) {
      if (detailKeys.includes(key) && typeof value === 'string') {
        return preview(value);
      }
    }
  }
  // Writes and edits can stream for minutes after the path has arrived.
  if (!block.text) {
    return '';
  }
  let detail = '';
  const stream = createToolArgumentStream(
    detailKeys.map((key) => `$.${key}`),
    ({ value }) => {
      if (typeof value === 'string') {
        detail = value;
      }
    },
  );
  stream.write(block.text.slice(0, 512));
  stream.dispose();
  return preview(detail);
}

function addAssistantActivity(trail: Array<Activity>, session: PerSessionState, message: StreamingMessage, key: string | null, maxActivities: number) {
  for (let i = message.content.length - 1; i >= 0 && trail.length < maxActivities; i--) {
    const block = message.content[i];
    if (block?.type === 'text' && block.text) {
      const detail = preview(block.text);
      if (detail) {
        trail.push({ action: 'Reply', detail });
      }
    }
    if (block?.type !== 'tool_call' || !block.toolName) {
      continue;
    }
    const execution = block.toolCallId ? session.toolExecutions[block.toolCallId] : undefined;
    const calls = (key ? execution?.codemodeCallsByMessageKey?.[key] : undefined) ?? execution?.codemodeCalls;
    if (calls?.length) {
      for (let j = calls.length - 1; j >= 0 && trail.length < maxActivities; j--) {
        const call = calls[j];
        trail.push({ action: call.name, detail: preview(call.argsPreview), failed: call.status === 'error', durationMs: call.durationMs });
      }
    } else {
      const action = block.presentation ? subagentCardTitle(block.presentation) : block.toolName;
      trail.push({ action, detail: toolDetail(block), failed: execution?.isError, durationMs: execution?.durationMs });
    }
  }
}

export function lastRequest(session: PerSessionState): string | undefined {
  const message = session.messages.findLast((item) => item.role === 'user' && item.display !== false);
  return message?.content.find((block) => block.type === 'text')?.text;
}

/** Newest first, back to the latest request. Tool outputs and thinking are not activity previews. */
export function sessionActivity(session: PerSessionState, maxActivities: number): Array<Activity> {
  const trail: Array<Activity> = [];
  const streaming = session.streamingMessage;
  if (session.isCompacting) {
    trail.push({ action: 'Compaction', detail: 'Compacting context' });
  }
  if (streaming?.role === 'assistant' && streaming.display !== false) {
    addAssistantActivity(trail, session, streaming, session.streamingKey, maxActivities);
  }
  for (let i = session.messages.length - 1; i >= 0 && trail.length < maxActivities; i--) {
    const message = session.messages[i];
    if (message.display === false) {
      continue;
    }
    if (message.role === 'user') {
      const request = message.content.find((block) => block.type === 'text')?.text;
      if (request) {
        trail.push({ action: 'Request', detail: preview(request) });
      }
      break;
    }
    if (message.role === 'assistant') {
      addAssistantActivity(trail, session, message, session.messageKeys[i], maxActivities);
    }
  }
  return trail;
}

function activityLine(line: string): Activity {
  const call = /^(\w+)\((.*)\)$/.exec(line);
  return call ? { action: call[1], detail: preview(call[2]) } : { action: 'Update', detail: preview(line) };
}

export function subagentActivity(node: ObservedSubagent, maxActivities: number): Array<Activity> {
  const trail: Array<Activity> = [];
  if (node.state === 'waiting' && node.waitingFor.length) {
    trail.push({ action: 'Waiting for', detail: node.waitingFor.map((path) => path.join('/') || 'Root session').join(', ') });
  }
  if (node.activity) {
    trail.push(activityLine(node.activity));
  }
  for (const line of node.previousActivities ?? []) {
    trail.push(activityLine(line));
  }
  if (node.task) {
    trail.push({ action: 'Task', detail: preview(node.task) });
  }
  return trail.slice(0, maxActivities);
}
