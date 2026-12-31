import type {
  FullResyncEvent,
  PimoteAgentMessage,
  PimoteCodemodeCall,
  PimoteImageContent,
  PimoteMessageContent,
  ConversationChatSnapshot,
  SubagentPresentation,
  SubagentPresentationData,
  TranscriptSyncEvent,
  TranscriptWindow,
} from '../../../shared/dist/index.js';
import { CONVERSATION_MESSAGE_TYPE } from '../../../shared/dist/index.js';
import type { Projection } from './identity.js';
import { originOf, qualifyId, qualifyPath, remoteOrigin } from './identity.js';
import { surfaceUrl } from './surfaces.js';

function projectCardData(origin: Projection, data: SubagentPresentationData): SubagentPresentationData {
  const agent = <T extends { conversationId?: string }>(row: T): T => (row.conversationId ? { ...row, conversationId: qualifyId(origin, row.conversationId) } : row);
  switch (data.operation) {
    case 'completion':
      return { ...data, result: agent(data.result) };
    case 'await':
      return { ...data, result: { ...data.result, statuses: data.result.statuses.map(agent) } };
    case 'delegation':
      return { ...data, parameters: { ...data.parameters, agents: data.parameters.agents.map((row) => (row.cwd ? { ...row, cwd: qualifyPath(origin, row.cwd) } : row)) } };
    case 'teardown':
      return { ...data, result: { ...data.result, affectedAgents: data.result.affectedAgents.map(agent) } };
    case 'resurrect':
      return {
        ...data,
        parameters: { ...data.parameters, agents: data.parameters.agents.map(agent) },
        result: { ...data.result, affectedAgents: data.result.affectedAgents.map(agent) },
      };
    default:
      return data;
  }
}

export function projectCard(origin: Projection, card: SubagentPresentation): SubagentPresentation {
  return { ...card, data: projectCardData(origin, card.data) };
}

function image(origin: Projection, item: PimoteImageContent) {
  return item.url ? { ...item, url: surfaceUrl(remoteOrigin(origin), 'url', item.url) } : item;
}

export function projectBlock(origin: Projection, block: PimoteMessageContent): PimoteMessageContent {
  switch (block.type) {
    case 'image':
      return { ...block, image: image(origin, block.image) };
    case 'tool_result':
      return block.images ? { ...block, images: block.images.map((item) => image(origin, item)) } : block;
    case 'tool_call':
      return block.presentation ? { ...block, presentation: projectCard(origin, block.presentation) } : block;
    case 'text':
    case 'thinking':
      return block.text ? { ...block, text: surfaceUrl(remoteOrigin(origin), 'text', block.text) } : block;
  }
}

export function projectMessage(origin: Projection, message: PimoteAgentMessage): PimoteAgentMessage {
  const details = message.details;
  const sender =
    message.customType === CONVERSATION_MESSAGE_TYPE &&
    details &&
    typeof details === 'object' &&
    'conversationId' in details &&
    typeof details.conversationId === 'string' &&
    !originOf(details.conversationId)
      ? { ...details, conversationId: qualifyId(origin, details.conversationId) }
      : details;
  return {
    ...message,
    details: sender,
    content: message.content.map((block) => projectBlock(origin, block)),
    presentations: message.presentations?.map((card) => projectCard(origin, card)),
  };
}

export function projectCall(origin: Projection, call: PimoteCodemodeCall): PimoteCodemodeCall {
  if (!call.details) {
    return call;
  }
  const { images, presentation } = call.details;
  return {
    ...call,
    details: { ...call.details, images: images?.map((item) => image(origin, item)), presentation: presentation && projectCard(origin, presentation) },
  };
}

export function projectChat(origin: Projection, chat: ConversationChatSnapshot): ConversationChatSnapshot {
  return { ...chat, pending: chat.pending.map((post) => ({ ...post, images: post.images?.map((url) => surfaceUrl(remoteOrigin(origin), 'images', url)) })) };
}

export function projectWindow(origin: Projection, window: TranscriptWindow): TranscriptWindow {
  return { ...window, entries: window.entries.map((entry) => (entry.message ? { ...entry, message: projectMessage(origin, entry.message) } : entry)) };
}

/** Full sync serializes these fields into opaque JSON fragments at the origin.
 * Windowed sync and direct replies carry them intact to the gateway instead. */
export function projectSnapshotContent<T extends FullResyncEvent | TranscriptSyncEvent>(origin: Projection, snapshot: T): T {
  return {
    ...snapshot,
    chat: snapshot.chat && projectChat(origin, snapshot.chat),
    streamingMessage: snapshot.streamingMessage && projectMessage(origin, snapshot.streamingMessage),
    codemodeExecutions: snapshot.codemodeExecutions?.map((run) => ({ ...run, calls: run.calls.map((call) => projectCall(origin, call)) })),
    ...(snapshot.type === 'full_resync'
      ? { messages: snapshot.messages.map((message) => projectMessage(origin, message)) }
      : { window: snapshot.window && projectWindow(origin, snapshot.window) }),
  };
}
