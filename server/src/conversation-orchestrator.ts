import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import type { Api, Model } from '@earendil-works/pi-ai';
import { SessionManager as PiSessionManager } from '@earendil-works/pi-coding-agent';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { ExternalHarness } from '@pimote/sdk/pimote';
import { HARNESS_DEFAULT_MODEL_ID } from '../../shared/dist/index.js';
import type { GetTreeResponseData, HarnessSwitchDetails, PimoteAgentMessage, PimoteEvent, ConversationState, SwitchHarnessResponseData } from '../../shared/dist/index.js';
import type { HarnessModelCatalog } from './harness-model-catalog.js';
import type { PimoteConfig } from './config.js';
import { generateCompactionCheckpoint, generateHandoffBrief } from './conversation-distill.js';
import { buildConversationTree, fromExternalConversationRecord, getBranchEntries, getBranchMessages, promotePiSession } from './conversation-store.js';
import type { ConversationRecord, ConversationSessionBinding, ConversationStore, ConversationTreeEntry } from './conversation-store.js';
import type { ExternalConversationRecord } from './external-conversation-storage.js';
import type { ExternalConversations } from './external-conversations.js';
import { hasStagedWork } from './external-staged-context.js';
import { extractHarnessSwitchDetails, mapAgentMessage, mapContextEntries } from './message-mapper.js';
import { matchesSessionFile } from './session-file.js';
import { NATIVE_HARNESS_ID } from './conversation-features.js';
import type { ManagedSlot, PimoteConversationManager } from './conversation-manager.js';
import { dispatchPrompt } from './conversation-surface.js';
import type { ConversationRecords } from './conversation-records.js';
import { projectChatEntries, projectDirectedPosts } from './conversation-chat-posts.js';

export interface CreationTarget {
  harnessId: string;
  thinkingLevel?: string;
  provider?: string;
  modelId?: string;
}

export interface SwitchHarnessOptions {
  harnessId: string;
  modelId?: string;
  provider?: string;
  compactionPrompt?: string;
}

export interface HandoffOptions {
  prompt: string;
  harnessId?: string;
  modelId?: string;
  provider?: string;
  workspacePath?: string;
  fromEntryId?: string;
}

export interface NavigateTreeOptions {
  summarize?: boolean;
  customInstructions?: string;
  replaceInstructions?: boolean;
  label?: string;
}

export interface HarnessSwitchedEvent {
  conversationId: string;
  fromHarnessId: string;
  toHarnessId: string;
  workspacePath: string;
  compacted: boolean;
  summary?: string;
}

interface HandoffSource {
  messages: Array<PimoteAgentMessage>;
  workspacePath: string;
  harnessId: string;
  model?: { provider?: string; id?: string };
  piModel?: Model<Api>;
}

export interface ConversationOrchestratorOptions {
  conversationManager: Pick<
    PimoteConversationManager,
    'getConversation' | 'openConversation' | 'closeConversation' | 'withConversationOperation' | 'getModelRuntime' | 'applyConversationReset' | 'guestBusy'
  >;
  externalConversations?: ExternalConversations;
  conversationStore: ConversationStore;
  conversationRecords: Pick<ConversationRecords, 'resolveConversationPath'>;
  beginOpen?: (workspacePath: string) => (() => void) | undefined;
  getExternalHarnesses: () => ReadonlyArray<ExternalHarness>;
  getConfig: () => PimoteConfig;
  modelCatalog: HarnessModelCatalog;
  preparePiWorkspace?: (workspacePath: string) => Promise<void>;
  prepareExternalWorkspace?: (workspacePath: string) => Promise<void>;
  findPiConversationRecord?: (conversationId: string, workspacePath?: string) => Promise<{ workspacePath: string; sessionFilePath: string } | undefined>;
  onHarnessSwitched?: (event: HarnessSwitchedEvent) => Promise<void>;
  linkConversationForUser: (username: string, conversationId: string, workspacePath: string) => Promise<void>;
  broadcastConversationEvent?: (conversationId: string, event: PimoteEvent) => void;
}

function textFromMessage(message: PimoteAgentMessage): string {
  return message.content.flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n');
}

function hasLivePiSubagents(slot: ManagedSlot): boolean {
  const topology = slot.subagentHost?.snapshot();
  return Boolean(topology?.nodes.some((node) => node.state === 'running' || node.state === 'waiting'));
}

function assertPiSlotIdle(slot: ManagedSlot, action: string): void {
  if (
    slot.conversationSurface?.hasUncommittedChat ||
    slot.session.isStreaming ||
    slot.session.isCompacting ||
    slot.conversationState.treeNavigationInProgress ||
    slot.session.isBashRunning ||
    hasLivePiSubagents(slot)
  ) {
    throw new Error(`Wait for the conversation to become idle before ${action}.`);
  }
}

function mapPiModel(model: Model<Api> | undefined): ConversationState['model'] {
  if (!model) {
    return null;
  }
  return { provider: model.provider, id: model.id, name: model.name || model.id };
}

function mapPiEntriesToMessages(entries: ReadonlyArray<SessionEntry>): Array<PimoteAgentMessage> {
  return mapContextEntries(projectChatEntries(entries, entries));
}

function convertNewPiEntries(sessionId: string, rawEntries: ReadonlyArray<SessionEntry>, existingByBackendId: ReadonlyMap<string, string>, fallbackParentId: string | null) {
  const rawById = new Map<string, SessionEntry>();
  for (const entry of rawEntries) {
    rawById.set(entry.id, entry);
  }
  const entries = [...projectDirectedPosts(rawEntries)];

  const mappedIdByRawId = new Map<string, string>(existingByBackendId);
  const appended: Array<ConversationTreeEntry> = [];
  let seenSystem = false;
  let lastId = fallbackParentId;

  const resolveParent = (rawParentId: string | null): string | null => {
    let cursor = rawParentId;
    const visited = new Set<string>();
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const mapped = mappedIdByRawId.get(cursor);
      if (mapped) {
        return mapped;
      }
      cursor = rawById.get(cursor)?.parentId ?? null;
    }
    return lastId;
  };

  let startIndex = 0;
  if (existingByBackendId.size > 0) {
    const firstExistingIndex = entries.findIndex((entry) => existingByBackendId.has(entry.id));
    if (firstExistingIndex > 0) {
      startIndex = firstExistingIndex;
      for (let i = 0; i < startIndex; i += 1) {
        const skipped = entries[i];
        if (skipped.type === 'message' && skipped.message.role === 'system') {
          seenSystem = true;
          break;
        }
      }
    }
  }

  for (let index = startIndex; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.type === 'message' && entry.message.role === 'system' && !seenSystem) {
      seenSystem = true;
      continue;
    }
    if (existingByBackendId.has(entry.id)) {
      lastId = existingByBackendId.get(entry.id) ?? lastId;
      continue;
    }

    const parentId = resolveParent(entry.parentId);
    if (entry.type === 'message') {
      const mapped: PimoteAgentMessage = { ...mapAgentMessage(entry.message), entryId: entry.id };
      if (entry.message.role === 'user' && entry.submission) {
        mapped.submissionId = entry.submission.id;
        mapped.username = entry.submission.username;
      }
      const treeEntry: ConversationTreeEntry = {
        id: entry.id,
        parentId,
        sessionId,
        timestamp: entry.timestamp,
        kind: 'message',
        message: mapped,
        backendEntryId: entry.id,
      };
      appended.push(treeEntry);
      mappedIdByRawId.set(entry.id, treeEntry.id);
      lastId = treeEntry.id;
    } else if (entry.type === 'custom_message') {
      const mapped = mapContextEntries([entry])[0];
      if (!mapped) {
        continue;
      }
      const treeEntry: ConversationTreeEntry = {
        id: entry.id,
        parentId,
        sessionId,
        timestamp: entry.timestamp,
        kind: 'message',
        message: mapped,
        backendEntryId: entry.id,
      };
      appended.push(treeEntry);
      mappedIdByRawId.set(entry.id, treeEntry.id);
      lastId = treeEntry.id;
    } else if (entry.type === 'compaction') {
      const harnessSwitch = extractHarnessSwitchDetails(entry.details);
      const treeEntry: ConversationTreeEntry = {
        id: entry.id,
        parentId,
        sessionId,
        timestamp: entry.timestamp,
        kind: harnessSwitch ? 'harness_switch' : 'compaction',
        summary: entry.summary,
        ...(harnessSwitch && { harnessSwitch }),
        backendEntryId: entry.id,
      };
      appended.push(treeEntry);
      mappedIdByRawId.set(entry.id, treeEntry.id);
      lastId = treeEntry.id;
    } else if (entry.type === 'branch_summary') {
      const treeEntry: ConversationTreeEntry = {
        id: entry.id,
        parentId,
        sessionId,
        timestamp: entry.timestamp,
        kind: 'branch_summary',
        summary: entry.summary,
        backendEntryId: entry.id,
      };
      appended.push(treeEntry);
      mappedIdByRawId.set(entry.id, treeEntry.id);
      lastId = treeEntry.id;
    }
  }

  return { appended, leafId: lastId };
}

function buildExternalEntry(
  message: PimoteAgentMessage,
  entryId: string,
  parentId: string | null,
  sessionId: string,
  fallbackTimestamp: string,
  forkCursor?: string,
): ConversationTreeEntry {
  const timestamp = typeof message.createdAtMs === 'number' && Number.isFinite(message.createdAtMs) ? new Date(message.createdAtMs).toISOString() : fallbackTimestamp;
  if (message.role === 'compactionSummary') {
    return {
      id: entryId,
      parentId,
      sessionId,
      timestamp,
      kind: message.harnessSwitch ? 'harness_switch' : 'compaction',
      summary: textFromMessage(message),
      ...(message.harnessSwitch && { harnessSwitch: message.harnessSwitch }),
      ...(forkCursor && { forkCursor }),
    };
  }
  if (message.role === 'branchSummary') {
    return {
      id: entryId,
      parentId,
      sessionId,
      timestamp,
      kind: 'branch_summary',
      summary: textFromMessage(message),
      ...(forkCursor && { forkCursor }),
    };
  }
  return {
    id: entryId,
    parentId,
    sessionId,
    timestamp,
    kind: 'message',
    message: { ...message, entryId },
    ...(forkCursor && { forkCursor }),
  };
}

export class ConversationOrchestrator {
  private readonly transitions = new Set<string>();
  private readonly admissions = new Map<string, number>();

  // Do not queue a browser prompt across a switch: it was addressed to a particular harness.
  async admitPrompt<T>(conversationId: string, send: () => Promise<T>): Promise<T> {
    if (this.transitions.has(conversationId)) {
      throw new Error('Wait for the conversation to finish switching before sending.');
    }
    this.admissions.set(conversationId, (this.admissions.get(conversationId) ?? 0) + 1);
    try {
      return await send();
    } finally {
      const count = (this.admissions.get(conversationId) ?? 1) - 1;
      if (count) {
        this.admissions.set(conversationId, count);
      } else {
        this.admissions.delete(conversationId);
      }
    }
  }

  async withTransition<T>(conversationId: string, operation: () => Promise<T>): Promise<T> {
    if (this.transitions.has(conversationId) || this.admissions.has(conversationId) || this.options.conversationManager.guestBusy?.(conversationId)) {
      throw new Error('Wait for the conversation to become idle before switching.');
    }
    this.transitions.add(conversationId);
    try {
      return await this.options.conversationManager.withConversationOperation(conversationId, operation);
    } finally {
      this.transitions.delete(conversationId);
    }
  }

  async deleteHistory(conversationId: string, workspacePath: string, deleteActive: () => Promise<boolean>, clearMetadata: (file: string) => Promise<void>): Promise<boolean> {
    const record = await this.options.conversationStore.read(conversationId);
    if (!record) {
      return deleteActive();
    }
    if (record.workspacePath !== workspacePath) {
      return false;
    }
    this.syncActiveSessionIntoRecord(record);
    const active = record.sessions.find((binding) => binding.id === record.activeSessionId);
    if (!active) {
      throw new Error('Missing active session binding');
    }
    const external = this.options.externalConversations;
    if (active.harnessId !== NATIVE_HARNESS_ID) {
      if (!external?.has(conversationId)) {
        return false;
      }
      if (!this.options.getExternalHarnesses().some((harness) => harness.id === active.harnessId && typeof harness.deleteConversation === 'function')) {
        throw new Error('External conversation history cannot be deleted from Pimote');
      }
    }
    for (const { harnessId, backendRef } of record.sessions) {
      if (!backendRef || (harnessId === active.harnessId && backendRef === active.backendRef)) {
        continue;
      }
      if (harnessId === NATIVE_HARNESS_ID) {
        if (existsSync(backendRef)) {
          if (!(await matchesSessionFile(backendRef, conversationId, workspacePath))) {
            throw new Error('The saved Pi session changed before deletion.');
          }
          await unlink(backendRef);
        }
        await clearMetadata(backendRef);
      } else {
        await external?.deleteBackend(harnessId, workspacePath, backendRef);
      }
    }
    if (!(await deleteActive())) {
      return false;
    }
    await this.options.conversationStore.remove(conversationId);
    return true;
  }

  constructor(private readonly options: ConversationOrchestratorOptions) {}

  initialize(): Promise<void> {
    return this.options.conversationStore.initialize();
  }

  hasTreeSync(conversationId: string): boolean {
    return this.options.conversationStore.has(conversationId);
  }

  async hasTree(conversationId: string): Promise<boolean> {
    return this.hasTreeSync(conversationId) || this.options.conversationStore.exists(conversationId);
  }

  private resolveHarnessLabel(harnessId: string): string {
    if (harnessId === NATIVE_HARNESS_ID) {
      return 'Pi';
    }
    const harness = this.options.getExternalHarnesses().find((candidate) => candidate.id === harnessId);
    if (!harness) {
      throw new Error(`External harness not available: ${harnessId}`);
    }
    return harness.label;
  }

  private isHarnessRegistered(harnessId: string): boolean {
    return harnessId === NATIVE_HARNESS_ID || this.options.getExternalHarnesses().some((candidate) => candidate.id === harnessId);
  }

  nativeCreationTarget(): CreationTarget {
    return (
      this.options.modelCatalog?.defaultModel(this.options.getExternalHarnesses(), this.options.getConfig().defaultModel, NATIVE_HARNESS_ID) ?? { harnessId: NATIVE_HARNESS_ID }
    );
  }

  resolveDefaultCreationTarget(requested: Partial<CreationTarget> = {}): CreationTarget {
    const configured = this.options.getConfig().defaultModel;
    if (requested.modelId) {
      const harnessId = requested.harnessId ?? configured?.harnessId ?? NATIVE_HARNESS_ID;
      this.resolveHarnessLabel(harnessId);
      if (configured?.harnessId !== harnessId || configured.modelId !== requested.modelId || (requested.provider && requested.provider !== configured.provider)) {
        return { harnessId, provider: requested.provider, modelId: requested.modelId };
      }
    }
    return this.options.modelCatalog.defaultModel(this.options.getExternalHarnesses(), configured);
  }

  private emitCompactionStart(conversationId: string): void {
    this.options.broadcastConversationEvent?.(conversationId, {
      type: 'auto_compaction_start',
      conversationId,
      reason: 'manual',
      cursor: Date.now(),
      timestamp: new Date().toISOString(),
    });
  }

  private emitCompactionEnd(conversationId: string, errorMessage?: string): void {
    const event: Extract<PimoteEvent, { type: 'auto_compaction_end' }> = {
      type: 'auto_compaction_end',
      conversationId,
      result: errorMessage ? null : {},
      aborted: Boolean(errorMessage),
      willRetry: false,
      cursor: Date.now(),
      timestamp: new Date().toISOString(),
    };
    if (errorMessage) {
      event.errorMessage = errorMessage;
    }
    this.options.broadcastConversationEvent?.(conversationId, event);
  }

  private syncActiveSessionIntoRecord(record: ConversationRecord): boolean {
    let activeBinding = record.sessions.find((session) => session.id === record.activeSessionId);
    if (!activeBinding) {
      return false;
    }

    let changed = false;
    const now = new Date().toISOString();

    if (activeBinding.harnessId === NATIVE_HARNESS_ID) {
      const piSlot = this.options.conversationManager.getConversation(record.id);
      let branchEntries: ReadonlyArray<SessionEntry> | undefined;
      if (piSlot) {
        branchEntries = piSlot.session.sessionManager.getBranch();
        if (piSlot.session.sessionFile) {
          activeBinding.backendRef = piSlot.session.sessionFile;
        }
        if (piSlot.session.sessionName !== undefined) {
          record.name = piSlot.session.sessionName;
        }
      } else if (activeBinding.backendRef && existsSync(activeBinding.backendRef)) {
        try {
          branchEntries = PiSessionManager.open(activeBinding.backendRef).getBranch();
        } catch {
          branchEntries = undefined;
        }
      }
      if (!branchEntries) {
        return false;
      }

      const existingByBackendId = new Map<string, string>();
      for (const entry of record.entries) {
        if (entry.sessionId === activeBinding.id && entry.backendEntryId) {
          existingByBackendId.set(entry.backendEntryId, entry.id);
        }
      }
      const { appended, leafId } = convertNewPiEntries(activeBinding.id, branchEntries, existingByBackendId, record.leafId);
      if (appended.length > 0) {
        record.entries.push(...appended);
        record.leafId = leafId;
        activeBinding.tipEntryId = leafId ?? activeBinding.tipEntryId;
        record.modified = now;
        changed = true;
      }
      return changed;
    }

    const externalRecord = this.options.externalConversations?.getRecord(record.id);
    if (!externalRecord || externalRecord.harnessId !== activeBinding.harnessId) {
      return false;
    }
    if (externalRecord.name !== undefined) {
      record.name = externalRecord.name;
    }
    if (externalRecord.harnessTitle !== undefined) {
      record.harnessTitle = externalRecord.harnessTitle;
    }

    const existingIds = new Set(record.entries.map((entry) => entry.id));
    // Fallback compaction replaces the linear backend, not the history preceding the checkpoint.
    const replacement =
      activeBinding.backendRef === externalRecord.externalId
        ? undefined
        : [...externalRecord.messages].reverse().find((message) => message.entryId && !existingIds.has(message.entryId) && message.harnessSwitch?.freshSessionOnly);
    let parentId = record.leafId;
    for (let index = 0; index < externalRecord.messages.length; index += 1) {
      const message = externalRecord.messages[index];
      const entryId = message.entryId || `${activeBinding.id}-entry-${index}`;
      const forkCursor = externalRecord.forkCursors?.[entryId];
      if (existingIds.has(entryId)) {
        if (forkCursor) {
          const existing = record.entries.find((candidate) => candidate.id === entryId);
          if (existing && existing.forkCursor !== forkCursor) {
            existing.forkCursor = forkCursor;
            changed = true;
          }
        }
        continue;
      }
      if (message === replacement) {
        activeBinding = {
          harnessId: externalRecord.harnessId,
          harnessLabel: externalRecord.harnessLabel,
          model: activeBinding.model,
          id: `session-${record.sessions.length + 1}`,
          created: externalRecord.modified,
          backendRef: externalRecord.externalId,
        };
        record.sessions.push(activeBinding);
        record.activeSessionId = activeBinding.id;
      }
      const entry = buildExternalEntry(message, entryId, parentId, activeBinding.id, externalRecord.modified || now, forkCursor);
      record.entries.push(entry);
      existingIds.add(entryId);
      parentId = entryId;
      record.leafId = entryId;
      activeBinding.tipEntryId = entryId;
      record.modified = now;
      changed = true;
    }

    if (activeBinding.pendingSeedContext !== externalRecord.pendingSeedContext) {
      activeBinding.pendingSeedContext = externalRecord.pendingSeedContext;
      changed = true;
    }
    return changed;
  }

  private async ensureConversationRecord(
    conversationId: string,
    context: {
      currentHarnessId: string;
      workspacePath: string;
      name?: string;
      piSlot?: ManagedSlot;
      piSessionFile?: string;
      externalRecord?: ExternalConversationRecord;
    },
  ): Promise<ConversationRecord> {
    const existing = await this.options.conversationStore.read(conversationId);
    if (existing) {
      this.syncActiveSessionIntoRecord(existing);
      if (context.name !== undefined) {
        existing.name = context.name;
      }
      return existing;
    }

    if (context.currentHarnessId === NATIVE_HARNESS_ID) {
      const piManager = context.piSlot?.session.sessionManager ?? (context.piSessionFile ? PiSessionManager.open(context.piSessionFile) : undefined);
      const entries = piManager?.getEntries() ?? [];
      const leafId = piManager?.getLeafId() ?? null;
      const piSessionFile = context.piSlot?.session.sessionFile ?? context.piSessionFile ?? '';
      return promotePiSession({
        id: conversationId,
        workspacePath: context.workspacePath,
        name: context.name,
        piSessionFile,
        entries,
        leafId,
      });
    }

    if (context.externalRecord) {
      return fromExternalConversationRecord(context.externalRecord);
    }

    throw new Error(`Conversation not found: ${conversationId}`);
  }

  async switchHarness(conversationId: string, options: SwitchHarnessOptions): Promise<SwitchHarnessResponseData> {
    const targetHarnessId = options.harnessId;
    const targetHarnessLabel = this.resolveHarnessLabel(targetHarnessId);
    if (options.modelId === HARNESS_DEFAULT_MODEL_ID && this.options.getExternalHarnesses().some((harness) => harness.id === targetHarnessId && harness.supportsDefaultModel)) {
      options = { ...options, modelId: undefined };
    }

    return this.withTransition(conversationId, async () => {
      const externalConversations = this.options.externalConversations;
      const livePiSlot = this.options.conversationManager.getConversation(conversationId);
      const liveExternalSlot = externalConversations?.getLive(conversationId);
      const savedExternalRecord = externalConversations?.getRecord(conversationId);
      const storedConversation = await this.options.conversationStore.read(conversationId);

      let currentHarnessId: string;
      let currentHarnessLabel: string;
      let workspacePath: string;
      let name: string | undefined;
      let piSessionFile: string | undefined;
      let messages: Array<PimoteAgentMessage>;
      let currentPiModel: Model<Api> | undefined;

      if (savedExternalRecord || liveExternalSlot) {
        if (savedExternalRecord?.archived) {
          throw new Error('conversation_archived');
        }
        if (liveExternalSlot?.isBusy || hasStagedWork(savedExternalRecord)) {
          throw new Error('Wait for the conversation to become idle before switching harnesses.');
        }
        const record = savedExternalRecord;
        currentHarnessId = liveExternalSlot?.harnessId ?? record?.harnessId ?? '';
        currentHarnessLabel = liveExternalSlot?.harnessLabel ?? record?.harnessLabel ?? currentHarnessId;
        workspacePath = liveExternalSlot?.workspacePath ?? record?.workspacePath ?? '';
        name = record?.name ?? record?.harnessTitle;
        messages = [...(liveExternalSlot ? liveExternalSlot.messages() : (record?.messages ?? []))];
      } else if (livePiSlot) {
        assertPiSlotIdle(livePiSlot, 'switching harnesses');
        currentHarnessId = NATIVE_HARNESS_ID;
        currentHarnessLabel = 'Pi';
        workspacePath = livePiSlot.workspacePath;
        name = livePiSlot.session.sessionName;
        piSessionFile = livePiSlot.session.sessionFile;
        messages = mapPiEntriesToMessages(livePiSlot.session.sessionManager.getBranch());
        currentPiModel = livePiSlot.session.model;
      } else {
        const piLocation = await this.options.findPiConversationRecord?.(conversationId);
        if (piLocation) {
          currentHarnessId = NATIVE_HARNESS_ID;
          currentHarnessLabel = 'Pi';
          workspacePath = piLocation.workspacePath;
          piSessionFile = piLocation.sessionFilePath;
          const reopened = PiSessionManager.open(piLocation.sessionFilePath);
          name = reopened.getSessionName();
          messages = mapPiEntriesToMessages(reopened.getBranch());
        } else if (storedConversation) {
          const activeBinding = storedConversation.sessions.find((s) => s.id === storedConversation.activeSessionId);
          currentHarnessId = activeBinding?.harnessId ?? NATIVE_HARNESS_ID;
          currentHarnessLabel = activeBinding?.harnessLabel ?? 'Pi';
          workspacePath = storedConversation.workspacePath;
          name = storedConversation.name ?? storedConversation.harnessTitle;
          messages = getBranchMessages(storedConversation);
        } else {
          throw new Error(`Conversation not found: ${conversationId}`);
        }
      }

      // Same-harness fast path: switch model in place without compaction.
      if (targetHarnessId === currentHarnessId) {
        if (targetHarnessId === NATIVE_HARNESS_ID) {
          let slot = livePiSlot;
          if (!slot) {
            await this.options.preparePiWorkspace?.(workspacePath);
            await this.options.conversationManager.openConversation(workspacePath, piSessionFile, piSessionFile ? undefined : conversationId);
            slot = this.options.conversationManager.getConversation(conversationId);
          }
          if (slot && options.modelId) {
            const available = await this.options.conversationManager.getModelRuntime().getAvailable();
            const matched = available.find((candidate) => candidate.id === options.modelId && (!options.provider || candidate.provider === options.provider));
            if (!matched) {
              throw new Error(`Model not found: ${options.modelId}`);
            }
            await slot.session.setModel(matched);
            slot.conversationSurface?.refreshSettings();
          }
          return {
            conversationId,
            harnessId: NATIVE_HARNESS_ID,
            harnessLabel: 'Pi',
            model: mapPiModel(slot?.session.model),
          };
        }

        if (!externalConversations) {
          throw new Error('External harnesses are not available.');
        }
        const slot = liveExternalSlot ?? (await externalConversations.reopen(conversationId));
        const model = options.modelId ? await slot.selectModel(slot.harnessLabel, options.modelId) : slot.sync().state.model;
        return {
          conversationId,
          harnessId: currentHarnessId,
          harnessLabel: currentHarnessLabel,
          model,
        };
      }

      // Empty draft fast path: recreate under the same conversationId with no compaction.
      if (messages.length === 0) {
        const resultModel = await this.switchEmptyDraft({
          conversationId,
          workspacePath,
          fromHarnessId: currentHarnessId,
          toHarnessId: targetHarnessId,
          provider: options.provider,
          modelId: options.modelId,
          name,
        });
        await this.options.onHarnessSwitched?.({
          conversationId,
          fromHarnessId: currentHarnessId,
          toHarnessId: targetHarnessId,
          workspacePath,
          compacted: false,
        });
        return {
          conversationId,
          harnessId: targetHarnessId,
          harnessLabel: targetHarnessLabel,
          model: resultModel,
        };
      }

      // Non-empty conversation: distill checkpoint, persist ConversationRecord, switch runtime, resync observers.
      this.emitCompactionStart(conversationId);
      try {
        const { summary } = await generateCompactionCheckpoint({
          messages,
          modelRuntime: this.options.conversationManager.getModelRuntime(),
          model: currentPiModel,
          recapModel: this.options.getConfig().recapModel,
          customPrompt: options.compactionPrompt,
        });

        const record = await this.ensureConversationRecord(conversationId, {
          currentHarnessId,
          workspacePath,
          name,
          piSlot: livePiSlot,
          piSessionFile,
          externalRecord: savedExternalRecord,
        });

        const now = new Date().toISOString();
        const nextSessionNumber = record.sessions.length + 1;
        const nextSessionBindingId = `session-${nextSessionNumber}`;

        let resolvedModel: ConversationState['model'] = null;
        let newBackendRef = '';
        let switchEntryId: string = randomUUID();
        let switchBackendEntryId: string | undefined;

        const harnessSwitch: HarnessSwitchDetails = {
          fromHarnessId: currentHarnessId,
          toHarnessId: targetHarnessId,
          toHarnessLabel: targetHarnessLabel,
        };

        const commitSwitch = async () => {
          const newBinding: ConversationSessionBinding = {
            id: nextSessionBindingId,
            harnessId: targetHarnessId,
            harnessLabel: targetHarnessLabel,
            backendRef: newBackendRef,
            ...(targetHarnessId !== NATIVE_HARNESS_ID && { pendingSeedContext: summary }),
            ...(resolvedModel && { model: resolvedModel }),
            created: now,
            tipEntryId: switchEntryId,
          };
          const switchEntry: ConversationTreeEntry = {
            id: switchEntryId,
            parentId: record.leafId,
            sessionId: nextSessionBindingId,
            timestamp: now,
            kind: 'harness_switch',
            summary,
            harnessSwitch,
            ...(switchBackendEntryId && { backendEntryId: switchBackendEntryId }),
            ...(options.compactionPrompt && { customPrompt: options.compactionPrompt }),
          };

          record.sessions.push(newBinding);
          record.entries.push(switchEntry);
          record.leafId = switchEntryId;
          record.activeSessionId = nextSessionBindingId;
          record.modified = now;
          await this.options.conversationStore.write(record);
        };

        if (targetHarnessId === NATIVE_HARNESS_ID) {
          const snapshotModels = this.options.conversationManager.getModelRuntime().getAvailableSnapshot();
          const preResolvedPiModel = options.modelId
            ? snapshotModels.find((candidate) => candidate.id === options.modelId && (!options.provider || candidate.provider === options.provider))
            : undefined;
          if (preResolvedPiModel) {
            harnessSwitch.toModel = preResolvedPiModel.name || preResolvedPiModel.id;
          } else if (options.modelId) {
            harnessSwitch.toModel = options.modelId;
          }

          await this.options.preparePiWorkspace?.(workspacePath);
          await this.options.conversationManager.openConversation(workspacePath, undefined, {
            draftId: conversationId,
            provider: options.provider,
            modelId: options.modelId,
            conversationName: name,
            seedCompactionSummary: summary,
            seedCompactionHarnessSwitch: harnessSwitch,
            priorDisplayMessages: messages,
          });
          const nextPiSlot = this.options.conversationManager.getConversation(conversationId);
          if (!nextPiSlot) {
            throw new Error(`Conversation slot disappeared after switching ${conversationId} to Pi.`);
          }
          resolvedModel = mapPiModel(nextPiSlot.session.model);
          if (resolvedModel && !harnessSwitch.toModel) {
            harnessSwitch.toModel = resolvedModel.name || resolvedModel.id;
          }
          newBackendRef = nextPiSlot.session.sessionFile ?? '';
          const compactionEntry = [...nextPiSlot.session.sessionManager.getEntries()].reverse().find((entry) => entry.type === 'compaction');
          if (compactionEntry) {
            switchEntryId = compactionEntry.id;
            switchBackendEntryId = compactionEntry.id;
          }
          try {
            if (!externalConversations) {
              throw new Error('External harnesses are not available.');
            }
            if (options.modelId && (resolvedModel?.id !== options.modelId || (options.provider && options.provider !== resolvedModel.provider))) {
              throw new Error(`Could not select Pi model: ${options.modelId}`);
            }
            await externalConversations.removeLocalRecord(conversationId, commitSwitch);
          } catch (error) {
            await this.options.conversationManager.closeConversation(conversationId);
            if (newBackendRef && (await matchesSessionFile(newBackendRef, conversationId, workspacePath))) {
              await unlink(newBackendRef);
            }
            throw error;
          }
        } else {
          if (!externalConversations) {
            throw new Error('External harnesses are not available.');
          }
          if (options.modelId) {
            harnessSwitch.toModel = options.modelId;
          }
          const compactionMessage: PimoteAgentMessage = {
            role: 'compactionSummary',
            entryId: switchEntryId,
            content: [{ type: 'text', text: summary }],
            harnessSwitch,
          };
          const nextExternalRecord: ExternalConversationRecord = {
            version: 1,
            id: conversationId,
            workspacePath,
            harnessId: targetHarnessId,
            harnessLabel: targetHarnessLabel,
            externalId: 'pending',
            ...(name !== undefined && { name }),
            ...(options.modelId && { preferences: { modelId: options.modelId } }),
            archived: false,
            created: record.created,
            modified: now,
            messages: [...messages, compactionMessage],
            turnPending: false,
          };
          await this.options.prepareExternalWorkspace?.(workspacePath);
          await externalConversations.adoptSwitchedConversation(nextExternalRecord, {
            modelId: options.modelId,
            seedContext: summary,
            reuseExternalId: false,
            beforeCommit: async (updated, slot) => {
              resolvedModel = slot.sync().state.model;
              if (resolvedModel && !harnessSwitch.toModel) {
                harnessSwitch.toModel = resolvedModel.name || resolvedModel.id;
              }
              newBackendRef = updated.externalId;
              await commitSwitch();
            },
          });
          if (currentHarnessId === NATIVE_HARNESS_ID && livePiSlot) {
            await this.options.conversationManager.closeConversation(conversationId);
          }
        }

        await this.options.onHarnessSwitched?.({
          conversationId,
          fromHarnessId: currentHarnessId,
          toHarnessId: targetHarnessId,
          workspacePath,
          compacted: true,
          summary,
        });

        return {
          conversationId,
          harnessId: targetHarnessId,
          harnessLabel: targetHarnessLabel,
          model: resolvedModel,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.emitCompactionEnd(conversationId, message);
        throw error;
      }
    });
  }

  private async switchEmptyDraft(params: {
    conversationId: string;
    workspacePath: string;
    fromHarnessId: string;
    toHarnessId: string;
    provider?: string;
    modelId?: string;
    name?: string;
  }): Promise<ConversationState['model']> {
    const { conversationId, workspacePath, fromHarnessId, toHarnessId, provider, modelId, name } = params;
    const externalConversations = this.options.externalConversations;

    if (toHarnessId === NATIVE_HARNESS_ID) {
      await this.options.preparePiWorkspace?.(workspacePath);
      await this.options.conversationManager.openConversation(workspacePath, undefined, {
        draftId: conversationId,
        provider,
        modelId,
        conversationName: name,
      });
      try {
        await externalConversations?.removeLocalRecord(conversationId);
      } catch (error) {
        await this.options.conversationManager.closeConversation(conversationId);
        throw error;
      }
      const slot = this.options.conversationManager.getConversation(conversationId);
      return mapPiModel(slot?.session.model);
    }

    if (!externalConversations) {
      throw new Error('External harnesses are not available.');
    }
    await this.options.prepareExternalWorkspace?.(workspacePath);
    const now = new Date().toISOString();
    const slot = await externalConversations.adoptSwitchedConversation(
      {
        version: 1,
        id: conversationId,
        workspacePath,
        harnessId: toHarnessId,
        harnessLabel: this.resolveHarnessLabel(toHarnessId),
        externalId: 'pending',
        created: now,
        modified: now,
        name,
        messages: [],
        archived: false,
        turnPending: false,
      },
      { modelId },
    );
    if (fromHarnessId === NATIVE_HARNESS_ID) {
      await this.options.conversationManager.closeConversation(conversationId);
    }
    return slot.sync().state.model;
  }

  async sendHandoff(sourceConversationId: string, options: HandoffOptions, username: string, checkSource: () => void): Promise<void> {
    const prompt = options.prompt.trim();
    if (!prompt) {
      throw new Error('Handoff prompt must not be empty.');
    }

    const source = await this.readSourceForHandoff(sourceConversationId, options.fromEntryId);
    // Resolve target harness + model: explicit > source > config.defaultModel > pi.
    let target: CreationTarget;
    if (options.harnessId) {
      this.resolveHarnessLabel(options.harnessId);
      target = { harnessId: options.harnessId, provider: options.provider, modelId: options.modelId };
    } else if (this.isHarnessRegistered(source.harnessId)) {
      target = { harnessId: source.harnessId };
      const provider = options.provider ?? source.model?.provider;
      const modelId = options.modelId ?? source.model?.id;
      if (provider) {
        target.provider = provider;
      }
      if (modelId) {
        target.modelId = modelId;
      }
    } else {
      target = this.resolveDefaultCreationTarget({
        provider: options.provider,
        modelId: options.modelId,
      });
    }

    let targetWorkspace = source.workspacePath;
    if (options.workspacePath !== undefined) {
      if (typeof options.workspacePath !== 'string' || !isAbsolute(options.workspacePath) || options.workspacePath.includes('\0')) {
        throw new Error('Enter an absolute working directory path.');
      }
      targetWorkspace = resolve(options.workspacePath);
    }

    const { text: brief } = await generateHandoffBrief({
      messages: source.messages,
      prompt,
      modelRuntime: this.options.conversationManager.getModelRuntime(),
      model: source.piModel,
      recapModel: this.options.getConfig().recapModel,
    });

    checkSource();
    const release = this.options.beginOpen?.(targetWorkspace);
    try {
      const conversationId = await this.startHandoffTarget(targetWorkspace, target, brief, username);
      await this.options.linkConversationForUser(username, conversationId, targetWorkspace);
    } finally {
      release?.();
    }
  }

  private async startHandoffTarget(workspace: string, target: CreationTarget, brief: string, username: string): Promise<string> {
    if (target.harnessId === NATIVE_HARNESS_ID) {
      await this.options.preparePiWorkspace?.(workspace);
      const manager = this.options.conversationManager;
      const id = await manager.openConversation(workspace, undefined, {
        provider: target.provider,
        modelId: target.modelId,
        thinkingLevel: target.thinkingLevel,
      });
      const slot = manager.getConversation(id);
      if (!slot) {
        throw new Error('The new conversation closed before receiving the handoff.');
      }
      try {
        const outcome = await dispatchPrompt(slot.session, brief, { expandPromptTemplates: false, submission: { id: randomUUID(), username } });
        if (outcome !== 'started') {
          throw new Error('The new conversation did not start the handoff.');
        }
      } catch (error) {
        await manager.closeConversation(id);
        throw error;
      }
      return id;
    }

    const externalConversations = this.options.externalConversations;
    if (!externalConversations) {
      throw new Error('External harnesses are not available.');
    }
    await this.options.prepareExternalWorkspace?.(workspace);
    const slot = await externalConversations.create(workspace, target.harnessId, {
      modelId: target.modelId,
      thinkingLevel: target.thinkingLevel,
    });
    try {
      await slot.prompt({ text: brief, username });
    } catch (error) {
      await externalConversations.removeLocalRecord(slot.id);
      throw error;
    }
    return slot.id;
  }

  private async readSourceForHandoff(sourceConversationId: string, fromEntryId?: string): Promise<HandoffSource> {
    const externalConversations = this.options.externalConversations;
    const livePiSlot = this.options.conversationManager.getConversation(sourceConversationId);
    const liveExternalSlot = externalConversations?.getLive(sourceConversationId);
    const savedExternalRecord = externalConversations?.getRecord(sourceConversationId);
    const storedConversation = await this.options.conversationStore.read(sourceConversationId);

    if (storedConversation) {
      this.syncActiveSessionIntoRecord(storedConversation);
      const activeBinding = storedConversation.sessions.find((session) => session.id === storedConversation.activeSessionId);
      if (fromEntryId && !storedConversation.entries.some((entry) => entry.id === fromEntryId)) {
        throw new Error('The selected handoff message was not found.');
      }
      const messages = getBranchMessages(storedConversation, fromEntryId);
      const piModel = livePiSlot?.session.model;
      const model = piModel
        ? { provider: piModel.provider, id: piModel.id }
        : liveExternalSlot?.sync().state.model
          ? { provider: liveExternalSlot.sync().state.model?.provider, id: liveExternalSlot.sync().state.model?.id }
          : activeBinding?.model
            ? { provider: activeBinding.model.provider, id: activeBinding.model.id }
            : undefined;
      return {
        messages,
        workspacePath: storedConversation.workspacePath,
        harnessId: activeBinding?.harnessId ?? NATIVE_HARNESS_ID,
        model,
        piModel,
      };
    }

    if (liveExternalSlot || savedExternalRecord) {
      const allMessages = [...(liveExternalSlot ? liveExternalSlot.messages() : (savedExternalRecord?.messages ?? []))];
      const messages = sliceMessagesToEntryId(allMessages, fromEntryId);
      const currentModel = liveExternalSlot?.sync().state.model;
      const modelId = currentModel?.id ?? savedExternalRecord?.preferences?.modelId;
      const result: HandoffSource = {
        messages,
        workspacePath: liveExternalSlot?.workspacePath ?? savedExternalRecord?.workspacePath ?? '',
        harnessId: liveExternalSlot?.harnessId ?? savedExternalRecord?.harnessId ?? NATIVE_HARNESS_ID,
      };
      if (modelId) {
        result.model = { id: modelId };
      }
      return result;
    }

    if (livePiSlot) {
      const piManager = livePiSlot.session.sessionManager;
      if (fromEntryId && !piManager.getEntry(fromEntryId)) {
        throw new Error('The selected handoff message was not found.');
      }
      const branch = fromEntryId ? piManager.getBranch(fromEntryId) : piManager.getBranch();
      const piModel = livePiSlot.session.model;
      const result: HandoffSource = {
        messages: mapPiEntriesToMessages(branch),
        workspacePath: livePiSlot.workspacePath,
        harnessId: NATIVE_HARNESS_ID,
        piModel,
      };
      if (piModel) {
        result.model = { provider: piModel.provider, id: piModel.id };
      }
      return result;
    }

    const piLocation = await this.options.findPiConversationRecord?.(sourceConversationId);
    if (piLocation) {
      const piManager = PiSessionManager.open(piLocation.sessionFilePath);
      if (fromEntryId && !piManager.getEntry(fromEntryId)) {
        throw new Error('The selected handoff message was not found.');
      }
      const branch = fromEntryId ? piManager.getBranch(fromEntryId) : piManager.getBranch();
      const ctx = piManager.buildSessionContext();
      const result: HandoffSource = {
        messages: mapPiEntriesToMessages(branch),
        workspacePath: piLocation.workspacePath,
        harnessId: NATIVE_HARNESS_ID,
      };
      if (ctx.model) {
        result.model = { provider: ctx.model.provider, id: ctx.model.modelId };
      }
      return result;
    }

    throw new Error(`Conversation not found: ${sourceConversationId}`);
  }

  async getTree(conversationId: string): Promise<GetTreeResponseData | undefined> {
    if (!(await this.hasTree(conversationId))) {
      return undefined;
    }
    return this.options.conversationManager.withConversationOperation(conversationId, async () => {
      const record = await this.options.conversationStore.read(conversationId);
      if (!record) {
        return undefined;
      }
      if (this.syncActiveSessionIntoRecord(record)) {
        await this.options.conversationStore.write(record);
      }
      return { tree: buildConversationTree(record), currentLeafId: record.leafId };
    });
  }

  async navigateTree(conversationId: string, targetEntryId: string, options: NavigateTreeOptions = {}): Promise<{ cancelled: boolean; editorText?: string } | undefined> {
    return this.withTransition(conversationId, async () => {
      const record = await this.options.conversationStore.read(conversationId);
      if (!record) {
        return undefined;
      }
      this.syncActiveSessionIntoRecord(record);

      const targetEntry = record.entries.find((entry) => entry.id === targetEntryId);
      if (!targetEntry) {
        throw new Error(`Tree entry not found: ${targetEntryId}`);
      }
      const targetBinding = record.sessions.find((session) => session.id === targetEntry.sessionId);
      if (!targetBinding) {
        throw new Error(`Session binding not found for entry: ${targetEntryId}`);
      }

      const activeBinding = record.sessions.find((session) => session.id === record.activeSessionId);
      const fromHarnessId = activeBinding?.harnessId ?? NATIVE_HARNESS_ID;

      const livePiSlot = this.options.conversationManager.getConversation(conversationId);
      if (livePiSlot) {
        assertPiSlotIdle(livePiSlot, 'navigating the tree');
      }
      const liveExternalSlot = this.options.externalConversations?.getLive(conversationId);
      if (liveExternalSlot?.isBusy || hasStagedWork(this.options.externalConversations?.getRecord(conversationId))) {
        throw new Error('Wait for the conversation to become idle before navigating the tree.');
      }

      const now = new Date().toISOString();

      // Case 1: Target entry belongs to a Pi session.
      if (targetBinding.harnessId === NATIVE_HARNESS_ID) {
        if (livePiSlot && livePiSlot.session.sessionFile === targetBinding.backendRef && targetEntry.backendEntryId) {
          const result = await livePiSlot.session.navigateTree(targetEntry.backendEntryId, options);
          if (!result.cancelled) {
            record.leafId = targetEntry.id;
            record.activeSessionId = targetBinding.id;
            record.modified = now;
            await this.options.conversationStore.write(record);
            await this.options.conversationManager.applyConversationReset(livePiSlot);
          }
          return result;
        }

        if (!targetBinding.backendRef || !(await matchesSessionFile(targetBinding.backendRef, conversationId, record.workspacePath))) {
          throw new Error('The target Pi session file is no longer available on disk.');
        }
        await this.options.preparePiWorkspace?.(record.workspacePath);
        const previousFile = livePiSlot?.session.sessionFile;
        if (livePiSlot) {
          await this.options.conversationManager.closeConversation(conversationId);
        }
        let committed = false;
        try {
          await this.options.conversationManager.openConversation(record.workspacePath, targetBinding.backendRef);
          const reopened = this.options.conversationManager.getConversation(conversationId);
          if (!reopened) {
            throw new Error(`Could not reopen Pi session for ${conversationId}`);
          }
          const result =
            targetEntry.backendEntryId && reopened.session.sessionManager.getLeafId() !== targetEntry.backendEntryId
              ? await reopened.session.navigateTree(targetEntry.backendEntryId, options)
              : { cancelled: false };
          if (result.cancelled) {
            return result;
          }
          record.leafId = targetEntry.id;
          record.activeSessionId = targetBinding.id;
          record.modified = now;
          if (fromHarnessId !== NATIVE_HARNESS_ID && this.options.externalConversations) {
            await this.options.externalConversations.removeLocalRecord(conversationId, () => this.options.conversationStore.write(record));
          } else {
            await this.options.conversationStore.write(record);
          }
          committed = true;
          await this.options.onHarnessSwitched?.({ conversationId, fromHarnessId, toHarnessId: NATIVE_HARNESS_ID, workspacePath: record.workspacePath, compacted: false });
          return result;
        } finally {
          if (!committed) {
            await this.options.conversationManager.closeConversation(conversationId);
            if (previousFile) {
              await this.options.conversationManager.openConversation(record.workspacePath, previousFile);
              await this.options.onHarnessSwitched?.({ conversationId, fromHarnessId, toHarnessId: NATIVE_HARNESS_ID, workspacePath: record.workspacePath, compacted: false });
            }
          }
        }
      }

      // Target entry belongs to an external harness session.
      const externalConversations = this.options.externalConversations;
      if (!externalConversations) {
        throw new Error('External harnesses are not available.');
      }

      const branchEntries = getBranchEntries(record, targetEntry.id);
      const branchMessages = getBranchMessages(record, targetEntry.id);
      const branchForkCursors = collectForkCursors(branchEntries.filter((entry) => entry.sessionId === targetBinding.id));
      const adopt = async (binding: ConversationSessionBinding, checkpoint?: ConversationTreeEntry) => {
        const summary = checkpoint?.summary;
        const next = makeExternalRecordFromConversation(record, binding, binding.backendRef, branchMessages, checkpoint ? undefined : branchForkCursors, now);
        await this.options.prepareExternalWorkspace?.(record.workspacePath);
        await externalConversations.adoptSwitchedConversation(next, {
          modelId: binding.model?.id,
          seedContext: summary,
          reuseExternalId: !checkpoint,
          beforeCommit: async (updated, slot) => {
            binding.backendRef = updated.externalId;
            binding.pendingSeedContext = updated.pendingSeedContext;
            binding.model = slot.sync().state.model ?? binding.model;
            if (binding !== targetBinding) {
              record.sessions.push(binding);
            }
            if (checkpoint) {
              record.entries.push(checkpoint);
            }
            record.leafId = checkpoint?.id ?? targetEntry.id;
            record.activeSessionId = binding.id;
            record.modified = now;
            await this.options.conversationStore.write(record);
          },
        });
        if (livePiSlot) {
          await this.options.conversationManager.closeConversation(conversationId);
        }
        await this.options.onHarnessSwitched?.({
          conversationId,
          fromHarnessId,
          toHarnessId: binding.harnessId,
          workspacePath: record.workspacePath,
          compacted: !!checkpoint,
          summary,
        });
        return { cancelled: false };
      };
      if (targetEntry.id === targetBinding.tipEntryId && targetBinding.backendRef) {
        return adopt(targetBinding);
      }

      const freshBindingId = `session-${record.sessions.length + 1}`;
      if (targetEntry.forkCursor && targetBinding.backendRef) {
        // A missing cursor can fall back to a checkpoint. A failed adoption must not start another session.
        const forked = await externalConversations
          .forkExternalBackend(conversationId, targetBinding.harnessId, record.workspacePath, targetBinding.backendRef, targetEntry.forkCursor)
          .catch(() => undefined);
        if (forked) {
          return adopt({ ...targetBinding, id: freshBindingId, backendRef: forked, created: now, tipEntryId: targetEntry.id, pendingSeedContext: undefined });
        }
      }

      // Case 4: Fallback — compact root -> targetEntryId and open a fresh session on that harness.
      this.emitCompactionStart(conversationId);
      try {
        const { summary } = await generateCompactionCheckpoint({
          messages: branchMessages,
          modelRuntime: this.options.conversationManager.getModelRuntime(),
          recapModel: this.options.getConfig().recapModel,
          customPrompt: options.customInstructions,
        });
        const compactionEntryId = randomUUID();
        const harnessSwitch: HarnessSwitchDetails = {
          fromHarnessId,
          toHarnessId: targetBinding.harnessId,
          toHarnessLabel: targetBinding.harnessLabel,
          ...(targetBinding.model && { toModel: targetBinding.model.name || targetBinding.model.id }),
          freshSessionOnly: true,
        };
        const compactionMessage: PimoteAgentMessage = {
          role: 'compactionSummary',
          entryId: compactionEntryId,
          content: [{ type: 'text', text: summary }],
          harnessSwitch,
        };
        branchMessages.push(compactionMessage);
        const binding: ConversationSessionBinding = {
          ...targetBinding,
          id: freshBindingId,
          backendRef: 'pending',
          pendingSeedContext: summary,
          created: now,
          tipEntryId: compactionEntryId,
        };
        await adopt(binding, {
          id: compactionEntryId,
          parentId: targetEntry.id,
          sessionId: freshBindingId,
          timestamp: now,
          kind: 'compaction',
          summary,
          harnessSwitch,
        });
        return { cancelled: false };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.emitCompactionEnd(conversationId, message);
        throw error;
      }
    });
  }
}

function sliceMessagesToEntryId(messages: ReadonlyArray<PimoteAgentMessage>, fromEntryId?: string): Array<PimoteAgentMessage> {
  if (!fromEntryId) {
    return [...messages];
  }
  const index = messages.findIndex((message) => message.entryId === fromEntryId);
  if (index < 0) {
    throw new Error('The selected handoff message was not found.');
  }
  return messages.slice(0, index + 1);
}

function collectForkCursors(entries: ReadonlyArray<ConversationTreeEntry>): Record<string, string> | undefined {
  const cursors: Record<string, string> = {};
  let count = 0;
  for (const entry of entries) {
    if (entry.forkCursor) {
      cursors[entry.id] = entry.forkCursor;
      count += 1;
    }
  }
  return count > 0 ? cursors : undefined;
}

function makeExternalRecordFromConversation(
  record: ConversationRecord,
  binding: ConversationSessionBinding,
  externalId: string,
  messages: Array<PimoteAgentMessage>,
  forkCursors: Record<string, string> | undefined,
  modified: string,
): ExternalConversationRecord {
  return {
    version: 1,
    id: record.id,
    workspacePath: record.workspacePath,
    harnessId: binding.harnessId,
    harnessLabel: binding.harnessLabel,
    externalId,
    ...(record.name !== undefined && { name: record.name }),
    ...(record.harnessTitle !== undefined && { harnessTitle: record.harnessTitle }),
    ...(record.tokenUsage && { tokenUsage: record.tokenUsage }),
    ...(record.lifetimeCostUsd !== undefined && { lifetimeCostUsd: record.lifetimeCostUsd }),
    ...(binding.pendingSeedContext && { pendingSeedContext: binding.pendingSeedContext }),
    ...(binding.model ? { preferences: { modelId: binding.model.id } } : record.preferences ? { preferences: record.preferences } : {}),
    archived: false,
    created: record.created,
    modified,
    messages,
    ...(forkCursors && { forkCursors }),
    turnPending: false,
  };
}
