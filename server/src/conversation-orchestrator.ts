import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { Api, Model } from '@earendil-works/pi-ai';
import { SessionManager as PiSessionManager } from '@earendil-works/pi-coding-agent';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { ExternalHarness } from '@pimote/sdk/pimote';
import type {
  GetTreeResponseData,
  HandoffOrigin,
  HandoffResponseData,
  HarnessSwitchDetails,
  PimoteAgentMessage,
  PimoteEvent,
  SessionState,
  SwitchHarnessResponseData,
} from '../../shared/dist/index.js';
import type { PimoteConfig } from './config.js';
import { generateCompactionCheckpoint, generateHandoffBrief } from './conversation-distill.js';
import { buildConversationTree, fromExternalSessionRecord, getBranchEntries, getBranchMessages, promotePiSession } from './conversation-store.js';
import type { ConversationRecord, ConversationSessionBinding, ConversationStore, ConversationTreeEntry } from './conversation-store.js';
import type { ExternalSessionRecord } from './external-session-storage.js';
import type { ExternalSessions } from './external-sessions.js';
import { extractHandoffOriginFromEntries, extractHarnessSwitchDetails, mapAgentMessage, mapContextEntries } from './message-mapper.js';
import { NATIVE_HARNESS_ID } from './session-features.js';
import type { ManagedSlot, PimoteSessionManager } from './session-manager.js';
import type { FileSessionMetadataStore } from './session-metadata.js';
import type { SessionRecords } from './session-records.js';
import { projectChatEntries } from './session-chat-posts.js';

export interface CreationTarget {
  harnessId: string;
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
  openInComposer?: boolean;
}

export interface NavigateTreeOptions {
  summarize?: boolean;
  customInstructions?: string;
  replaceInstructions?: boolean;
  label?: string;
}

export interface HarnessSwitchedEvent {
  sessionId: string;
  fromHarnessId: string;
  toHarnessId: string;
  workspacePath: string;
  compacted: boolean;
  summary?: string;
}

interface HandoffSource {
  messages: Array<PimoteAgentMessage>;
  workspacePath: string;
  title?: string;
  harnessId: string;
  model?: { provider?: string; id?: string };
  piModel?: Model<Api>;
}

export interface ConversationOrchestratorOptions {
  sessionManager: Pick<PimoteSessionManager, 'getSession' | 'openSession' | 'closeSession' | 'withSessionOperation' | 'getModelRuntime' | 'applySessionReset'>;
  externalSessions?: ExternalSessions;
  conversationStore: ConversationStore;
  sessionRecords: Pick<SessionRecords, 'resolveSessionPath'>;
  sessionMetadataStore?: Pick<FileSessionMetadataStore, 'getHandedOffFrom' | 'setHandedOffFrom'>;
  getExternalHarnesses: () => ReadonlyArray<ExternalHarness>;
  getConfig: () => PimoteConfig;
  preparePiWorkspace?: (workspacePath: string) => Promise<void>;
  prepareExternalWorkspace?: (workspacePath: string) => Promise<void>;
  findPiSessionRecord?: (sessionId: string, workspacePath?: string) => Promise<{ workspacePath: string; sessionFilePath: string } | undefined>;
  onHarnessSwitched?: (event: HarnessSwitchedEvent) => Promise<void>;
  linkSessionForUser?: (username: string, sessionId: string, workspacePath: string) => Promise<void>;
  broadcastSessionEvent?: (sessionId: string, event: PimoteEvent) => void;
}

function textFromMessage(message: PimoteAgentMessage): string {
  return message.content.flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n');
}

function hasLivePiSubagents(slot: ManagedSlot): boolean {
  const topology = slot.subagentHost?.snapshot();
  return Boolean(topology?.nodes.some((node) => node.state === 'running' || node.state === 'waiting'));
}

function assertPiSlotIdle(slot: ManagedSlot, action: string): void {
  if (slot.session.isStreaming || slot.session.isCompacting || slot.sessionState.treeNavigationInProgress || slot.session.isBashRunning || hasLivePiSubagents(slot)) {
    throw new Error(`Wait for the session to become idle before ${action}.`);
  }
}

function mapPiModel(model: Model<Api> | undefined): SessionState['model'] {
  if (!model) {
    return null;
  }
  return { provider: model.provider, id: model.id, name: model.name || model.id };
}

function mapPiEntriesToMessages(entries: ReadonlyArray<SessionEntry>): Array<PimoteAgentMessage> {
  return mapContextEntries(projectChatEntries(entries, entries));
}

function convertNewPiEntries(sessionId: string, entries: ReadonlyArray<SessionEntry>, existingByBackendId: ReadonlyMap<string, string>, fallbackParentId: string | null) {
  const rawById = new Map<string, SessionEntry>();
  for (const entry of entries) {
    rawById.set(entry.id, entry);
  }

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
  private readonly knownTreeIds = new Set<string>();

  constructor(private readonly options: ConversationOrchestratorOptions) {}

  async initialize(): Promise<void> {
    const ids = await this.options.conversationStore.listIds();
    this.knownTreeIds.clear();
    for (const id of ids) {
      this.knownTreeIds.add(id);
    }
  }

  hasTreeSync(sessionId: string): boolean {
    return this.knownTreeIds.has(sessionId);
  }

  async hasTree(sessionId: string): Promise<boolean> {
    if (this.knownTreeIds.has(sessionId)) {
      return true;
    }
    const exists = await this.options.conversationStore.exists(sessionId);
    if (exists) {
      this.knownTreeIds.add(sessionId);
    }
    return exists;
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

  resolveDefaultCreationTarget(requested?: { harnessId?: string; provider?: string; modelId?: string }): CreationTarget {
    if (requested?.harnessId) {
      this.resolveHarnessLabel(requested.harnessId);
      const target: CreationTarget = { harnessId: requested.harnessId };
      if (requested.provider) {
        target.provider = requested.provider;
      }
      if (requested.modelId) {
        target.modelId = requested.modelId;
      }
      return target;
    }

    const configured = this.options.getConfig().defaultModel;
    if (configured && this.isHarnessRegistered(configured.harnessId)) {
      const target: CreationTarget = { harnessId: configured.harnessId };
      const provider = requested?.provider ?? configured.provider;
      const modelId = requested?.modelId ?? configured.modelId;
      if (provider) {
        target.provider = provider;
      }
      if (modelId) {
        target.modelId = modelId;
      }
      return target;
    }

    const fallback: CreationTarget = { harnessId: NATIVE_HARNESS_ID };
    if (requested?.provider) {
      fallback.provider = requested.provider;
    }
    if (requested?.modelId) {
      fallback.modelId = requested.modelId;
    }
    return fallback;
  }

  private emitCompactionStart(sessionId: string): void {
    this.options.broadcastSessionEvent?.(sessionId, {
      type: 'auto_compaction_start',
      sessionId,
      reason: 'manual',
      cursor: Date.now(),
      timestamp: new Date().toISOString(),
    });
  }

  private emitCompactionEnd(sessionId: string, errorMessage?: string): void {
    const event: Extract<PimoteEvent, { type: 'auto_compaction_end' }> = {
      type: 'auto_compaction_end',
      sessionId,
      result: errorMessage ? null : {},
      aborted: Boolean(errorMessage),
      willRetry: false,
      cursor: Date.now(),
      timestamp: new Date().toISOString(),
    };
    if (errorMessage) {
      event.errorMessage = errorMessage;
    }
    this.options.broadcastSessionEvent?.(sessionId, event);
  }

  private async saveConversationRecord(record: ConversationRecord): Promise<void> {
    await this.options.conversationStore.write(record);
    this.knownTreeIds.add(record.id);
  }

  private syncActiveSessionIntoRecord(record: ConversationRecord): boolean {
    const activeBinding = record.sessions.find((session) => session.id === record.activeSessionId);
    if (!activeBinding) {
      return false;
    }

    let changed = false;
    const now = new Date().toISOString();

    if (activeBinding.harnessId === NATIVE_HARNESS_ID) {
      const piSlot = this.options.sessionManager.getSession(record.id);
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

    const externalRecord = this.options.externalSessions?.getRecord(record.id);
    if (!externalRecord || externalRecord.harnessId !== activeBinding.harnessId) {
      return false;
    }
    if (externalRecord.externalId) {
      activeBinding.backendRef = externalRecord.externalId;
    }
    if (externalRecord.name !== undefined) {
      record.name = externalRecord.name;
    }
    if (externalRecord.harnessTitle !== undefined) {
      record.harnessTitle = externalRecord.harnessTitle;
    }

    const existingIds = new Set(record.entries.map((entry) => entry.id));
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
      const entry = buildExternalEntry(message, entryId, parentId, activeBinding.id, externalRecord.modified || now, forkCursor);
      record.entries.push(entry);
      existingIds.add(entryId);
      parentId = entryId;
      record.leafId = entryId;
      activeBinding.tipEntryId = entryId;
      record.modified = now;
      changed = true;
    }

    return changed;
  }

  private async ensureConversationRecord(
    sessionId: string,
    context: {
      currentHarnessId: string;
      workspacePath: string;
      name?: string;
      handedOffFrom?: HandoffOrigin;
      piSlot?: ManagedSlot;
      piSessionFile?: string;
      externalRecord?: ExternalSessionRecord;
    },
  ): Promise<ConversationRecord> {
    const existing = await this.options.conversationStore.read(sessionId);
    if (existing) {
      this.syncActiveSessionIntoRecord(existing);
      if (context.name !== undefined) {
        existing.name = context.name;
      }
      if (context.handedOffFrom && !existing.handedOffFrom) {
        existing.handedOffFrom = { ...context.handedOffFrom };
      }
      return existing;
    }

    if (context.currentHarnessId === NATIVE_HARNESS_ID) {
      const piManager = context.piSlot?.session.sessionManager ?? (context.piSessionFile ? PiSessionManager.open(context.piSessionFile) : undefined);
      const entries = piManager?.getEntries() ?? [];
      const leafId = piManager?.getLeafId() ?? null;
      const piSessionFile = context.piSlot?.session.sessionFile ?? context.piSessionFile ?? '';
      return promotePiSession({
        id: sessionId,
        workspacePath: context.workspacePath,
        name: context.name,
        handedOffFrom: context.handedOffFrom,
        piSessionFile,
        entries,
        leafId,
      });
    }

    if (context.externalRecord) {
      const record = fromExternalSessionRecord(context.externalRecord);
      if (context.handedOffFrom && !record.handedOffFrom) {
        record.handedOffFrom = { ...context.handedOffFrom };
      }
      return record;
    }

    throw new Error(`Session not found: ${sessionId}`);
  }

  async switchHarness(sessionId: string, options: SwitchHarnessOptions): Promise<SwitchHarnessResponseData> {
    const targetHarnessId = options.harnessId;
    const targetHarnessLabel = this.resolveHarnessLabel(targetHarnessId);

    return this.options.sessionManager.withSessionOperation(sessionId, async () => {
      const externalSessions = this.options.externalSessions;
      const livePiSlot = this.options.sessionManager.getSession(sessionId);
      const liveExternalSlot = externalSessions?.getLive(sessionId);
      const savedExternalRecord = externalSessions?.getRecord(sessionId);
      const storedConversation = await this.options.conversationStore.read(sessionId);

      let currentHarnessId: string;
      let currentHarnessLabel: string;
      let workspacePath: string;
      let name: string | undefined;
      let handedOffFrom: HandoffOrigin | undefined;
      let piSessionFile: string | undefined;
      let messages: Array<PimoteAgentMessage>;
      let currentPiModel: Model<Api> | undefined;

      if (savedExternalRecord || liveExternalSlot) {
        if (liveExternalSlot?.isBusy) {
          throw new Error('Wait for the session to become idle before switching harnesses.');
        }
        const record = savedExternalRecord;
        currentHarnessId = liveExternalSlot?.harnessId ?? record?.harnessId ?? '';
        currentHarnessLabel = liveExternalSlot?.harnessLabel ?? record?.harnessLabel ?? currentHarnessId;
        workspacePath = liveExternalSlot?.workspacePath ?? record?.workspacePath ?? '';
        name = record?.name ?? record?.harnessTitle;
        handedOffFrom = record?.handedOffFrom ?? storedConversation?.handedOffFrom;
        messages = [...(liveExternalSlot ? liveExternalSlot.messages() : (record?.messages ?? []))];
      } else if (livePiSlot) {
        assertPiSlotIdle(livePiSlot, 'switching harnesses');
        currentHarnessId = NATIVE_HARNESS_ID;
        currentHarnessLabel = 'Pi';
        workspacePath = livePiSlot.workspacePath;
        name = livePiSlot.session.sessionName;
        piSessionFile = livePiSlot.session.sessionFile;
        handedOffFrom =
          extractHandoffOriginFromEntries(livePiSlot.session.sessionManager.getEntries()) ??
          (piSessionFile ? this.options.sessionMetadataStore?.getHandedOffFrom(piSessionFile) : undefined) ??
          storedConversation?.handedOffFrom;
        messages = mapPiEntriesToMessages(livePiSlot.session.sessionManager.getBranch());
        currentPiModel = livePiSlot.session.model;
      } else {
        const piLocation = await this.options.findPiSessionRecord?.(sessionId);
        if (piLocation) {
          currentHarnessId = NATIVE_HARNESS_ID;
          currentHarnessLabel = 'Pi';
          workspacePath = piLocation.workspacePath;
          piSessionFile = piLocation.sessionFilePath;
          const reopened = PiSessionManager.open(piLocation.sessionFilePath);
          name = reopened.getSessionName();
          handedOffFrom =
            extractHandoffOriginFromEntries(reopened.getEntries()) ??
            this.options.sessionMetadataStore?.getHandedOffFrom(piLocation.sessionFilePath) ??
            storedConversation?.handedOffFrom;
          messages = mapPiEntriesToMessages(reopened.getBranch());
        } else if (storedConversation) {
          const activeBinding = storedConversation.sessions.find((s) => s.id === storedConversation.activeSessionId);
          currentHarnessId = activeBinding?.harnessId ?? NATIVE_HARNESS_ID;
          currentHarnessLabel = activeBinding?.harnessLabel ?? 'Pi';
          workspacePath = storedConversation.workspacePath;
          name = storedConversation.name ?? storedConversation.harnessTitle;
          handedOffFrom = storedConversation.handedOffFrom;
          messages = getBranchMessages(storedConversation);
        } else {
          throw new Error(`Session not found: ${sessionId}`);
        }
      }

      // Same-harness fast path: switch model in place without compaction.
      if (targetHarnessId === currentHarnessId) {
        if (targetHarnessId === NATIVE_HARNESS_ID) {
          let slot = livePiSlot;
          if (!slot) {
            await this.options.preparePiWorkspace?.(workspacePath);
            await this.options.sessionManager.openSession(workspacePath, piSessionFile, piSessionFile ? undefined : sessionId);
            slot = this.options.sessionManager.getSession(sessionId);
          }
          if (slot && options.modelId) {
            const available = await this.options.sessionManager.getModelRuntime().getAvailable();
            const matched = available.find((candidate) => candidate.id === options.modelId && (!options.provider || candidate.provider === options.provider));
            if (!matched) {
              throw new Error(`Model not found: ${options.modelId}`);
            }
            await slot.session.setModel(matched);
            slot.sessionSurface?.refreshSettings();
          }
          return {
            sessionId,
            harnessId: NATIVE_HARNESS_ID,
            harnessLabel: 'Pi',
            model: mapPiModel(slot?.session.model),
          };
        }

        if (!externalSessions) {
          throw new Error('External harnesses are not available.');
        }
        const slot = liveExternalSlot ?? (await externalSessions.reopen(sessionId));
        const model = options.modelId ? await slot.selectModel(slot.harnessLabel, options.modelId) : slot.sync().state.model;
        return {
          sessionId,
          harnessId: currentHarnessId,
          harnessLabel: currentHarnessLabel,
          model,
        };
      }

      // Empty draft fast path: recreate under the same sessionId with no compaction.
      if (messages.length === 0) {
        const resultModel = await this.switchEmptyDraft({
          sessionId,
          workspacePath,
          fromHarnessId: currentHarnessId,
          toHarnessId: targetHarnessId,
          provider: options.provider,
          modelId: options.modelId,
          name,
          handedOffFrom,
        });
        await this.options.onHarnessSwitched?.({
          sessionId,
          fromHarnessId: currentHarnessId,
          toHarnessId: targetHarnessId,
          workspacePath,
          compacted: false,
        });
        return {
          sessionId,
          harnessId: targetHarnessId,
          harnessLabel: targetHarnessLabel,
          model: resultModel,
        };
      }

      // Non-empty conversation: distill checkpoint, persist ConversationRecord, switch runtime, resync observers.
      this.emitCompactionStart(sessionId);
      try {
        const { summary } = await generateCompactionCheckpoint({
          messages,
          modelRuntime: this.options.sessionManager.getModelRuntime(),
          model: currentPiModel,
          recapModel: this.options.getConfig().recapModel,
          customPrompt: options.compactionPrompt,
        });

        const record = await this.ensureConversationRecord(sessionId, {
          currentHarnessId,
          workspacePath,
          name,
          handedOffFrom,
          piSlot: livePiSlot,
          piSessionFile,
          externalRecord: savedExternalRecord,
        });

        const now = new Date().toISOString();
        const nextSessionNumber = record.sessions.length + 1;
        const nextSessionBindingId = `session-${nextSessionNumber}`;

        let resolvedModel: SessionState['model'] = null;
        let newBackendRef = '';
        let switchEntryId: string = randomUUID();
        let switchBackendEntryId: string | undefined;

        const harnessSwitch: HarnessSwitchDetails = {
          fromHarnessId: currentHarnessId,
          toHarnessId: targetHarnessId,
          toHarnessLabel: targetHarnessLabel,
        };

        if (targetHarnessId === NATIVE_HARNESS_ID) {
          const snapshotModels = this.options.sessionManager.getModelRuntime().getAvailableSnapshot();
          const preResolvedPiModel = options.modelId
            ? snapshotModels.find((candidate) => candidate.id === options.modelId && (!options.provider || candidate.provider === options.provider))
            : undefined;
          if (preResolvedPiModel) {
            harnessSwitch.toModel = preResolvedPiModel.name || preResolvedPiModel.id;
          } else if (options.modelId) {
            harnessSwitch.toModel = options.modelId;
          }

          await this.options.preparePiWorkspace?.(workspacePath);
          await this.options.sessionManager.openSession(workspacePath, undefined, {
            draftId: sessionId,
            provider: options.provider,
            modelId: options.modelId,
            handedOffFrom,
            sessionName: name,
            seedCompactionSummary: summary,
            seedCompactionHarnessSwitch: harnessSwitch,
            priorDisplayMessages: messages,
          });
          const nextPiSlot = this.options.sessionManager.getSession(sessionId);
          if (!nextPiSlot) {
            throw new Error(`Session slot disappeared after switching ${sessionId} to Pi.`);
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
          if (handedOffFrom && newBackendRef) {
            await this.options.sessionMetadataStore?.setHandedOffFrom(newBackendRef, handedOffFrom);
          }
          // Remove local external record while keeping the external backend conversation intact for tree navigation.
          await externalSessions?.removeLocalRecord(sessionId);
        } else {
          if (!externalSessions) {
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
          const nextExternalRecord: ExternalSessionRecord = {
            version: 1,
            id: sessionId,
            workspacePath,
            harnessId: targetHarnessId,
            harnessLabel: targetHarnessLabel,
            externalId: 'pending',
            ...(name !== undefined && { name }),
            ...(handedOffFrom && { handedOffFrom }),
            ...(options.modelId && { preferences: { modelId: options.modelId } }),
            archived: false,
            created: record.created,
            modified: now,
            messages: [...messages, compactionMessage],
            turnPending: false,
          };
          await this.options.prepareExternalWorkspace?.(workspacePath);
          const nextExternalSlot = await externalSessions.adoptSwitchedSession(nextExternalRecord, {
            modelId: options.modelId,
            seedContext: summary,
            reuseExternalId: false,
          });
          resolvedModel = nextExternalSlot.sync().state.model;
          if (resolvedModel && !harnessSwitch.toModel) {
            harnessSwitch.toModel = resolvedModel.name || resolvedModel.id;
          }
          newBackendRef = externalSessions.getRecord(sessionId)?.externalId ?? '';
          if (currentHarnessId === NATIVE_HARNESS_ID && livePiSlot) {
            await this.options.sessionManager.closeSession(sessionId);
          }
        }

        const newBinding: ConversationSessionBinding = {
          id: nextSessionBindingId,
          harnessId: targetHarnessId,
          harnessLabel: targetHarnessLabel,
          backendRef: newBackendRef,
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
        await this.saveConversationRecord(record);

        await this.options.onHarnessSwitched?.({
          sessionId,
          fromHarnessId: currentHarnessId,
          toHarnessId: targetHarnessId,
          workspacePath,
          compacted: true,
          summary,
        });

        return {
          sessionId,
          harnessId: targetHarnessId,
          harnessLabel: targetHarnessLabel,
          model: resolvedModel,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.emitCompactionEnd(sessionId, message);
        throw error;
      }
    });
  }

  private async switchEmptyDraft(params: {
    sessionId: string;
    workspacePath: string;
    fromHarnessId: string;
    toHarnessId: string;
    provider?: string;
    modelId?: string;
    name?: string;
    handedOffFrom?: HandoffOrigin;
  }): Promise<SessionState['model']> {
    const { sessionId, workspacePath, fromHarnessId, toHarnessId, provider, modelId, name, handedOffFrom } = params;
    const externalSessions = this.options.externalSessions;

    if (toHarnessId === NATIVE_HARNESS_ID) {
      await this.options.preparePiWorkspace?.(workspacePath);
      await this.options.sessionManager.openSession(workspacePath, undefined, {
        draftId: sessionId,
        provider,
        modelId,
        handedOffFrom,
        sessionName: name,
      });
      if (fromHarnessId !== NATIVE_HARNESS_ID) {
        await externalSessions?.removeLocalRecord(sessionId);
      }
      const slot = this.options.sessionManager.getSession(sessionId);
      if (handedOffFrom && slot?.session.sessionFile) {
        await this.options.sessionMetadataStore?.setHandedOffFrom(slot.session.sessionFile, handedOffFrom);
      }
      return mapPiModel(slot?.session.model);
    }

    if (!externalSessions) {
      throw new Error('External harnesses are not available.');
    }
    await this.options.prepareExternalWorkspace?.(workspacePath);
    if (fromHarnessId !== NATIVE_HARNESS_ID) {
      await externalSessions.removeLocalRecord(sessionId);
    }
    const slot = await externalSessions.create(workspacePath, toHarnessId, {
      id: sessionId,
      modelId,
      handedOffFrom,
    });
    if (name) {
      await slot.rename(name);
    }
    if (fromHarnessId === NATIVE_HARNESS_ID) {
      await this.options.sessionManager.closeSession(sessionId);
    }
    return slot.sync().state.model;
  }

  async handoff(sourceSessionId: string, options: HandoffOptions, username: string): Promise<HandoffResponseData> {
    const prompt = options.prompt.trim();
    if (!prompt) {
      throw new Error('Handoff prompt must not be empty.');
    }

    const source = await this.readSourceForHandoff(sourceSessionId, options.fromEntryId);
    const { text: brief } = await generateHandoffBrief({
      messages: source.messages,
      prompt,
      modelRuntime: this.options.sessionManager.getModelRuntime(),
      model: source.piModel,
      recapModel: this.options.getConfig().recapModel,
    });

    // Resolve target harness + model: explicit > source > config.defaultModel > pi.
    let target: CreationTarget;
    if (options.harnessId) {
      target = this.resolveDefaultCreationTarget({
        harnessId: options.harnessId,
        provider: options.provider,
        modelId: options.modelId,
      });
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

    const handedOffFrom: HandoffOrigin = {
      sessionId: sourceSessionId,
    };
    if (options.fromEntryId) {
      handedOffFrom.entryId = options.fromEntryId;
    }
    if (source.title) {
      handedOffFrom.title = source.title;
    }

    let newSessionId: string;
    if (target.harnessId === NATIVE_HARNESS_ID) {
      await this.options.preparePiWorkspace?.(targetWorkspace);
      newSessionId = await this.options.sessionManager.openSession(targetWorkspace, undefined, {
        provider: target.provider,
        modelId: target.modelId,
        handedOffFrom,
      });
      const newSlot = this.options.sessionManager.getSession(newSessionId);
      if (newSlot?.session.sessionFile) {
        await this.options.sessionMetadataStore?.setHandedOffFrom(newSlot.session.sessionFile, handedOffFrom);
      }
      await this.options.linkSessionForUser?.(username, newSessionId, targetWorkspace);
      if (options.openInComposer === false && newSlot) {
        void newSlot.session.prompt(brief).catch((error: unknown) => {
          console.error('[ConversationOrchestrator] Handoff auto-send on Pi failed:', error);
        });
        return { sessionId: newSessionId, workspacePath: targetWorkspace, harnessId: NATIVE_HARNESS_ID };
      }
      return { sessionId: newSessionId, workspacePath: targetWorkspace, harnessId: NATIVE_HARNESS_ID, draftText: brief };
    }

    const externalSessions = this.options.externalSessions;
    if (!externalSessions) {
      throw new Error('External harnesses are not available.');
    }
    await this.options.prepareExternalWorkspace?.(targetWorkspace);
    const slot = await externalSessions.create(targetWorkspace, target.harnessId, {
      modelId: target.modelId,
      handedOffFrom,
    });
    newSessionId = slot.id;
    await this.options.linkSessionForUser?.(username, newSessionId, targetWorkspace);
    if (options.openInComposer === false) {
      void slot.prompt({ text: brief, username }).catch((error: unknown) => {
        console.error('[ConversationOrchestrator] Handoff auto-send on external harness failed:', error);
      });
      return { sessionId: newSessionId, workspacePath: targetWorkspace, harnessId: target.harnessId };
    }
    return { sessionId: newSessionId, workspacePath: targetWorkspace, harnessId: target.harnessId, draftText: brief };
  }

  private async readSourceForHandoff(sourceSessionId: string, fromEntryId?: string): Promise<HandoffSource> {
    const externalSessions = this.options.externalSessions;
    const livePiSlot = this.options.sessionManager.getSession(sourceSessionId);
    const liveExternalSlot = externalSessions?.getLive(sourceSessionId);
    const savedExternalRecord = externalSessions?.getRecord(sourceSessionId);
    const storedConversation = await this.options.conversationStore.read(sourceSessionId);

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
        title: storedConversation.name ?? storedConversation.harnessTitle,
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
        title: savedExternalRecord?.name ?? savedExternalRecord?.harnessTitle,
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
        title: livePiSlot.session.sessionName,
        harnessId: NATIVE_HARNESS_ID,
        piModel,
      };
      if (piModel) {
        result.model = { provider: piModel.provider, id: piModel.id };
      }
      return result;
    }

    const piLocation = await this.options.findPiSessionRecord?.(sourceSessionId);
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
        title: piManager.getSessionName(),
        harnessId: NATIVE_HARNESS_ID,
      };
      if (ctx.model) {
        result.model = { provider: ctx.model.provider, id: ctx.model.modelId };
      }
      return result;
    }

    throw new Error(`Session not found: ${sourceSessionId}`);
  }

  async getTree(sessionId: string): Promise<GetTreeResponseData | undefined> {
    const record = await this.options.conversationStore.read(sessionId);
    if (!record) {
      return undefined;
    }
    if (this.syncActiveSessionIntoRecord(record)) {
      await this.saveConversationRecord(record);
    }
    return {
      tree: buildConversationTree(record),
      currentLeafId: record.leafId,
    };
  }

  async navigateTree(sessionId: string, targetEntryId: string, options: NavigateTreeOptions = {}): Promise<{ cancelled: boolean; editorText?: string } | undefined> {
    const existingRecord = await this.options.conversationStore.read(sessionId);
    if (!existingRecord) {
      return undefined;
    }

    return this.options.sessionManager.withSessionOperation(sessionId, async () => {
      const record = await this.options.conversationStore.read(sessionId);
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

      const livePiSlot = this.options.sessionManager.getSession(sessionId);
      if (livePiSlot) {
        assertPiSlotIdle(livePiSlot, 'navigating the tree');
      }
      const liveExternalSlot = this.options.externalSessions?.getLive(sessionId);
      if (liveExternalSlot?.isBusy) {
        throw new Error('Wait for the session to become idle before navigating the tree.');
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
            await this.saveConversationRecord(record);
            await this.options.sessionManager.applySessionReset(livePiSlot);
          }
          return result;
        }

        if (!targetBinding.backendRef || !existsSync(targetBinding.backendRef)) {
          throw new Error('The target Pi session file is no longer available on disk.');
        }

        if (fromHarnessId !== NATIVE_HARNESS_ID) {
          await this.options.externalSessions?.removeLocalRecord(sessionId);
        } else if (livePiSlot) {
          await this.options.sessionManager.closeSession(sessionId);
        }

        await this.options.preparePiWorkspace?.(record.workspacePath);
        await this.options.sessionManager.openSession(record.workspacePath, targetBinding.backendRef);
        const reopenedPiSlot = this.options.sessionManager.getSession(sessionId);
        if (!reopenedPiSlot) {
          throw new Error(`Could not reopen Pi session for ${sessionId}`);
        }
        const navResult =
          targetEntry.backendEntryId && reopenedPiSlot.session.sessionManager.getLeafId() !== targetEntry.backendEntryId
            ? await reopenedPiSlot.session.navigateTree(targetEntry.backendEntryId, options)
            : { cancelled: false };
        if (!navResult.cancelled) {
          record.leafId = targetEntry.id;
          record.activeSessionId = targetBinding.id;
          record.modified = now;
          await this.saveConversationRecord(record);
          await this.options.onHarnessSwitched?.({
            sessionId,
            fromHarnessId,
            toHarnessId: NATIVE_HARNESS_ID,
            workspacePath: record.workspacePath,
            compacted: false,
          });
        }
        return navResult;
      }

      // Target entry belongs to an external harness session.
      const externalSessions = this.options.externalSessions;
      if (!externalSessions) {
        throw new Error('External harnesses are not available.');
      }

      const branchEntries = getBranchEntries(record, targetEntry.id);
      const branchMessages = getBranchMessages(record, targetEntry.id);
      const branchForkCursors = collectForkCursors(branchEntries);

      // Case 2: Target is the exact tip of that external Session -> reopen its exact externalId.
      if (targetEntry.id === targetBinding.tipEntryId && targetBinding.backendRef) {
        const nextExternalRecord = makeExternalRecordFromConversation(record, targetBinding, targetBinding.backendRef, branchMessages, branchForkCursors, now);
        await this.options.prepareExternalWorkspace?.(record.workspacePath);
        await externalSessions.adoptSwitchedSession(nextExternalRecord, { reuseExternalId: true });
        if (fromHarnessId === NATIVE_HARNESS_ID && livePiSlot) {
          await this.options.sessionManager.closeSession(sessionId);
        }
        record.leafId = targetEntry.id;
        record.activeSessionId = targetBinding.id;
        record.modified = now;
        await this.saveConversationRecord(record);
        await this.options.onHarnessSwitched?.({
          sessionId,
          fromHarnessId,
          toHarnessId: targetBinding.harnessId,
          workspacePath: record.workspacePath,
          compacted: false,
        });
        return { cancelled: false };
      }

      // Case 3: Interior node on a linear external Session with a recorded forkCursor -> forkConversation(cursor).
      if (targetEntry.forkCursor && targetBinding.backendRef) {
        try {
          const forkedExternalId = await externalSessions.forkExternalBackend(
            sessionId,
            targetBinding.harnessId,
            record.workspacePath,
            targetBinding.backendRef,
            targetEntry.forkCursor,
          );
          const forkedBinding: ConversationSessionBinding = {
            id: `session-${record.sessions.length + 1}`,
            harnessId: targetBinding.harnessId,
            harnessLabel: targetBinding.harnessLabel,
            backendRef: forkedExternalId,
            ...(targetBinding.model && { model: targetBinding.model }),
            created: now,
            tipEntryId: targetEntry.id,
          };
          const nextExternalRecord = makeExternalRecordFromConversation(record, forkedBinding, forkedExternalId, branchMessages, branchForkCursors, now);
          await this.options.prepareExternalWorkspace?.(record.workspacePath);
          await externalSessions.adoptSwitchedSession(nextExternalRecord, { reuseExternalId: true });
          if (fromHarnessId === NATIVE_HARNESS_ID && livePiSlot) {
            await this.options.sessionManager.closeSession(sessionId);
          }
          record.sessions.push(forkedBinding);
          record.leafId = targetEntry.id;
          record.activeSessionId = forkedBinding.id;
          record.modified = now;
          await this.saveConversationRecord(record);
          await this.options.onHarnessSwitched?.({
            sessionId,
            fromHarnessId,
            toHarnessId: forkedBinding.harnessId,
            workspacePath: record.workspacePath,
            compacted: false,
          });
          return { cancelled: false };
        } catch {
          // Fall through to compaction-seeded fresh session when forkCursor is unsupported or unavailable.
        }
      }

      // Case 4: Fallback — compact root -> targetEntryId and open a fresh Session on that harness.
      this.emitCompactionStart(sessionId);
      try {
        const { summary } = await generateCompactionCheckpoint({
          messages: branchMessages,
          modelRuntime: this.options.sessionManager.getModelRuntime(),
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
        const freshBindingId = `session-${record.sessions.length + 1}`;
        const nextExternalRecord = makeExternalRecordFromConversation(
          record,
          { ...targetBinding, id: freshBindingId },
          'pending',
          [...branchMessages, compactionMessage],
          undefined,
          now,
        );
        await this.options.prepareExternalWorkspace?.(record.workspacePath);
        const nextSlot = await externalSessions.adoptSwitchedSession(nextExternalRecord, {
          modelId: targetBinding.model?.id,
          seedContext: summary,
          reuseExternalId: false,
        });
        if (fromHarnessId === NATIVE_HARNESS_ID && livePiSlot) {
          await this.options.sessionManager.closeSession(sessionId);
        }
        const resolvedModel = nextSlot.sync().state.model;
        const freshBinding: ConversationSessionBinding = {
          id: freshBindingId,
          harnessId: targetBinding.harnessId,
          harnessLabel: targetBinding.harnessLabel,
          backendRef: externalSessions.getRecord(sessionId)?.externalId ?? '',
          ...(resolvedModel && { model: resolvedModel }),
          created: now,
          tipEntryId: compactionEntryId,
        };
        const compactionEntry: ConversationTreeEntry = {
          id: compactionEntryId,
          parentId: targetEntry.id,
          sessionId: freshBindingId,
          timestamp: now,
          kind: 'compaction',
          summary,
          harnessSwitch,
        };
        record.sessions.push(freshBinding);
        record.entries.push(compactionEntry);
        record.leafId = compactionEntryId;
        record.activeSessionId = freshBindingId;
        record.modified = now;
        await this.saveConversationRecord(record);
        await this.options.onHarnessSwitched?.({
          sessionId,
          fromHarnessId,
          toHarnessId: freshBinding.harnessId,
          workspacePath: record.workspacePath,
          compacted: true,
          summary,
        });
        return { cancelled: false };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.emitCompactionEnd(sessionId, message);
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
): ExternalSessionRecord {
  return {
    version: 1,
    id: record.id,
    workspacePath: record.workspacePath,
    harnessId: binding.harnessId,
    harnessLabel: binding.harnessLabel,
    externalId,
    ...(record.name !== undefined && { name: record.name }),
    ...(record.harnessTitle !== undefined && { harnessTitle: record.harnessTitle }),
    ...(record.handedOffFrom && { handedOffFrom: record.handedOffFrom }),
    ...(record.tokenUsage && { tokenUsage: record.tokenUsage }),
    ...(record.lifetimeCostUsd !== undefined && { lifetimeCostUsd: record.lifetimeCostUsd }),
    ...(binding.model ? { preferences: { modelId: binding.model.id } } : record.preferences ? { preferences: record.preferences } : {}),
    archived: false,
    created: record.created,
    modified,
    messages,
    ...(forkCursors && { forkCursors }),
    turnPending: false,
  };
}
