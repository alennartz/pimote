import type {
  FullResyncEvent,
  MessageEndEvent,
  PimoteAgentMessage,
  ConversationMeta,
  ConversationState,
  TeamInfo,
  TeamPost,
  TranscriptAttachment,
  TranscriptEntry,
  TranscriptQuery,
  TranscriptSyncEvent,
  TranscriptWindow,
} from '../../../shared/dist/index.js';
import { lightMessage } from '../transcript-light.js';
import { transcriptWindow } from '../transcript-window.js';
import type { ConversationRecords } from './records.js';

export const boardMeta: ConversationMeta = { durable: true, team: true, gitBranch: null, contextUsage: null, lifetimeCostUsd: 0 };

function role(post: TeamPost) {
  return post.author.kind === 'human' ? 'user' : 'assistant';
}

function message(post: TeamPost): PimoteAgentMessage {
  return {
    entryId: post.id,
    createdAtMs: post.timestamp,
    role: role(post),
    username: post.author.kind === 'human' ? post.author.id : undefined,
    author: post.author,
    implicitTeamHandles: post.implicit ? post.mentions.map(({ handle }) => handle) : undefined,
    teamRecipients: post.author.kind === 'human' && !post.implicit && post.mentions.length ? post.mentions.map(({ kind, id }) => ({ kind, id })) : undefined,
    content: [{ type: 'text', text: post.message }],
  };
}

function reference(post: TeamPost, parentId: string | null): TranscriptEntry {
  return { id: post.id, parentId, type: 'message', visible: true };
}

/** Team sequences are durable cursors. A delayed notification can already be in the open snapshot. */
export function boardEvents(conversationId: string, latest: TeamPost | undefined, windowed: boolean) {
  return (post: TeamPost): MessageEndEvent | undefined => {
    if (latest && post.sequence <= latest.sequence) {
      return;
    }
    const entry = windowed ? reference(post, latest?.id ?? null) : undefined;
    latest = post;
    const full = message(post);
    return { type: 'message_end', conversationId, cursor: post.sequence, entry, message: windowed ? lightMessage(full) : full };
  };
}

/** One consistent read of an append-only board; no workspace, session file or runtime. */
export class BoardView {
  readonly latest: TeamPost | undefined;

  constructor(
    private readonly team: TeamInfo,
    private readonly records: ConversationRecords,
  ) {
    this.latest = records.recentPosts(team.id, 1)[0];
  }

  private sequence(id?: string) {
    return id ? this.records.postSequence(this.team.id, id) : (this.latest?.sequence ?? 0);
  }

  window(query: TranscriptQuery): TranscriptWindow {
    const leaf = this.sequence(query.leafId);
    const { anchor, count } = query;
    const target = anchor.kind === 'tail' || !anchor.entryId ? leaf : this.sequence(anchor.entryId);
    if (target > leaf) {
      throw new Error('Entry is past the requested leaf');
    }
    // Include a parent link outside the page. Only a role search may reach arbitrarily far back.
    const first = anchor.kind === 'previous' ? 1 : Math.max(1, target - count - 1);
    const last = Math.min(leaf, target + count);
    const posts = this.records.postRange(this.team.id, first, last);
    const items = posts.map((post, position) => ({ position, role: role(post), ref: reference(post, posts[position - 1]?.id ?? null) }));
    const rows = items.map((head) => ({ head, items: [head] }));
    const page = transcriptWindow({ items, rows }, query, ({ head }, include) => {
      if (include(head.ref.id)) {
        head.ref.message = lightMessage(message(posts[head.position]));
      }
    });
    return { ...page, hasOlder: first > 1 || page.hasOlder, hasNewer: last < leaf || page.hasNewer };
  }

  content(entryIds: ReadonlyArray<string>, leafId?: string): TranscriptWindow {
    const leaf = this.sequence(leafId);
    const entries = [...new Set(entryIds)].map((id) => {
      const sequence = this.sequence(id);
      if (sequence > leaf) {
        throw new Error('Entry is past the requested leaf');
      }
      const posts = this.records.postRange(this.team.id, sequence - 1, sequence);
      const post = posts.at(-1);
      if (post?.id !== id) {
        throw new Error('Unknown Team post');
      }
      return { ...reference(post, posts.at(-2)?.id ?? null), message: message(post) };
    });
    return { entries, hasOlder: false, hasNewer: false };
  }

  state(): ConversationState {
    return {
      conversationId: this.team.id,
      features: [],
      conversationName: this.team.name,
      sessionFile: undefined,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: false,
      messageCount: this.sequence(),
    };
  }

  snapshot(attachment?: TranscriptAttachment): FullResyncEvent | TranscriptSyncEvent {
    const latest = this.latest;
    const baseline = { conversationId: this.team.id, state: this.state(), cursor: latest?.sequence ?? 0, replayId: this.team.id };
    if (attachment) {
      return { ...baseline, type: 'transcript_sync', leafId: latest?.id ?? null, window: attachment.initial && this.window(attachment.initial) };
    }
    return { ...baseline, type: 'full_resync', ...this.tail() };
  }

  tail() {
    const posts = this.records.recentPosts(this.team.id, 200);
    return { messages: posts.map(message), hasOlder: this.sequence() > posts.length, branchEntryIds: posts.map((post) => post.id) };
  }
}
