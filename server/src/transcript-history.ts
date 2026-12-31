import { sessionEntryToContextMessages } from '@earendil-works/pi-coding-agent';
import type { SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent';
import type { PimoteAgentMessage, TranscriptEntry, TranscriptQuery, TranscriptWindow } from '../../shared/dist/index.js';
import { mapAgentMessage, mapCustomEntry } from './message-mapper.js';
import { CHAT_POST, CHAT_POST_HANDLED, CHAT_POST_REWOUND, CHAT_SHARED, readChatPost, rewoundPostIds, userMessageForPost } from './session-chat-posts.js';
import { lightMessage } from './transcript-light.js';
import { transcriptWindow } from './transcript-window.js';

type Manager = Pick<SessionManager, 'getBranch' | 'getLeafId' | 'getEntry'>;
type Visible = (customType: string) => boolean;
type Annotate = (messages: ReadonlyArray<PimoteAgentMessage>, liveTail: boolean) => Array<PimoteAgentMessage>;

interface Item {
  position: number;
  entry: SessionEntry;
  ref: TranscriptEntry;
  role?: string;
}

interface Row {
  liveTail?: boolean;
  head: Item;
  items: Array<Item>;
}

function visibleRole(entry: SessionEntry, visible: Visible, basePrompt?: SessionEntry): string | undefined {
  switch (entry.type) {
    case 'message':
      if (entry === basePrompt || (entry.message.role === 'custom' && !entry.message.display)) {
        return;
      }
      return entry.message.role;
    case 'custom_message':
      return entry.display ? 'custom' : undefined;
    case 'custom':
      return ![CHAT_POST_HANDLED, CHAT_POST_REWOUND, CHAT_SHARED].includes(entry.customType) && visible(entry.customType) ? 'custom' : undefined;
    case 'compaction':
      return 'compactionSummary';
    case 'branch_summary':
      return entry.summary ? 'branchSummary' : undefined;
    default:
      return;
  }
}

/** Group references only. Bodies, image URLs and presentations are built on demand. */
function groupBranch(branch: ReadonlyArray<SessionEntry>, visible: Visible) {
  const basePrompt = branch.find((entry) => entry.type === 'message' && entry.message.role === 'system');
  const rewound = rewoundPostIds(branch);
  const posts = new Map<string, Item>();
  const pendingCalls = new Map<string, Row>();
  let latestAssistant: Row | undefined;
  const rows: Array<Row> = [];
  const items: Array<Item> = [];
  for (const entry of branch) {
    const { id, parentId, type } = entry;
    const ref: TranscriptEntry = { id, parentId, type, visible: false };
    const item: Item = { position: items.length, entry, ref };
    items.push(item);
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      latestAssistant = undefined;
      pendingCalls.clear();
    }
    if (
      entry.type === 'message' &&
      ['assistant', 'user', 'toolResult', 'system', 'custom'].includes(entry.message.role) &&
      (!('content' in entry.message) ||
        entry.message.content === undefined ||
        entry.message.content === null ||
        (entry.message.role === 'assistant' && !Array.isArray(entry.message.content)))
    ) {
      rows.at(-1)?.items.push(item);
      continue;
    }
    if (entry.type === 'custom' && entry.customType === CHAT_POST) {
      const post = readChatPost(entry);
      if (post && !rewound.has(post.submission.id)) {
        posts.set(post.submission.id, item);
        item.role = 'user';
      }
    } else if (entry.type === 'message' && entry.message.role === 'toolResult') {
      const owner = pendingCalls.get(entry.message.toolCallId);
      if (owner) {
        pendingCalls.delete(entry.message.toolCallId);
        ref.ownerEntryId = owner.head.ref.id;
        item.role = 'toolResult';
        owner.items.push(item);
        continue;
      }
    } else if (entry.type === 'message' && entry.message.role === 'user' && entry.submission) {
      const post = posts.get(entry.submission.id);
      if (post) {
        post.ref.actionEntryId = id;
        ref.ownerEntryId = post.ref.id;
      } else {
        item.role = 'user';
      }
    } else {
      item.role = visibleRole(entry, visible, basePrompt);
    }
    if (!item.role) {
      rows.at(-1)?.items.push(item);
      continue;
    }
    ref.visible = true;
    const row = { head: item, items: rows.length ? [item] : [...items] };
    rows.push(row);
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      latestAssistant = row;
      for (const block of entry.message.content) {
        if (block.type === 'toolCall') {
          pendingCalls.set(block.id, row);
        }
      }
    }
  }
  return { rows, items, latestAssistant };
}

function messageFor({ entry, role }: Item): PimoteAgentMessage {
  if (entry.type === 'custom') {
    const post = readChatPost(entry);
    if (!post) {
      return mapCustomEntry(entry);
    }
    return { ...mapAgentMessage(userMessageForPost(post)), entryId: entry.id, submissionId: post.submission.id, username: post.submission.username };
  }
  // A compaction may also carry a full system prompt. Only project the summary.
  const message = sessionEntryToContextMessages(entry).find((candidate) => candidate.role === role);
  if (!message) {
    throw new Error(`No transcript message for ${entry.id}`);
  }
  const mapped = { ...mapAgentMessage(message), entryId: entry.id };
  if (entry.type === 'message' && role === 'user' && entry.submission) {
    mapped.submissionId = entry.submission.id;
    mapped.username = entry.submission.username;
  }
  return mapped;
}

function projectRow(row: Row, include: (id: string) => boolean, light: boolean, annotate?: Annotate) {
  const selected = row.items.filter((item) => item.role && include(item.ref.id));
  if (!selected.length) {
    return;
  }
  const source = annotate ? row.items.filter((item) => item.role) : selected;
  const messages = source.map(messageFor);
  const projected = annotate ? annotate(messages, row.liveTail === true) : messages;
  for (const [index, item] of source.entries()) {
    if (include(item.ref.id)) {
      item.ref.message = light ? lightMessage(projected[index]) : projected[index];
    }
  }
}

export function createTranscriptHistory(manager: Manager, visible: Visible, annotate?: Annotate) {
  function path(leafId = manager.getLeafId()) {
    if (leafId !== null && !manager.getEntry(leafId)) {
      throw new Error('Unknown transcript leaf');
    }
    const branch = groupBranch(leafId === null ? [] : manager.getBranch(leafId), visible);
    if (annotate && branch.latestAssistant && leafId === manager.getLeafId()) {
      branch.latestAssistant.liveTail = true;
    }
    return branch;
  }

  function window(query: TranscriptQuery): TranscriptWindow {
    return transcriptWindow(path(query.leafId), query, (row, include) => projectRow(row, include, true, annotate));
  }

  function content(entryIds: ReadonlyArray<string>, leafId?: string): TranscriptWindow {
    const { rows, items } = path(leafId);
    const ids = new Set(entryIds);
    const entries = items.filter((item) => ids.has(item.ref.id)).map((item) => item.ref);
    if (entries.length !== ids.size) {
      if (leafId !== undefined) {
        throw new Error('Transcript entry is not on the requested branch');
      }
      // Evicted content can still be addressed after the observer switches paths.
      const found = new Set(entries.map((entry) => entry.id));
      for (const id of ids) {
        if (found.has(id)) {
          continue;
        }
        const item = itemById(id);
        if (!item) {
          throw new Error('Unknown transcript entry');
        }
        if (item.role) {
          const message = messageFor(item);
          item.ref.message = annotate ? annotate([message], false)[0] : message;
        }
        entries.push(item.ref);
      }
    }
    for (const row of rows) {
      if (row.items.some((item) => ids.has(item.ref.id))) {
        projectRow(row, (id) => ids.has(id), false, annotate);
      }
    }
    return { entries, hasOlder: false, hasNewer: false };
  }

  function actionTarget(entryId: string): string {
    const entry = manager.getEntry(entryId);
    if (entry?.type !== 'custom' || entry.customType !== CHAT_POST) {
      return entryId;
    }
    return path().items.find((item) => item.ref.id === entryId)?.ref.actionEntryId ?? entryId;
  }

  function itemById(entryId: string): Item | undefined {
    const entry = manager.getEntry(entryId);
    if (!entry) {
      return;
    }
    const context = [entry];
    if (entry.type === 'message') {
      const { message, submission } = entry;
      const needsOwner = message.role === 'toolResult' || (message.role === 'user' && submission) || message.role === 'system';
      let parentId = entry.parentId;
      const seen = new Set<string>();
      while (needsOwner && parentId !== null && !seen.has(parentId)) {
        seen.add(parentId);
        const parent = manager.getEntry(parentId);
        if (!parent) {
          break;
        }
        if (message.role === 'toolResult' && parent.type === 'message' && parent.message.role === 'assistant') {
          context.unshift(parent);
          break;
        }
        if (message.role === 'user' && parent.type === 'custom' && readChatPost(parent)?.submission.id === submission?.id) {
          context.unshift(parent);
          break;
        }
        if (message.role === 'system' && parent.type === 'message' && parent.message.role === 'system') {
          context.unshift(parent);
          break;
        }
        parentId = parent.parentId;
      }
    }
    return groupBranch(context, visible).items.at(-1);
  }

  function reference(entryId: string): Omit<TranscriptEntry, 'message'> | undefined {
    return itemById(entryId)?.ref;
  }

  return { window, content, actionTarget, reference };
}
