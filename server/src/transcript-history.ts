import { sessionEntryToContextMessages } from '@earendil-works/pi-coding-agent';
import type { SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent';
import type { PimoteAgentMessage, TranscriptAttachment, TranscriptEntry, TranscriptQuery, TranscriptWindow } from '../../shared/dist/index.js';
import { extractHarnessSwitchDetails, mapAgentMessage, mapCustomEntry } from './message-mapper.js';
import { CHAT_POST, CHAT_POST_HANDLED, CHAT_POST_REWOUND, CHAT_SHARED, readChatPost, rewoundPostIds, userMessageForPost } from './session-chat-posts.js';
import type { SessionSurfaceSync } from './session-surface.js';
import { lightMessage } from './transcript-light.js';
import { transcriptWindow } from './transcript-window.js';

type Manager = Pick<SessionManager, 'getBranch' | 'getLeafId' | 'getEntry'>;
type Visible = (customType: string) => boolean;
type Annotate = (messages: ReadonlyArray<PimoteAgentMessage>, liveTail: boolean) => Array<PimoteAgentMessage>;

interface Item<T> {
  position: number;
  entry: T;
  ref: TranscriptEntry;
  role?: string;
}

interface Row<T> {
  liveTail?: boolean;
  head: Item<T>;
  items: Array<Item<T>>;
}

class TranscriptPath<T> {
  readonly rows: Array<Row<T>> = [];
  readonly items: Array<Item<T>> = [];
  readonly pendingCalls = new Map<string, Row<T>>();

  append(entry: T, id: string, parentId: string | null, type: string): Item<T> {
    const item = { position: this.items.length, entry, ref: { id, parentId, type, visible: false } };
    this.items.push(item);
    return item;
  }

  group(item: Item<T>, resultId?: string): Row<T> | undefined {
    if (resultId !== undefined) {
      const owner = this.pendingCalls.get(resultId);
      if (owner) {
        this.pendingCalls.delete(resultId);
        item.ref.ownerEntryId = owner.head.ref.id;
        item.role = 'toolResult';
        owner.items.push(item);
        return;
      }
    }
    if (!item.role) {
      this.rows.at(-1)?.items.push(item);
      return;
    }
    item.ref.visible = true;
    const row = { head: item, items: this.rows.length ? [item] : [...this.items] };
    this.rows.push(row);
    return row;
  }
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
  const posts = new Map<string, Item<SessionEntry>>();
  const path = new TranscriptPath<SessionEntry>();
  let latestAssistant: Row<SessionEntry> | undefined;
  for (const entry of branch) {
    const item = path.append(entry, entry.id, entry.parentId, entry.type);
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      latestAssistant = undefined;
      path.pendingCalls.clear();
    }
    if (
      entry.type === 'message' &&
      ['assistant', 'user', 'toolResult', 'system', 'custom'].includes(entry.message.role) &&
      (!('content' in entry.message) ||
        entry.message.content === undefined ||
        entry.message.content === null ||
        (entry.message.role === 'assistant' && !Array.isArray(entry.message.content)))
    ) {
      path.group(item);
      continue;
    }
    if (entry.type === 'custom' && entry.customType === CHAT_POST) {
      const post = readChatPost(entry);
      if (post && !rewound.has(post.submission.id)) {
        posts.set(post.submission.id, item);
        item.role = 'user';
      }
    } else if (entry.type === 'message' && entry.message.role === 'toolResult') {
      path.group(item, entry.message.toolCallId);
      continue;
    } else if (entry.type === 'message' && entry.message.role === 'user' && entry.submission) {
      const post = posts.get(entry.submission.id);
      if (post) {
        post.ref.actionEntryId = entry.id;
        item.ref.ownerEntryId = post.ref.id;
      } else {
        item.role = 'user';
      }
    } else {
      item.role = visibleRole(entry, visible, basePrompt);
    }
    const row = path.group(item);
    if (row && entry.type === 'message' && entry.message.role === 'assistant') {
      latestAssistant = row;
      for (const block of entry.message.content) {
        if (block.type === 'toolCall') {
          path.pendingCalls.set(block.id, row);
        }
      }
    }
  }
  return { path, latestAssistant };
}

function nativeMessage({ entry, role }: Item<SessionEntry>): PimoteAgentMessage {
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
  if (entry.type === 'compaction' && role === 'compactionSummary') {
    const harnessSwitch = extractHarnessSwitchDetails(entry.details);
    if (harnessSwitch) {
      mapped.harnessSwitch = harnessSwitch;
    }
  }
  return mapped;
}

function locate<T>({ rows, items }: TranscriptPath<T>, anchor: TranscriptQuery['anchor']) {
  if (anchor.kind === 'tail') {
    return { index: rows.length - 1 };
  }
  const target = items.find((item) => item.ref.id === anchor.entryId);
  if (anchor.entryId !== undefined && !target) {
    throw new Error('Transcript anchor is not on the requested branch');
  }
  const owner = target?.ref.ownerEntryId ?? target?.ref.id;
  let position = target ? rows.findIndex((row) => row.head.ref.id === owner) : rows.length;
  if (position < 0) {
    // A state-only anchor sits between visible rows.
    position = 0;
    for (const item of items) {
      if (item === target) {
        break;
      }
      if (item.ref.visible) {
        position++;
      }
    }
    if (anchor.kind === 'after') {
      return { index: position };
    }
    if (anchor.kind === 'around') {
      position = Math.min(position, rows.length - 1);
    }
  }
  if (anchor.kind === 'before' || anchor.kind === 'after') {
    return { index: position + (anchor.kind === 'before' ? -1 : 1) };
  }
  if (anchor.kind === 'previous') {
    position--;
    while (position >= 0 && rows[position].head.role !== anchor.role) {
      position--;
    }
  }
  return { index: position, anchorId: rows[position]?.head.ref.id };
}

function transcriptReader<T>(
  path: (leafId?: string) => TranscriptPath<T>,
  messageFor: (item: Item<T>) => PimoteAgentMessage,
  annotate?: Annotate,
  itemById?: (id: string) => Item<T> | undefined,
) {
  function projectRow(row: Row<T>, include: (id: string) => boolean, light: boolean) {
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

  function window(query: TranscriptQuery): TranscriptWindow {
    const branch = path(query.leafId);
    const { rows, items } = branch;
    const { index, anchorId } = locate(branch, query.anchor);
    const known = new Set(query.knownEntryIds);
    let first = items.length;
    let last = -1;
    let bytes = 0;
    let start = index;
    let end = index;
    for (let i = 0; i < query.count; i++) {
      const forward = query.anchor.kind === 'after' || (query.anchor.kind === 'around' && (start === 0 || (end < rows.length - 1 && i % 2 === 0)));
      const next = i === 0 ? index : forward ? end + 1 : start - 1;
      const row = rows[next];
      if (!row) {
        break;
      }
      // Charge each parent link once, including bridges to a result beyond a visible notice.
      const rowStart = row.items[0].position;
      const rowEnd = row.items.at(-1)?.position ?? rowStart;
      const left = i === 0 ? rowStart : Math.min(rowStart, first);
      const right = i === 0 ? rowEnd : Math.max(rowEnd, last);
      for (let p = left; p < first && p <= right; p++) {
        bytes += Buffer.byteLength(JSON.stringify(items[p].ref)) + 1;
      }
      if (i > 0) {
        for (let p = last + 1; p <= right; p++) {
          bytes += Buffer.byteLength(JSON.stringify(items[p].ref)) + 1;
        }
      }
      projectRow(row, (id) => !known.has(id), true);
      for (const { ref } of row.items) {
        if (ref.message) {
          bytes += Buffer.byteLength(JSON.stringify(ref.message)) + 11;
        }
      }
      if (i > 0 && bytes > (query.maxBytes ?? 256 * 1024)) {
        for (const item of row.items) {
          delete item.ref.message;
        }
        break;
      }
      start = Math.min(start, next);
      end = Math.max(end, next);
      first = left;
      last = right;
    }
    // Results may follow an interleaved notice. Preserve the complete parent chain even if the notice body is on the next page.
    const entries = (rows.length ? items.slice(first, last + 1) : items).map((item) => item.ref);
    return { entries, hasOlder: start > 0, hasNewer: end < rows.length - 1, anchorId, firstId: rows[start]?.head.ref.id, lastId: rows[end]?.head.ref.id };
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
        const item = itemById?.(id);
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
        projectRow(row, (id) => ids.has(id), false);
      }
    }
    return { entries, hasOlder: false, hasNewer: false };
  }

  return { window, content };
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
    return branch.path;
  }

  function actionTarget(entryId: string): string {
    const entry = manager.getEntry(entryId);
    if (entry?.type !== 'custom' || entry.customType !== CHAT_POST) {
      return entryId;
    }
    return path().items.find((item) => item.ref.id === entryId)?.ref.actionEntryId ?? entryId;
  }

  function itemById(entryId: string): Item<SessionEntry> | undefined {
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
    return groupBranch(context, visible).path.items.at(-1);
  }

  function reference(entryId: string): Omit<TranscriptEntry, 'message'> | undefined {
    return itemById(entryId)?.ref;
  }

  return { ...transcriptReader(path, nativeMessage, annotate, itemById), actionTarget, reference };
}

function externalEntryId(message: PimoteAgentMessage, index: number): string {
  return message.entryId ?? `external-message-${index}`;
}

export function externalTranscriptHistory(messages: ReadonlyArray<PimoteAgentMessage>) {
  function path(leafId?: string) {
    const branch = new TranscriptPath<PimoteAgentMessage>();
    let parentId: string | null = null;
    for (const [index, message] of messages.entries()) {
      if (parentId === leafId) {
        break;
      }
      const id = externalEntryId(message, index);
      const item = branch.append(message, id, parentId, 'message');
      parentId = id;
      if (message.role === 'toolResult') {
        branch.group(item, message.content.find((block) => block.type === 'tool_result')?.toolCallId);
        continue;
      }
      if (message.role !== 'custom' || message.display !== false) {
        item.role = message.role;
      }
      const row = branch.group(item);
      if (row && message.role === 'assistant') {
        // External calls can run concurrently across separate assistant messages.
        for (const block of message.content) {
          if (block.type === 'tool_call' && block.toolCallId) {
            branch.pendingCalls.set(block.toolCallId, row);
          }
        }
      }
    }
    if (leafId !== undefined && parentId !== leafId) {
      throw new Error('Unknown transcript leaf');
    }
    return branch;
  }

  return transcriptReader(path, ({ entry, ref }) => (entry.entryId ? entry : { ...entry, entryId: ref.id }));
}

export function externalTranscriptSync(sync: SessionSurfaceSync, attachment: TranscriptAttachment): SessionSurfaceSync {
  const { snapshot, ...rest } = sync;
  if (!snapshot) {
    return sync;
  }
  const { messages, branchEntryIds: _, ...baseline } = snapshot;
  const last = messages.at(-1);
  const leafId = last ? externalEntryId(last, messages.length - 1) : null;
  const window = attachment.initial && externalTranscriptHistory(messages).window(attachment.initial);
  return { ...rest, transcript: { ...baseline, type: 'transcript_sync', sessionId: snapshot.state.sessionId, leafId, window } };
}
