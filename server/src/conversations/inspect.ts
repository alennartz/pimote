import type { Context } from '@earendil-works/chord/context';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { contentText } from '@earendil-works/pi-ai';
import type { ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { Extension, ToolExecutionApi } from '@earendil-works/pi-durable';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import { isTeamConversationId } from '../../../shared/dist/index.js';
import type { PimoteAgentMessage } from '../../../shared/dist/index.js';
import type { Conversations } from './router.js';
import { guestConversationId } from '../agents/guest.js';
import { agentConversationId } from '../agents/id.js';
import { recentConversation } from '../conversation-chat-posts.js';
import type { PimoteConversationManager } from '../conversation-manager.js';
import type { ConversationDirectoryStore } from './directory.js';

const recent = obj({ limit: opt(int({ minimum: 1, maximum: 30, description: 'Number of recent items, default 10.' })) });
const readOnly = { replay: 'safe', callers: ['model', 'tools'], outputLimits: { maxBytes: 12 * 1024 } } as const;
const windowSize = 128;

function count(limit = 10) {
  return Math.min(30, Math.max(1, limit));
}

function output(text: string) {
  return { output: [{ type: 'text' as const, text }] };
}

function activity(messages: Array<AgentMessage>) {
  const calls = new Map<string, { call: ToolCall; result?: ToolResultMessage }>();
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'toolCall') {
          calls.set(block.id, { call: block });
        }
      }
    } else if (message.role === 'toolResult') {
      const item = calls.get(message.toolCallId);
      if (item) {
        item.result = message;
      }
    }
  }
  return Array.from(calls.values(), ({ call, result }) => ({
    callId: call.id,
    name: call.name,
    status: !result ? 'no result' : result.isError ? 'error' : 'ok',
    args: call.arguments,
    result: result && contentText(result.content),
  }));
}

function externalActivity(messages: ReadonlyArray<PimoteAgentMessage>) {
  const calls = new Map<string, { callId: string; name: string; status: string; args?: unknown; result?: unknown }>();
  for (const message of messages.slice(-windowSize)) {
    for (const block of message.content) {
      const callId = block.toolCallId;
      if (!callId) {
        continue;
      }
      if (block.type === 'tool_call') {
        calls.set(callId, { callId, name: block.toolName ?? 'Tool', status: 'no result', args: block.args });
      } else if (block.type === 'tool_result') {
        const call = calls.get(callId);
        if (call) {
          call.status = block.isError ? 'error' : 'ok';
          call.result = block.result;
        }
      }
    }
  }
  return [...calls.values()];
}

export function guestLeave(folder: string, conversations: () => Conversations): Extension {
  const guestId = agentConversationId(folder);
  return defineExtension({
    name: 'pimote-guest-leave',
    tools: [
      defineTool({
        name: 'leave_conversation',
        description: 'Leaves this coding chat and ends your turn without posting a reply. Everyone sees that you left. A later mention can invite you back.',
        parameters: obj({}),
        callers: ['model'],
        replay: 'unsafe',
        async execute(_args, api, context) {
          context.abortSignal?.throwIfAborted();
          const host = await guestConversationId(api, context);
          await conversations().removeGuest(host, guestId, context.abortSignal);
          return { ...output('Left the conversation.'), control: { terminate: true } };
        },
      }),
    ],
  });
}

export function guestInspection(folder: string, get: () => PimoteConversationManager, teams: () => ConversationDirectoryStore, conversations?: () => Conversations): Extension {
  const guestId = agentConversationId(folder);

  async function current(api: ToolExecutionApi, context: Context) {
    context.abortSignal?.throwIfAborted();
    const id = await guestConversationId(api, context);
    const directory = teams();
    if (isTeamConversationId(id)) {
      if (!directory.team(id)?.members.some((member) => member.kind === 'agent' && member.id === guestId)) {
        throw new Error('Not a member of this Team');
      }
      return {
        read: (limit: number) => directory.recentPosts(id, limit).map(({ author, message }) => ({ author: author.handle, message })),
        activity: () => [],
      };
    }
    if (!directory.members(id).includes(guestId)) {
      throw new Error('Not a participant in this conversation');
    }
    const external = conversations?.().externalConversations?.getLive(id);
    if (external) {
      return {
        read: (limit: number) => external.recentConversation().slice(-limit),
        activity: () => externalActivity(external.messages()),
      };
    }
    const slot = get().getConversation(id);
    if (!slot) {
      throw new Error('Conversation unavailable');
    }
    const branch = slot.session.sessionManager.getBranch();
    return {
      read: (limit: number) => recentConversation(branch).slice(-limit),
      activity: () => activity(branch.slice(-windowSize).flatMap((entry) => (entry.type === 'message' ? [entry.message] : []))),
    };
  }

  return defineExtension({
    name: 'pimote-guest-inspection',
    tools: [
      defineTool({
        ...readOnly,
        name: 'pimote_conversation_read',
        description: 'Reads recent text in this conversation, newest first. Returns author and message per line, up to 12 KiB.',
        parameters: recent,
        async execute({ limit }, api, context) {
          const conversation = await current(api, context);
          const messages = conversation.read(count(limit));
          return output(
            messages
              .reverse()
              .map(({ author, message }) => JSON.stringify({ author, message }))
              .join('\n') || 'No recent messages.',
          );
        },
      }),
      defineTool({
        ...readOnly,
        name: 'pimote_conversation_activity',
        description: 'Lists resident tool calls from the last 128 entries in this conversation, newest first. Returns callId, name and status per line, up to 12 KiB.',
        parameters: recent,
        async execute({ limit }, api, context) {
          const conversation = await current(api, context);
          const calls = conversation.activity();
          return output(
            calls
              .slice(-count(limit))
              .reverse()
              .map(({ callId, name, status }) => JSON.stringify({ callId, name, status }))
              .join('\n') || 'No recent tool calls.',
          );
        },
      }),
      defineTool({
        ...readOnly,
        name: 'pimote_conversation_inspect',
        description: 'Returns one recent tool call’s name, status, arguments and text result in this conversation, up to 12 KiB.',
        parameters: obj({ callId: str({ minLength: 1, description: 'Call ID from pimote_conversation_activity.' }) }),
        async execute({ callId }, api, context) {
          const conversation = await current(api, context);
          const item = conversation.activity().find((entry) => entry.callId === callId);
          if (!item) {
            throw new Error('No such recent tool call in this conversation');
          }
          return output(JSON.stringify({ name: item.name, status: item.status, arguments: item.args, result: item.result }));
        },
      }),
    ],
  });
}
