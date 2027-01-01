import type { ChangeHistoryAnchor, GetChangeTranscriptResponseData, PimoteAgentMessage } from '../../../shared/dist/index.js';
import type { ChangeHistory, ChangePoint } from './log.js';

type LinearAnchor = Extract<ChangeHistoryAnchor, { kind: 'available' }>;
type ResolvedAnchor = { anchor: LinearAnchor; endIndex: number };

export function linearTurnSource(conversationId: string, prompt: PimoteAgentMessage | undefined, replies: ReadonlyArray<PimoteAgentMessage>): ChangePoint['source'] {
  let anchor = prompt;
  for (let index = replies.length - 1; index >= 0; index--) {
    if (replies[index].role === 'assistant') {
      anchor = replies[index];
      break;
    }
  }
  const end = replies.at(-1) ?? prompt;
  if (!anchor?.entryId || !end?.entryId) {
    return null;
  }
  return { conversationId, messageEntryId: anchor.entryId, turnEndEntryId: end.entryId };
}

export class LinearChangeTranscriptReader {
  private readonly points: ReadonlyMap<number, ChangePoint>;
  private readonly entries = new Map<string, { index: number; turnStart: number } | null>();

  constructor(
    private readonly history: ChangeHistory,
    private readonly messages: ReadonlyArray<PimoteAgentMessage>,
  ) {
    this.points = new Map(history.points.map((point) => [point.id, point]));
    let turnStart = -1;
    for (const [index, message] of messages.entries()) {
      if (message.role === 'user') {
        turnStart = index;
      }
      if (message.entryId) {
        this.entries.set(message.entryId, this.entries.has(message.entryId) ? null : { index, turnStart });
      }
    }
  }

  private resolve(pointId: number): ResolvedAnchor | 'none' | 'unavailable' {
    const point = this.points.get(pointId);
    if (!point) {
      throw new RangeError('Unknown history point');
    }
    const source = point.source;
    if (!source) {
      return 'none';
    }
    if (source.conversationId !== this.history.rootConversationId || source.sessionFile !== undefined || source.childPath?.length) {
      return 'unavailable';
    }
    const entry = this.entries.get(source.messageEntryId);
    const end = source.turnEndEntryId === undefined ? entry : this.entries.get(source.turnEndEntryId);
    if (!entry || !end || end.index < entry.index || end.turnStart !== entry.turnStart) {
      return 'unavailable';
    }
    const message = this.messages[entry.index];
    if (message.display === false || (message.role !== 'assistant' && message.role !== 'user')) {
      return 'unavailable';
    }
    const anchor: LinearAnchor = { kind: 'available', conversationId: source.conversationId, entryId: source.messageEntryId, branch: 'current' };
    if (source.turnEndEntryId !== undefined) {
      anchor.turnEndEntryId = source.turnEndEntryId;
    }
    return { anchor, endIndex: end.index };
  }

  anchor(pointId: number): ChangeHistoryAnchor {
    const resolved = this.resolve(pointId);
    return typeof resolved === 'string' ? { kind: resolved } : resolved.anchor;
  }

  read(pointId: number): GetChangeTranscriptResponseData {
    const resolved = this.resolve(pointId);
    if (typeof resolved === 'string') {
      return { kind: 'unavailable' };
    }
    const { conversationId, entryId, branch } = resolved.anchor;
    return { kind: 'available', conversationId, entryId, branch, messages: this.messages.slice(0, resolved.endIndex + 1) };
  }
}
