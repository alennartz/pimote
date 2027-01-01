import { contentText } from '@earendil-works/pi-ai';
import type { ImageContent } from '@earendil-works/pi-ai';
import type { NextTurnUserMessage, SessionEntry, UserMessageSubmission } from '@earendil-works/pi-coding-agent';
import type { ChatDelivery, ConversationMember } from '../../shared/dist/index.js';

export const CHAT_POST = 'pimote:chat-post';
export const CHAT_POST_HANDLED = 'pimote:chat-post-handled';
export const CHAT_POST_REWOUND = 'pimote:chat-post-rewound';
export const CHAT_SHARED = 'pimote:shared-chat';

export interface ChatPost {
  submission: UserMessageSubmission;
  /** Directed conversation posts provide context, not pending work for Pi. */
  author?: ConversationMember;
  shared?: boolean;
  message: string;
  delivery: ChatDelivery;
  timestamp: number;
  images?: Array<ImageContent>;
}

type CustomEntry = Extract<SessionEntry, { type: 'custom' }>;
type UserEntry = Extract<SessionEntry, { type: 'message' }>;

function isImage(value: unknown): value is ImageContent {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'image' &&
    'mimeType' in value &&
    typeof value.mimeType === 'string' &&
    'data' in value &&
    typeof value.data === 'string'
  );
}

function postAuthor(value: unknown): ConversationMember | undefined {
  if (
    !value ||
    typeof value !== 'object' ||
    !('kind' in value) ||
    (value.kind !== 'agent' && value.kind !== 'human') ||
    !('id' in value) ||
    typeof value.id !== 'string' ||
    !('handle' in value) ||
    typeof value.handle !== 'string' ||
    !('name' in value) ||
    typeof value.name !== 'string'
  ) {
    return;
  }
  return { kind: value.kind, id: value.id, handle: value.handle, name: value.name };
}

export function readChatPost(entry: CustomEntry): ChatPost | undefined {
  const data: unknown = entry.data;
  if (
    entry.customType !== CHAT_POST ||
    typeof data !== 'object' ||
    data === null ||
    !('submission' in data) ||
    !('message' in data) ||
    typeof data.message !== 'string' ||
    !('delivery' in data) ||
    (data.delivery !== 'steer' && data.delivery !== 'followUp' && data.delivery !== 'nextTurn') ||
    !('timestamp' in data) ||
    typeof data.timestamp !== 'number' ||
    !Number.isFinite(data.timestamp)
  ) {
    return undefined;
  }
  const { submission, message, delivery, timestamp } = data;
  if (
    typeof submission !== 'object' ||
    submission === null ||
    !('id' in submission) ||
    typeof submission.id !== 'string' ||
    !('username' in submission) ||
    typeof submission.username !== 'string'
  ) {
    return undefined;
  }
  const images = 'images' in data && Array.isArray(data.images) && data.images.every(isImage) ? data.images : undefined;
  const shared = 'shared' in data && typeof data.shared === 'boolean' ? data.shared : undefined;
  const author = 'author' in data ? postAuthor(data.author) : undefined;
  return { submission: { id: submission.id, username: submission.username }, author, shared, message, delivery, timestamp, images };
}

export function userMessageForPost(post: ChatPost): NextTurnUserMessage & { author?: ConversationMember } {
  const { message, images, submission, timestamp } = post;
  const content = images?.length ? [{ type: 'text' as const, text: message }, ...images] : message;
  return { role: 'user', content, timestamp, submission, author: post.author };
}

export function rewoundPostIds(branch: ReadonlyArray<SessionEntry>): Set<string> {
  const ids = new Set<string>();
  for (const entry of branch) {
    if (entry.type === 'custom' && entry.customType === CHAT_POST_REWOUND && typeof entry.data === 'string') {
      ids.add(entry.data);
    }
  }
  return ids;
}

function chatBranch(branch: ReadonlyArray<SessionEntry>) {
  const posts = new Map<string, { entry: CustomEntry; post: ChatPost }>();
  const rewound = rewoundPostIds(branch);
  const received = new Set<string>();
  const handled = new Set<string>();
  for (const entry of branch) {
    if (entry.type === 'custom') {
      const post = readChatPost(entry);
      if (post && !rewound.has(post.submission.id)) {
        posts.set(post.submission.id, { entry, post });
      } else if (entry.customType === CHAT_POST_HANDLED && typeof entry.data === 'string') {
        handled.add(entry.data);
      }
    } else if (entry.type === 'message' && entry.message.role === 'user' && entry.submission) {
      received.add(entry.submission.id);
    }
  }
  return { posts, received, handled, rewound };
}

export function stagedChatPosts(branch: ReadonlyArray<SessionEntry>): Array<ChatPost> {
  const { posts, received, handled } = chatBranch(branch);
  return [...posts.values()].flatMap(({ post }) => (received.has(post.submission.id) || handled.has(post.submission.id) ? [] : [post]));
}

export interface ConversationLine {
  id: string;
  author: string;
  message: string;
}

/** Use the original post's position and cursor even after Pi consumes it. */
export function recentConversation(branch: ReadonlyArray<SessionEntry>): Array<ConversationLine> {
  const { posts } = chatBranch(branch);
  const lines: Array<ConversationLine> = [];
  for (let index = branch.length - 1; index >= 0 && lines.length < 50; index--) {
    const entry = branch[index];
    if (entry.type === 'custom') {
      const post = readChatPost(entry);
      if (post && posts.has(post.submission.id)) {
        lines.push({ id: post.submission.id, author: post.author?.handle ?? post.submission.username, message: post.message });
      }
    } else if (entry.type === 'message' && (entry.message.role === 'user' || entry.message.role === 'assistant')) {
      if (entry.submission && posts.has(entry.submission.id)) {
        continue;
      }
      const message = contentText(entry.message.content);
      if (message.trim()) {
        lines.push({ id: entry.id, author: entry.message.role === 'assistant' ? 'coding' : (entry.submission?.username ?? 'user'), message });
      }
    }
  }
  return lines.reverse();
}

function displayEntry(entry: CustomEntry | UserEntry, post: ChatPost, id = entry.id): UserEntry {
  return { id, parentId: entry.parentId, timestamp: entry.timestamp, type: 'message', message: userMessageForPost(post), submission: post.submission };
}

/** The tree needs a stable backend ID before and after Pi consumes a directed post. */
export function* projectDirectedPosts(entries: ReadonlyArray<SessionEntry>): Generator<SessionEntry> {
  const { posts } = chatBranch(entries);
  for (const entry of entries) {
    if (entry.type === 'custom' && entry.customType === CHAT_POST) {
      const post = readChatPost(entry);
      if (post?.author && posts.has(post.submission.id)) {
        yield displayEntry(entry, post);
      }
    } else if (!(entry.type === 'message' && entry.message.role === 'user' && entry.submission && posts.get(entry.submission.id)?.post.author)) {
      yield entry;
    }
  }
}

/** Keep each post at its transcript position, even when Pi received the batch in a different order. */
export function projectChatEntries(entries: ReadonlyArray<SessionEntry>, branch: ReadonlyArray<SessionEntry>): ReadonlyArray<SessionEntry> {
  const { posts, received, handled, rewound } = chatBranch(branch);
  if (posts.size === 0 && !rewound.size) {
    return entries;
  }
  const visible = new Set(entries.map(({ id }) => id));
  const nativeIds = new Map<string, string>();
  for (const entry of entries) {
    if (entry.type === 'message' && entry.message.role === 'user' && entry.submission) {
      nativeIds.set(entry.submission.id, entry.id);
    }
  }
  const projected = entries.flatMap((entry): Array<SessionEntry> => {
    if (entry.type === 'custom' && entry.customType === CHAT_POST) {
      const post = readChatPost(entry);
      return post && !rewound.has(post.submission.id) ? [displayEntry(entry, post, nativeIds.get(post.submission.id))] : [];
    }
    if (entry.type === 'message' && entry.message.role === 'user' && entry.submission) {
      const source = posts.get(entry.submission.id);
      if (source) {
        return visible.has(source.entry.id) ? [] : [displayEntry(entry, source.post)];
      }
    }
    return [entry];
  });
  if (projected[0]?.type === 'compaction') {
    const waiting = [...posts].flatMap(([id, { entry, post }]) => (!visible.has(entry.id) && !received.has(id) && !handled.has(id) ? [displayEntry(entry, post)] : []));
    if (waiting.length > 0) {
      return [projected[0], ...waiting, ...projected.slice(1)];
    }
  }
  return projected;
}
