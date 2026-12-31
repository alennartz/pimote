import { randomUUID } from 'node:crypto';
import { access, appendFile, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { ConversationId, HarnessSwitchDetails, PimoteAgentMessage, PimoteMessageContent, PimoteTokenTotals, PimoteTreeNode } from '../../shared/dist/index.js';
import type { ExternalConversationRecord } from './external-conversation-storage.js';
import { extractHarnessSwitchDetails, mapAgentMessage, mapContextEntries } from './message-mapper.js';
import { projectDirectedPosts } from './conversation-chat-posts.js';
import { NATIVE_HARNESS_ID } from './conversation-features.js';

export interface ConversationSessionBinding {
  id: string;
  harnessId: string;
  harnessLabel: string;
  backendRef: string;
  model?: { provider: string; id: string; name: string };
  thinkingLevel?: string;
  created: string;
  tipEntryId?: string;
  pendingSeedContext?: string;
}

export interface ConversationTreeEntry {
  id: string;
  parentId: string | null;
  sessionId: string;
  timestamp: string;
  kind: 'message' | 'compaction' | 'harness_switch' | 'branch_summary';
  message?: PimoteAgentMessage;
  backendEntryId?: string;
  forkCursor?: string;
  summary?: string;
  harnessSwitch?: HarnessSwitchDetails;
  customPrompt?: string;
}

export interface ConversationRecord {
  version: 1;
  id: ConversationId;
  workspacePath: string;
  name?: string;
  harnessTitle?: string;
  archived: boolean;
  created: string;
  modified: string;
  sessions: Array<ConversationSessionBinding>;
  entries: Array<ConversationTreeEntry>;
  leafId: string | null;
  activeSessionId: string;
  pendingSeedContext?: string;
  tokenUsage?: PimoteTokenTotals;
  lifetimeCostUsd?: number;
  preferences?: { modelId?: string; thinkingLevel?: string };
  stagedContext?: Array<{ entryId: string; bytes: number }>;
  kickoff?: { starterEntryId: string; startedAtMs: number };
  turnPending: boolean;
}

export interface ConversationEntryAppendUpdates {
  leafId?: string | null;
  activeSessionId?: string;
  modified?: string;
  turnPending?: boolean;
  updateSessionTip?: boolean;
}

export interface ConversationMetaPatch {
  name?: string | null;
  harnessTitle?: string | null;
  archived?: boolean;
  modified?: string;
  leafId?: string | null;
  activeSessionId?: string;
  pendingSeedContext?: string | null;
  tokenUsage?: PimoteTokenTotals | null;
  lifetimeCostUsd?: number | null;
  preferences?: { modelId?: string; thinkingLevel?: string } | null;
  stagedContext?: Array<{ entryId: string; bytes: number }> | null;
  kickoff?: { starterEntryId: string; startedAtMs: number } | null;
  turnPending?: boolean;
  sessionTip?: { sessionId: string; tipEntryId?: string };
  entryForkCursor?: { entryId: string; forkCursor: string };
}

interface ConversationHeaderLine {
  type: 'header';
  version: 1;
  id: string;
  workspacePath: string;
  name?: string;
  harnessTitle?: string;
  archived: boolean;
  created: string;
  modified: string;
  leafId: string | null;
  activeSessionId: string;
  pendingSeedContext?: string;
  tokenUsage?: PimoteTokenTotals;
  lifetimeCostUsd?: number;
  preferences?: { modelId?: string; thinkingLevel?: string };
  stagedContext?: Array<{ entryId: string; bytes: number }>;
  kickoff?: { starterEntryId: string; startedAtMs: number };
  turnPending: boolean;
}

interface ConversationSessionLine {
  type: 'session';
  session: ConversationSessionBinding;
  activeSessionId?: string;
  modified?: string;
}

interface ConversationEntryLine {
  type: 'entry';
  entry: ConversationTreeEntry;
  leafId?: string | null;
  activeSessionId?: string;
  modified?: string;
  turnPending?: boolean;
  updateSessionTip?: boolean;
}

interface ConversationMetaLine {
  type: 'meta';
  patch: ConversationMetaPatch;
}

type ConversationJsonlLine = ConversationHeaderLine | ConversationSessionLine | ConversationEntryLine | ConversationMetaLine;

const SAFE_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TREE_PREVIEW_MAX_CHARS = 200;

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isSafeConversationId(id: string): boolean {
  return SAFE_CONVERSATION_ID.test(id) && !id.includes('..');
}

function assertSafeConversationId(id: string): string {
  if (!isSafeConversationId(id)) {
    throw new Error(`Invalid conversation ID: ${id}`);
  }
  return id;
}

function isHeaderLine(value: unknown): value is ConversationHeaderLine {
  return (
    isObject(value) &&
    'type' in value &&
    value.type === 'header' &&
    'version' in value &&
    value.version === 1 &&
    'id' in value &&
    typeof value.id === 'string' &&
    'workspacePath' in value &&
    typeof value.workspacePath === 'string' &&
    'archived' in value &&
    typeof value.archived === 'boolean' &&
    'created' in value &&
    typeof value.created === 'string' &&
    'modified' in value &&
    typeof value.modified === 'string' &&
    'leafId' in value &&
    (typeof value.leafId === 'string' || value.leafId === null) &&
    'activeSessionId' in value &&
    typeof value.activeSessionId === 'string' &&
    'turnPending' in value &&
    typeof value.turnPending === 'boolean'
  );
}

function isSessionBinding(value: unknown): value is ConversationSessionBinding {
  return (
    isObject(value) &&
    'id' in value &&
    typeof value.id === 'string' &&
    'harnessId' in value &&
    typeof value.harnessId === 'string' &&
    'harnessLabel' in value &&
    typeof value.harnessLabel === 'string' &&
    'backendRef' in value &&
    typeof value.backendRef === 'string' &&
    'created' in value &&
    typeof value.created === 'string'
  );
}

function isTreeEntry(value: unknown): value is ConversationTreeEntry {
  return (
    isObject(value) &&
    'id' in value &&
    typeof value.id === 'string' &&
    'parentId' in value &&
    (typeof value.parentId === 'string' || value.parentId === null) &&
    'sessionId' in value &&
    typeof value.sessionId === 'string' &&
    'timestamp' in value &&
    typeof value.timestamp === 'string' &&
    'kind' in value &&
    (value.kind === 'message' || value.kind === 'compaction' || value.kind === 'harness_switch' || value.kind === 'branch_summary')
  );
}

function applyMetaPatch(record: ConversationRecord, patch: ConversationMetaPatch): void {
  if ('name' in patch) {
    if (patch.name === null || patch.name === undefined) {
      delete record.name;
    } else {
      record.name = patch.name;
    }
  }
  if ('harnessTitle' in patch) {
    if (patch.harnessTitle === null || patch.harnessTitle === undefined) {
      delete record.harnessTitle;
    } else {
      record.harnessTitle = patch.harnessTitle;
    }
  }
  if (typeof patch.archived === 'boolean') {
    record.archived = patch.archived;
  }
  if (typeof patch.modified === 'string') {
    record.modified = patch.modified;
  }
  if ('leafId' in patch && (typeof patch.leafId === 'string' || patch.leafId === null)) {
    record.leafId = patch.leafId;
  }
  if (typeof patch.activeSessionId === 'string') {
    record.activeSessionId = patch.activeSessionId;
  }
  if ('pendingSeedContext' in patch) {
    if (patch.pendingSeedContext === null || patch.pendingSeedContext === undefined) {
      delete record.pendingSeedContext;
    } else {
      record.pendingSeedContext = patch.pendingSeedContext;
    }
  }
  if ('tokenUsage' in patch) {
    if (patch.tokenUsage === null || patch.tokenUsage === undefined) {
      delete record.tokenUsage;
    } else {
      record.tokenUsage = patch.tokenUsage;
    }
  }
  if ('lifetimeCostUsd' in patch) {
    if (patch.lifetimeCostUsd === null || patch.lifetimeCostUsd === undefined) {
      delete record.lifetimeCostUsd;
    } else {
      record.lifetimeCostUsd = patch.lifetimeCostUsd;
    }
  }
  if ('preferences' in patch) {
    if (patch.preferences === null || patch.preferences === undefined) {
      delete record.preferences;
    } else {
      record.preferences = patch.preferences;
    }
  }
  if ('stagedContext' in patch) {
    if (patch.stagedContext === null || patch.stagedContext === undefined) {
      delete record.stagedContext;
    } else {
      record.stagedContext = patch.stagedContext;
    }
  }
  if ('kickoff' in patch) {
    if (patch.kickoff === null || patch.kickoff === undefined) {
      delete record.kickoff;
    } else {
      record.kickoff = patch.kickoff;
    }
  }
  if (typeof patch.turnPending === 'boolean') {
    record.turnPending = patch.turnPending;
  }
  if (patch.sessionTip) {
    const binding = record.sessions.find((session) => session.id === patch.sessionTip?.sessionId);
    if (binding) {
      if (patch.sessionTip.tipEntryId === undefined) {
        delete binding.tipEntryId;
      } else {
        binding.tipEntryId = patch.sessionTip.tipEntryId;
      }
    }
  }
  if (patch.entryForkCursor) {
    const entry = record.entries.find((candidate) => candidate.id === patch.entryForkCursor?.entryId);
    if (entry) {
      entry.forkCursor = patch.entryForkCursor.forkCursor;
    }
  }
}

function parseConversationJsonl(raw: string): ConversationRecord | undefined {
  const lines = raw.split('\n');
  let record: ConversationRecord | undefined;
  const sessionIndexById = new Map<string, number>();
  const entryIndexById = new Map<string, number>();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Tolerate a truncated trailing line after an abrupt crash.
      continue;
    }

    if (!record) {
      if (!isHeaderLine(parsed)) {
        return undefined;
      }
      record = {
        version: 1,
        id: parsed.id,
        workspacePath: parsed.workspacePath,
        archived: parsed.archived,
        created: parsed.created,
        modified: parsed.modified,
        sessions: [],
        entries: [],
        leafId: parsed.leafId,
        activeSessionId: parsed.activeSessionId,
        turnPending: parsed.turnPending,
      };
      if (parsed.name !== undefined) {
        record.name = parsed.name;
      }
      if (parsed.harnessTitle !== undefined) {
        record.harnessTitle = parsed.harnessTitle;
      }
      if (parsed.pendingSeedContext !== undefined) {
        record.pendingSeedContext = parsed.pendingSeedContext;
      }
      if (parsed.tokenUsage !== undefined) {
        record.tokenUsage = parsed.tokenUsage;
      }
      if (parsed.lifetimeCostUsd !== undefined) {
        record.lifetimeCostUsd = parsed.lifetimeCostUsd;
      }
      if (parsed.preferences !== undefined) {
        record.preferences = parsed.preferences;
      }
      if (parsed.stagedContext !== undefined) {
        record.stagedContext = parsed.stagedContext;
      }
      if (parsed.kickoff !== undefined) {
        record.kickoff = parsed.kickoff;
      }
      continue;
    }

    if (!isObject(parsed) || !('type' in parsed) || typeof parsed.type !== 'string') {
      continue;
    }

    if (parsed.type === 'session' && 'session' in parsed && isSessionBinding(parsed.session)) {
      const existingIndex = sessionIndexById.get(parsed.session.id);
      if (existingIndex !== undefined) {
        record.sessions[existingIndex] = parsed.session;
      } else {
        sessionIndexById.set(parsed.session.id, record.sessions.length);
        record.sessions.push(parsed.session);
      }
      if ('activeSessionId' in parsed && typeof parsed.activeSessionId === 'string') {
        record.activeSessionId = parsed.activeSessionId;
      }
      if ('modified' in parsed && typeof parsed.modified === 'string') {
        record.modified = parsed.modified;
      }
    } else if (parsed.type === 'entry' && 'entry' in parsed && isTreeEntry(parsed.entry)) {
      const existingIndex = entryIndexById.get(parsed.entry.id);
      if (existingIndex !== undefined) {
        record.entries[existingIndex] = parsed.entry;
      } else {
        entryIndexById.set(parsed.entry.id, record.entries.length);
        record.entries.push(parsed.entry);
      }
      if ('leafId' in parsed && (typeof parsed.leafId === 'string' || parsed.leafId === null)) {
        record.leafId = parsed.leafId;
      }
      if ('activeSessionId' in parsed && typeof parsed.activeSessionId === 'string') {
        record.activeSessionId = parsed.activeSessionId;
      }
      if ('modified' in parsed && typeof parsed.modified === 'string') {
        record.modified = parsed.modified;
      }
      if ('turnPending' in parsed && typeof parsed.turnPending === 'boolean') {
        record.turnPending = parsed.turnPending;
      }
      if ('updateSessionTip' in parsed && parsed.updateSessionTip === true) {
        const idx = sessionIndexById.get(parsed.entry.sessionId);
        if (idx !== undefined) {
          record.sessions[idx].tipEntryId = parsed.entry.id;
        }
      }
    } else if (parsed.type === 'meta' && 'patch' in parsed && isObject(parsed.patch)) {
      applyMetaPatch(record, parsed.patch);
    }
  }

  return record;
}

function serializeConversationRecord(record: ConversationRecord): string {
  const header: ConversationHeaderLine = {
    type: 'header',
    version: 1,
    id: record.id,
    workspacePath: record.workspacePath,
    archived: record.archived,
    created: record.created,
    modified: record.modified,
    leafId: record.leafId,
    activeSessionId: record.activeSessionId,
    turnPending: record.turnPending,
  };
  if (record.name !== undefined) {
    header.name = record.name;
  }
  if (record.harnessTitle !== undefined) {
    header.harnessTitle = record.harnessTitle;
  }
  if (record.pendingSeedContext !== undefined) {
    header.pendingSeedContext = record.pendingSeedContext;
  }
  if (record.tokenUsage !== undefined) {
    header.tokenUsage = record.tokenUsage;
  }
  if (record.lifetimeCostUsd !== undefined) {
    header.lifetimeCostUsd = record.lifetimeCostUsd;
  }
  if (record.preferences !== undefined) {
    header.preferences = record.preferences;
  }
  if (record.stagedContext !== undefined) {
    header.stagedContext = record.stagedContext;
  }
  if (record.kickoff !== undefined) {
    header.kickoff = record.kickoff;
  }

  const lines: Array<string> = [JSON.stringify(header)];
  for (const session of record.sessions) {
    const line: ConversationSessionLine = { type: 'session', session };
    lines.push(JSON.stringify(line));
  }
  for (const entry of record.entries) {
    const line: ConversationEntryLine = { type: 'entry', entry };
    lines.push(JSON.stringify(line));
  }
  return `${lines.join('\n')}\n`;
}

export class ConversationStore {
  constructor(private readonly directory: string) {}

  // A promoted conversation may have several Pi files with the same public ID.
  // Only the active binding belongs in the catalog, regardless of file mtime.
  private readonly bindings = new Map<string, string | null | undefined>();
  private loading?: Promise<void>;

  initialize(): Promise<void> {
    this.loading ??= this.listIds().then((ids) => {
      for (const id of ids) {
        this.bindings.set(id, undefined);
      }
    });
    return this.loading;
  }

  has(id: string): boolean {
    return this.bindings.has(id);
  }

  private activePiFile(record: ConversationRecord): string | null {
    const active = record.sessions.find(({ id }) => id === record.activeSessionId);
    return active?.harnessId === NATIVE_HARNESS_ID ? active.backendRef : null;
  }

  async isActivePiFile(id: string, path: string): Promise<boolean> {
    await this.initialize();
    const index = this.bindings;
    if (!index.has(id)) {
      return true;
    }
    if (index.get(id) === undefined) {
      const record = await this.read(id);
      if (index.has(id) && index.get(id) === undefined) {
        index.set(id, record ? this.activePiFile(record) : null);
      }
    }
    return !index.has(id) || index.get(id) === path;
  }

  pathFor(id: string): string {
    return join(this.directory, `${assertSafeConversationId(id)}.jsonl`);
  }

  async exists(id: string): Promise<boolean> {
    if (!isSafeConversationId(id)) {
      return false;
    }
    try {
      await access(this.pathFor(id));
      if (!this.bindings.has(id)) {
        this.bindings.set(id, undefined);
      }
      return true;
    } catch {
      return false;
    }
  }

  async read(id: string): Promise<ConversationRecord | undefined> {
    if (!isSafeConversationId(id)) {
      return undefined;
    }
    let raw: string;
    try {
      raw = await readFile(this.pathFor(id), 'utf8');
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
    const record = parseConversationJsonl(raw);
    return record?.id === id ? record : undefined;
  }

  async write(record: ConversationRecord): Promise<void> {
    await this.initialize();
    const filePath = this.pathFor(record.id);
    await mkdir(this.directory, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    const serialized = serializeConversationRecord(record);
    try {
      await writeFile(tmpPath, serialized, 'utf8');
      await rename(tmpPath, filePath);
      this.bindings.set(record.id, this.activePiFile(record));
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined);
      throw error;
    }
  }

  async appendSession(id: string, session: ConversationSessionBinding, updates?: { activeSessionId?: string; modified?: string }): Promise<void> {
    const line: ConversationSessionLine = { type: 'session', session };
    if (updates?.activeSessionId !== undefined) {
      line.activeSessionId = updates.activeSessionId;
    }
    if (updates?.modified !== undefined) {
      line.modified = updates.modified;
    }
    await this.appendLine(id, line);
  }

  async appendEntry(id: string, entry: ConversationTreeEntry, updates?: ConversationEntryAppendUpdates): Promise<void> {
    const line: ConversationEntryLine = { type: 'entry', entry };
    if (updates?.leafId !== undefined) {
      line.leafId = updates.leafId;
    }
    if (updates?.activeSessionId !== undefined) {
      line.activeSessionId = updates.activeSessionId;
    }
    if (updates?.modified !== undefined) {
      line.modified = updates.modified;
    }
    if (updates?.turnPending !== undefined) {
      line.turnPending = updates.turnPending;
    }
    if (updates?.updateSessionTip !== undefined) {
      line.updateSessionTip = updates.updateSessionTip;
    }
    await this.appendLine(id, line);
  }

  async appendMeta(id: string, patch: ConversationMetaPatch): Promise<void> {
    const line: ConversationMetaLine = { type: 'meta', patch };
    await this.appendLine(id, line);
  }

  async remove(id: string): Promise<void> {
    if (!isSafeConversationId(id)) {
      return;
    }
    await this.initialize();
    try {
      await unlink(this.pathFor(id));
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') {
        throw error;
      }
    }
    this.bindings.delete(id);
  }

  async listIds(): Promise<Array<string>> {
    let entries;
    try {
      entries = await readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
    const ids: Array<string> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) {
        continue;
      }
      const id = entry.name.slice(0, -'.jsonl'.length);
      if (isSafeConversationId(id)) {
        ids.push(id);
      }
    }
    return ids;
  }

  async list(): Promise<Array<ConversationRecord>> {
    const ids = await this.listIds();
    const records: Array<ConversationRecord> = [];
    for (const id of ids) {
      const record = await this.read(id);
      if (record) {
        records.push(record);
      }
    }
    return records;
  }

  private async appendLine(id: string, line: ConversationJsonlLine): Promise<void> {
    const filePath = this.pathFor(id);
    await this.initialize();
    await appendFile(filePath, `${JSON.stringify(line)}\n`, 'utf8');
    this.bindings.set(id, undefined);
  }
}

/** Walk `parentId` links from `fromEntryId ?? record.leafId` back to root, returning root-to-leaf order. */
export function getBranchEntries(record: Pick<ConversationRecord, 'entries' | 'leafId'>, fromEntryId?: string | null): Array<ConversationTreeEntry> {
  const startId = fromEntryId === undefined ? record.leafId : fromEntryId;
  if (!startId) {
    return [];
  }

  const byId = new Map<string, ConversationTreeEntry>();
  for (const entry of record.entries) {
    byId.set(entry.id, entry);
  }

  const path: Array<ConversationTreeEntry> = [];
  const visited = new Set<string>();
  let cursor: string | null = startId;
  while (cursor && !visited.has(cursor)) {
    const entry = byId.get(cursor);
    if (!entry) {
      break;
    }
    visited.add(cursor);
    path.push(entry);
    cursor = entry.parentId;
  }

  return path.reverse();
}

/** Project active branch entries into wire messages for transcript rendering. */
export function getBranchMessages(record: Pick<ConversationRecord, 'entries' | 'leafId'>, fromEntryId?: string | null): Array<PimoteAgentMessage> {
  const branch = getBranchEntries(record, fromEntryId);
  const messages: Array<PimoteAgentMessage> = [];

  for (const entry of branch) {
    if (entry.kind === 'message') {
      if (!entry.message) {
        continue;
      }
      const projected: PimoteAgentMessage = {
        ...entry.message,
        entryId: entry.id,
      };
      if (entry.forkCursor) {
        projected.canFork = true;
      }
      messages.push(projected);
    } else if (entry.kind === 'compaction' || entry.kind === 'harness_switch') {
      const projected: PimoteAgentMessage = {
        role: 'compactionSummary',
        entryId: entry.id,
        content: [{ type: 'text', text: entry.summary ?? '' }],
      };
      if (entry.harnessSwitch) {
        projected.harnessSwitch = entry.harnessSwitch;
      }
      messages.push(projected);
    } else if (entry.kind === 'branch_summary') {
      messages.push({
        role: 'branchSummary',
        entryId: entry.id,
        content: [{ type: 'text', text: entry.summary ?? '' }],
      });
    }
  }

  return messages;
}

function truncatePreview(value: string): string {
  if (value.length <= TREE_PREVIEW_MAX_CHARS) {
    return value;
  }
  return `${value.slice(0, TREE_PREVIEW_MAX_CHARS - 3)}...`;
}

function textFromMessageContent(content: ReadonlyArray<PimoteMessageContent>, separator = '\n'): string {
  const texts: Array<string> = [];
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    }
  }
  return texts.join(separator);
}

function previewForConversationEntry(entry: ConversationTreeEntry): string {
  if (entry.kind === 'message') {
    const message = entry.message;
    if (!message) {
      return 'message';
    }
    const text = textFromMessageContent(message.content);
    if (text) {
      return truncatePreview(text);
    }
    if (message.command) {
      return truncatePreview(`$ ${message.command}`);
    }
    return truncatePreview(message.role || 'message');
  }

  if (entry.kind === 'harness_switch') {
    const fallback = entry.harnessSwitch ? `Switched to ${entry.harnessSwitch.toHarnessLabel}` : 'harness_switch';
    return truncatePreview(entry.summary || fallback);
  }

  return truncatePreview(entry.summary || entry.kind);
}

/** Build a `BranchExplorer`-compatible tree without recursive traversal. */
export function buildConversationTree(record: Pick<ConversationRecord, 'entries'>): Array<PimoteTreeNode> {
  const roots: Array<PimoteTreeNode> = [];
  const nodeById = new Map<string, PimoteTreeNode>();

  for (const entry of record.entries) {
    const message = entry.kind === 'message' ? entry.message : undefined;
    const role = message?.role;
    const node: PimoteTreeNode = {
      id: entry.id,
      type: entry.kind,
      preview: previewForConversationEntry(entry),
      timestamp: entry.timestamp,
      children: [],
    };
    if (role !== undefined) {
      node.role = role;
    }
    if (message?.customType !== undefined) {
      node.customType = message.customType;
    }
    if (entry.kind === 'message' && message && (role === 'user' || role === 'assistant')) {
      node.conversationText = textFromMessageContent(message.content, '\n\n');
    }
    nodeById.set(entry.id, node);
  }

  for (const entry of record.entries) {
    const node = nodeById.get(entry.id);
    if (!node) {
      continue;
    }
    const parent = entry.parentId ? nodeById.get(entry.parentId) : undefined;
    if (parent && parent !== node) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  return roots;
}

/** Convert a legacy `ExternalConversationRecord` into a unified `ConversationRecord`. */
export function fromExternalConversationRecord(legacy: ExternalConversationRecord): ConversationRecord {
  const sessionId = 'session-1';
  const entries: Array<ConversationTreeEntry> = [];
  let parentId: string | null = null;

  for (let index = 0; index < legacy.messages.length; index += 1) {
    const message = legacy.messages[index];
    const entryId = message.entryId || `${sessionId}-entry-${index}`;
    const timestamp = typeof message.createdAtMs === 'number' && Number.isFinite(message.createdAtMs) ? new Date(message.createdAtMs).toISOString() : legacy.modified;
    const forkCursor = legacy.forkCursors?.[entryId];

    if (message.role === 'compactionSummary') {
      const entry: ConversationTreeEntry = {
        id: entryId,
        parentId,
        sessionId,
        timestamp,
        kind: message.harnessSwitch ? 'harness_switch' : 'compaction',
        summary: textFromMessageContent(message.content),
      };
      if (message.harnessSwitch) {
        entry.harnessSwitch = message.harnessSwitch;
      }
      if (forkCursor) {
        entry.forkCursor = forkCursor;
      }
      entries.push(entry);
    } else if (message.role === 'branchSummary') {
      const entry: ConversationTreeEntry = {
        id: entryId,
        parentId,
        sessionId,
        timestamp,
        kind: 'branch_summary',
        summary: textFromMessageContent(message.content),
      };
      if (forkCursor) {
        entry.forkCursor = forkCursor;
      }
      entries.push(entry);
    } else {
      const entry: ConversationTreeEntry = {
        id: entryId,
        parentId,
        sessionId,
        timestamp,
        kind: 'message',
        message: { ...message, entryId },
      };
      if (forkCursor) {
        entry.forkCursor = forkCursor;
      }
      entries.push(entry);
    }

    parentId = entryId;
  }

  const session: ConversationSessionBinding = {
    id: sessionId,
    harnessId: legacy.harnessId,
    harnessLabel: legacy.harnessLabel,
    backendRef: legacy.externalId,
    ...(legacy.pendingSeedContext && { pendingSeedContext: legacy.pendingSeedContext }),
    created: legacy.created,
  };
  if (parentId !== null) {
    session.tipEntryId = parentId;
  }

  const record: ConversationRecord = {
    version: 1,
    id: legacy.id,
    workspacePath: legacy.workspacePath,
    archived: legacy.archived,
    created: legacy.created,
    modified: legacy.modified,
    sessions: [session],
    entries,
    leafId: parentId,
    activeSessionId: sessionId,
    turnPending: legacy.turnPending,
  };
  if (legacy.name !== undefined) {
    record.name = legacy.name;
  }
  if (legacy.harnessTitle !== undefined) {
    record.harnessTitle = legacy.harnessTitle;
  }
  if (legacy.pendingSeedContext !== undefined) {
    record.pendingSeedContext = legacy.pendingSeedContext;
  }
  if (legacy.tokenUsage !== undefined) {
    record.tokenUsage = legacy.tokenUsage;
  }
  if (legacy.lifetimeCostUsd !== undefined) {
    record.lifetimeCostUsd = legacy.lifetimeCostUsd;
  }
  if (legacy.preferences !== undefined) {
    record.preferences = { ...legacy.preferences };
  }
  if (legacy.stagedContext !== undefined) {
    record.stagedContext = legacy.stagedContext.map((post) => ({ ...post }));
  }
  if (legacy.kickoff !== undefined) {
    record.kickoff = { ...legacy.kickoff };
  }

  return record;
}

export interface PromotePiSessionInput {
  id: string;
  workspacePath: string;
  name?: string;
  piSessionFile: string;
  entries: ReadonlyArray<SessionEntry>;
  leafId: string | null;
  archived?: boolean;
  created?: string;
  modified?: string;
}

/** Wrap an existing Pi session's entries into a `ConversationRecord` with 1:1 `backendEntryId` mapping. */
export function promotePiSession(input: PromotePiSessionInput): ConversationRecord {
  const sessionId = 'session-1';
  const now = new Date().toISOString();
  const created = input.created ?? input.entries[0]?.timestamp ?? now;
  const modified = input.modified ?? input.entries.at(-1)?.timestamp ?? created;

  const rawById = new Map<string, SessionEntry>();
  for (const entry of input.entries) {
    rawById.set(entry.id, entry);
  }

  // Track which raw entries produce ConversationTreeEntries.
  const keptRawIds = new Set<string>();
  const convertedById = new Map<string, Omit<ConversationTreeEntry, 'parentId'>>();
  let seenSystem = false;

  for (const entry of projectDirectedPosts(input.entries)) {
    if (entry.type === 'message') {
      if (entry.message.role === 'system' && !seenSystem) {
        seenSystem = true;
        continue;
      }
      const mapped: PimoteAgentMessage = { ...mapAgentMessage(entry.message), entryId: entry.id };
      if (entry.message.role === 'user' && entry.submission) {
        mapped.submissionId = entry.submission.id;
        mapped.username = entry.submission.username;
      }
      keptRawIds.add(entry.id);
      convertedById.set(entry.id, {
        id: entry.id,
        sessionId,
        timestamp: entry.timestamp,
        kind: 'message',
        message: mapped,
        backendEntryId: entry.id,
      });
    } else if (entry.type === 'custom_message') {
      const mapped = mapContextEntries([entry])[0];
      if (!mapped) {
        continue;
      }
      keptRawIds.add(entry.id);
      convertedById.set(entry.id, {
        id: entry.id,
        sessionId,
        timestamp: entry.timestamp,
        kind: 'message',
        message: mapped,
        backendEntryId: entry.id,
      });
    } else if (entry.type === 'compaction') {
      const harnessSwitch = extractHarnessSwitchDetails(entry.details);
      keptRawIds.add(entry.id);
      convertedById.set(entry.id, {
        id: entry.id,
        sessionId,
        timestamp: entry.timestamp,
        kind: harnessSwitch ? 'harness_switch' : 'compaction',
        summary: entry.summary,
        ...(harnessSwitch && { harnessSwitch }),
        backendEntryId: entry.id,
      });
    } else if (entry.type === 'branch_summary') {
      keptRawIds.add(entry.id);
      convertedById.set(entry.id, {
        id: entry.id,
        sessionId,
        timestamp: entry.timestamp,
        kind: 'branch_summary',
        summary: entry.summary,
        backendEntryId: entry.id,
      });
    }
  }

  // Resolve nearest kept ancestor for any raw entry ID so skipped metadata entries never break parentId links.
  const resolvedAncestorCache = new Map<string, string | null>();
  function nearestKeptId(rawId: string | null): string | null {
    if (!rawId) {
      return null;
    }
    const cached = resolvedAncestorCache.get(rawId);
    if (cached !== undefined) {
      return cached;
    }
    const chain: Array<string> = [];
    const visited = new Set<string>();
    let cursor: string | null = rawId;
    let found: string | null = null;

    while (cursor && !visited.has(cursor)) {
      const memo = resolvedAncestorCache.get(cursor);
      if (memo !== undefined) {
        found = memo;
        break;
      }
      if (keptRawIds.has(cursor)) {
        found = cursor;
        break;
      }
      visited.add(cursor);
      chain.push(cursor);
      cursor = rawById.get(cursor)?.parentId ?? null;
    }

    for (const id of chain) {
      resolvedAncestorCache.set(id, found);
    }
    if (found !== null) {
      resolvedAncestorCache.set(found, found);
    }
    return found;
  }

  const entries: Array<ConversationTreeEntry> = [];
  for (const rawEntry of input.entries) {
    const partial = convertedById.get(rawEntry.id);
    if (!partial) {
      continue;
    }
    entries.push({
      ...partial,
      parentId: nearestKeptId(rawEntry.parentId),
    });
  }

  const resolvedLeafId = nearestKeptId(input.leafId);

  // Extract latest thinking level along the active raw branch if present.
  let thinkingLevel: string | undefined;
  let branchCursor: string | null = input.leafId;
  const visitedBranch = new Set<string>();
  while (branchCursor && !visitedBranch.has(branchCursor)) {
    visitedBranch.add(branchCursor);
    const rawEntry = rawById.get(branchCursor);
    if (!rawEntry) {
      break;
    }
    if (!thinkingLevel && rawEntry.type === 'thinking_level_change') {
      thinkingLevel = rawEntry.thinkingLevel;
      break;
    }
    branchCursor = rawEntry.parentId;
  }

  const session: ConversationSessionBinding = {
    id: sessionId,
    harnessId: NATIVE_HARNESS_ID,
    harnessLabel: 'Pi',
    backendRef: input.piSessionFile,
    created,
  };
  if (resolvedLeafId !== null) {
    session.tipEntryId = resolvedLeafId;
  }
  if (thinkingLevel !== undefined) {
    session.thinkingLevel = thinkingLevel;
  }

  const record: ConversationRecord = {
    version: 1,
    id: input.id,
    workspacePath: input.workspacePath,
    archived: input.archived ?? false,
    created,
    modified,
    sessions: [session],
    entries,
    leafId: resolvedLeafId,
    activeSessionId: sessionId,
    turnPending: false,
  };
  if (input.name !== undefined) {
    record.name = input.name;
  }

  return record;
}
