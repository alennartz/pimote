import { randomUUID } from 'node:crypto';
import { join, resolve, sep } from 'node:path';
import type {
  ExternalHarness,
  ExternalHarnessEvent,
  ExternalHarnessSession,
  ExternalImage,
  ExternalModel,
  ExternalPromptContext,
  ExternalQuestion,
  ExternalTurnOutcome,
} from '@pimote/sdk/pimote';
import type {
  AbortResponseData,
  AutocompleteResponseItem,
  ExtensionUiRequestEvent,
  ExtensionUiResponseValue,
  ForkConversationResponseData,
  HandoffOrigin,
  PimoteAgentMessage,
  PimoteEvent,
  PimoteMessageContent,
  PimoteTokenTotals,
  QuestionVote,
  SessionChatSnapshot,
  SessionMessageDetails,
  SessionFeature,
  SessionInfo,
  SessionMeta,
  SessionState,
  TranscriptAttachment,
} from '../../shared/dist/index.js';
import type { HarnessModelCatalog } from './harness-model-catalog.js';
import { externalFirstPrompt, externalSettledReply } from './conversation-history.js';
import type { SettledReply } from './conversation-history.js';
import { sessionMessageHeader } from './session-message.js';
import { SESSION_MESSAGE_TYPE, isPimoteTokenTotals } from '../../shared/dist/index.js';
import { mapWithConcurrency, raceSignal } from './concurrency.js';
import { EventBuffer } from './event-buffer.js';
import { ExternalSessionStorage } from './external-session-storage.js';
import type { ExternalKickoffRecord, ExternalSessionPreferences, ExternalSessionRecord, ExternalStagedPost } from './external-session-storage.js';
import { ExternalTurnTranscript, interruptedMessage } from './external-session-transcript.js';
import type { ExternalSessionEvent, TurnResult } from './external-session-transcript.js';
import { accumulateTokenUsage } from './external-token-usage.js';
import { applyInitialPreferences, restoreExternalPreferences } from './external-settings.js';
import { addStagedPost, readStagedContext, stagedPrompt } from './external-staged-context.js';
import { ExternalChatKickoff } from './external-chat-kickoff.js';
import { persistImageRef, registerImage, resolveImageInputs } from './image-registry.js';
import { completeFileRefs } from './file-references.js';
import type { WorkspaceLiveSession } from './workspace-live-activity.js';
import { FollowUpQueue } from './follow-up-queue.js';
import type { FollowUp } from './follow-up-queue.js';
import { MAX_CHAT_CONTENT_BYTES, PromptAdmission, promptInputBytes } from './session-prompt-admission.js';
import type { PimoteMcpBinding } from './pimote-mcp.js';
import type { DeliveryScope } from './pimote-delivery-session.js';
import type { PushNotificationPayload } from './push-notification.js';
import { assertArchiveAllowed } from './session-archive.js';
import type { Rotation } from './rotation.js';
import type { GoalAssessment, RotationFacts } from './rotation-facts.js';
import { EXTERNAL_BASE_FEATURES } from './session-features.js';
import { externalTranscriptHistory, externalTranscriptSync } from './transcript-history.js';
import type { SessionSurfaceSync } from './session-surface.js';
import { getGitBranch } from './git-branch.js';
import { linearTurnSource } from './session-change-history/linear-transcript.js';
import type { SessionChangeRecorder } from './session-change-history/recorder.js';

interface ExternalPrompt {
  text: string;
  sender?: SessionMessageDetails;
  images?: ReadonlyArray<string>;
  clientMessageId?: string;
  username?: string;
  archiveAfterReplyRevision?: string;
}

interface ExternalObserver {
  readonly clientId: string;
}

export interface ExternalSlot {
  readonly id: string;
  readonly sessionId: string;
  readonly workspacePath: string;
  readonly harnessId: string;
  readonly harnessLabel: string;
  attach(observer: ExternalObserver, send: (event: PimoteEvent) => boolean, username?: string, onResync?: (reason?: 'compaction') => void): void;
  detach(observer: ExternalObserver): void;
  isAttached(observer: ExternalObserver): boolean;
  attachedUsers(): Array<string>;
  readonly history: ReturnType<typeof externalTranscriptHistory>;
  sync(after?: number, replayId?: string, attachment?: TranscriptAttachment): SessionSurfaceSync;
  meta(): SessionMeta;
  pendingDialogs(): Iterable<ExtensionUiRequestEvent>;
  settledReply(): SettledReply | undefined;
  deliverySnapshot(): Array<PimoteEvent>;
  markViewed(): void;
  answer(id: string, value: ExtensionUiResponseValue): boolean;
  answerVote(id: string, vote: QuestionVote): boolean;
  prompt(prompt: ExternalPrompt): Promise<void>;
  steer(prompt: ExternalPrompt, observer?: ExternalObserver): Promise<'started' | 'queued'>;
  readonly canSteer: boolean;
  readonly isStreaming: boolean;
  readonly isBusy: boolean;
  compact(customInstructions?: string): Promise<{ summary: string }>;
  receiveSessionMessage(sender: SessionMessageDetails, message: string): Promise<'started' | 'queued'>;
  stageContext(prompt: ExternalPrompt, observer: ExternalObserver, username: string): Promise<void>;
  submitChat(prompt: ExternalPrompt, observer: ExternalObserver, username: string): Promise<'started' | 'queued'>;
  holdKickoff(held: boolean): void;
  setTyping(username: string, typing: boolean): void;
  runKickoff(observer: ExternalObserver): Promise<void>;
  followUp(prompt: ExternalPrompt, observer: ExternalObserver, username: string): Promise<'started' | 'queued'>;
  recallFollowUp(submissionId: string, username: string): void;
  restoreFollowUpDraft(observer: ExternalObserver): void;
  messages(): ReadonlyArray<PimoteAgentMessage>;
  cancel(observer?: ExternalObserver): Promise<{ drafts: AbortResponseData; error?: string }>;
  availableModels(): Array<NonNullable<SessionState['model']>>;
  completeFileRefs(prefix: string): Promise<Array<AutocompleteResponseItem>>;
  selectModel(provider: string, modelId: string): Promise<SessionState['model']>;
  selectThinkingLevel(level: string): Promise<string>;
  cycleThinkingLevel(): Promise<string>;
  declareDone(landed: Readonly<Record<string, string>>, assessment?: GoalAssessment): void;
  rename(name: string): Promise<void>;
  summary(): SessionInfo;
}

export interface ExternalCreateOptions {
  id?: string;
  thinkingLevel?: string;
  modelId?: string;
  seedContext?: string;
  handedOffFrom?: HandoffOrigin;
}

export interface ExternalAdoptOptions {
  modelId?: string;
  seedContext?: string;
  reuseExternalId?: boolean;
}

interface ExternalOpenOptions {
  modelId?: string;
  thinkingLevel?: string;
  seedContext?: string;
  handedOffFrom?: HandoffOrigin;
  reuseExternalId?: boolean;
  persistRecord?: boolean;
}

interface ExternalSessionsOptions {
  rotation?: Partial<Pick<Rotation, 'dispatch' | 'assertManualArchive'>>;
  rotationFacts?: RotationFacts;
  onArchiveAfterReply?: (by: string, sessionId: string, workspacePath: string) => Promise<void>;
  directory: string;
  harnesses: () => ReadonlyArray<ExternalHarness>;
  registerMcp: (scope: DeliveryScope) => Promise<PimoteMcpBinding>;
  hostContext?: (sessionId: string, cwd: string) => Promise<{ env?: Record<string, string>; instructions?: string }>;
  changeHistoryRecorder?: SessionChangeRecorder;
  onStatusChange?: (slot: ExternalSlot, activityChanged: boolean) => void;
  notify?: (payload: PushNotificationPayload) => Promise<void>;
  recapAvailable?: () => boolean;
  recordParticipation?: (username: string, sessionId: string, entryId: string) => Promise<void>;
  modelCatalog?: Pick<HarnessModelCatalog, 'record'>;
  onModelsCatalogChanged?: () => void;
  distillCompaction?: (options: { messages: ReadonlyArray<PimoteAgentMessage>; customInstructions?: string; signal?: AbortSignal }) => Promise<{ summary: string }>;
  hasConversationTree?: (sessionId: string) => boolean;
}

type SlotIdentity = Pick<ExternalSessionRecord, 'id' | 'workspacePath' | 'harnessId' | 'harnessLabel'>;
type ResumeResult = { slot: ExternalSlot; alreadyOpen: boolean; wasArchived: boolean };
type PrepareResume = (cwd: string) => Promise<void>;
type ArchiveResult = { workspacePath: string; closedRuntime: boolean };
type PreparedImages = Awaited<ReturnType<typeof prepareImageInputs>>;
interface PreparedFollowUp {
  prompt: ExternalPrompt;
  images: PreparedImages;
}

interface AdmittedContext {
  user: PimoteAgentMessage;
  images?: ReadonlyArray<ExternalImage>;
  context?: ReadonlyArray<ExternalPromptContext>;
  staged?: Array<ExternalStagedPost>;
  kickoff?: ExternalKickoffRecord;
}

interface PromptAdmissionOptions {
  prepared?: PreparedImages;
  followUp?: FollowUp<PreparedFollowUp>;
  kickoff?: AdmittedContext;
}

interface ExternalAttachment {
  send(this: void, event: PimoteEvent): boolean;
  username: string;
  onResync?: (reason?: 'compaction') => void;
}

interface PendingDialog {
  event: ExtensionUiRequestEvent & { options: ReadonlyArray<string> };
  resolve(value: string | undefined): void;
}

interface ActiveTurn {
  transcript: ExternalTurnTranscript;
  ready: Promise<void>;
  resolveReady: () => void;
  done?: Promise<void>;
  phase: 'admitting' | 'running' | 'settling';
  cancelRequested: boolean;
  dispatched: boolean;
  tokenUsage?: PimoteTokenTotals;
  lifetimeCostUsd?: number;
  cancel?: Promise<void>;
}

const CLOSED = 'External session closed.';
const INTERRUPTED = 'The server stopped before this turn finished.';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function turnResult(outcome: ExternalTurnOutcome): TurnResult {
  if (outcome === 'completed' || outcome === 'cancelled') {
    return { type: outcome };
  }
  const failure = typeof outcome === 'object' ? outcome?.failure : undefined;
  switch (failure) {
    case 'token_limit':
      return { type: 'failed', message: 'The harness stopped at its token limit.' };
    case 'request_limit':
      return { type: 'failed', message: 'The harness reached its request limit for this turn.' };
    case 'refused':
      return { type: 'failed', message: 'The harness declined this prompt.' };
    default:
      return { type: 'failed', message: 'The external harness could not complete the turn.' };
  }
}

async function prepareImageInputs(images?: ReadonlyArray<string>, byteBudget?: number): Promise<{ payloads?: ReadonlyArray<ExternalImage>; blocks: Array<PimoteMessageContent> }> {
  const payloads = await resolveImageInputs(images, byteBudget);
  const blocks = await Promise.all(
    (payloads ?? []).map(async ({ data, mimeType }, index): Promise<PimoteMessageContent> => {
      const source = images?.[index];
      const url = source?.startsWith('/i/') ? source : registerImage(mimeType, Buffer.from(data, 'base64'));
      if (!url || !(await persistImageRef(url))) {
        throw new Error('Could not store the prompt image.');
      }
      return { type: 'image', image: { url, mimeType } };
    }),
  );
  return { payloads, blocks };
}

function userMessage({ text, username, sender }: ExternalPrompt, blocks: Array<PimoteMessageContent>, entryId = randomUUID()): PimoteAgentMessage {
  if (sender) {
    return {
      role: 'custom',
      customType: SESSION_MESSAGE_TYPE,
      details: sender,
      display: true,
      entryId,
      content: [
        { type: 'text', text: sessionMessageHeader(sender.sessionId, sender.sessionName) },
        { type: 'text', text },
      ],
    };
  }
  return { role: 'user', entryId, username, content: text ? [{ type: 'text', text }, ...blocks] : blocks };
}

function imageBytes(images: ReadonlyArray<ExternalImage> | undefined): number {
  return images?.reduce((sum, image) => sum + image.data.length, 0) ?? 0;
}

function summary(record: ExternalSessionRecord, liveStatus: SessionInfo['liveStatus'] = null, features: ReadonlyArray<SessionFeature> = EXTERNAL_BASE_FEATURES): SessionInfo {
  return {
    id: record.id,
    harnessId: record.harnessId,
    harnessLabel: record.harnessLabel,
    features,
    name: record.name ?? record.harnessTitle,
    ...(record.handedOffFrom && { handedOffFrom: record.handedOffFrom }),
    created: record.created,
    modified: record.modified,
    messageCount: record.messages.length,
    firstMessage: externalFirstPrompt(record.messages),
    archived: record.archived,
    liveStatus,
    cwd: record.workspacePath,
  };
}

function withHarnessTitle(record: ExternalSessionRecord, reported: string | null): ExternalSessionRecord {
  const title = reported?.trim().slice(0, 256) || undefined;
  return record.harnessTitle === title ? record : { ...record, harnessTitle: title };
}

class LiveExternalSlot implements ExternalSlot {
  readonly id: string;
  readonly workspacePath: string;
  readonly harnessId: string;
  readonly harnessLabel: string;
  private readonly scope = new AbortController();
  private readonly buffer = new EventBuffer(512);
  private readonly followUps = new FollowUpQueue<PreparedFollowUp>();
  private readonly promptAdmission = new PromptAdmission();
  private queueEpoch = 0;
  private readonly observers = new Map<ExternalObserver, ExternalAttachment>();
  private readonly kickoff = new ExternalChatKickoff({
    ready: () => this.isOpen && !this.turn && !this.staging && !this.changingSetting && !this.forking && !this.compacting,
    admit: (action) => this.promptAdmission.run(action),
    launch: (starterId, archiveAfterReplyBy) => this.launchKickoff(starterId, archiveAfterReplyBy),
    changed: () => this.publishChat(),
  });
  private lastPublishedChat?: string;
  private readonly dialogs = new Map<string, PendingDialog>();
  private readonly workToken = { kind: 'external-work-token' as const };
  private workBinding?: ReturnType<RotationFacts['bindRuntime']>;
  private archiveAfterReplyBy?: string;
  private record: ExternalSessionRecord | undefined;
  private harness: ExternalHarness | undefined;
  private runtime: ExternalHarnessSession | undefined;
  private canDelete = false;
  private mcp?: PimoteMcpBinding;
  private ready = false;
  private turn?: ActiveTurn;
  private needsAttention = false;
  private archiving = false;
  private changingSetting = false;
  private staging = false;
  private forking = false;
  private compacting = false;
  private manualCompactionEventSummary?: string;
  private contextUsage: NonNullable<SessionState['contextUsage']> | null = null;
  private git?: Pick<SessionMeta, 'gitBranch' | 'gitScope'>;
  private gitRefresh?: Promise<boolean>;
  private writes = Promise.resolve();
  private disposal?: Promise<void>;

  constructor(
    identity: SlotIdentity,
    record: ExternalSessionRecord | undefined,
    private readonly save: (record: ExternalSessionRecord) => Promise<void>,
    private readonly registerMcp: ExternalSessionsOptions['registerMcp'],
    private readonly statusChanged: (slot: ExternalSlot, activityChanged?: boolean) => void,
    private readonly retire: () => void,
    private readonly changeHistory?: { recorder: SessionChangeRecorder; recordPath: string },
    private readonly notify?: ExternalSessionsOptions['notify'],
    private readonly rotation?: ExternalSessionsOptions['rotation'],
    private readonly rotationFacts?: ExternalSessionsOptions['rotationFacts'],
    private readonly onArchiveAfterReply?: ExternalSessionsOptions['onArchiveAfterReply'],
    private readonly recapAvailable?: ExternalSessionsOptions['recapAvailable'],
    private readonly recordParticipation?: ExternalSessionsOptions['recordParticipation'],
    private readonly hostContext?: ExternalSessionsOptions['hostContext'],
    private readonly reportModels?: (harnessId: string, models: ReadonlyArray<ExternalModel>) => void,
    private readonly distillCompaction?: ExternalSessionsOptions['distillCompaction'],
    private readonly hasConversationTree?: ExternalSessionsOptions['hasConversationTree'],
  ) {
    this.id = identity.id;
    this.workspacePath = identity.workspacePath;
    this.harnessId = identity.harnessId;
    this.harnessLabel = identity.harnessLabel;
    this.record = record;
  }

  get sessionId(): string {
    return this.id;
  }
  get isOpen(): boolean {
    return this.ready && !this.scope.signal.aborted;
  }

  get isObserved(): boolean {
    return this.isOpen && this.observers.size > 0;
  }

  get busy(): boolean {
    return !!this.turn || this.changingSetting || this.staging || this.forking || this.compacting || this.followUps.hasWaiting || !!this.kickoff.snapshot();
  }

  get isBusy(): boolean {
    return this.busy;
  }

  get requiresAbort(): boolean {
    return this.isOpen && !!this.turn;
  }

  async abortForArchive(): Promise<void> {
    if (!this.requiresAbort) {
      throw new Error('Session changed. Refresh and try again.');
    }
    this.archiving = true;
    try {
      const { error } = await this.cancel();
      if (error) {
        throw new Error(error);
      }
      await this.stop();
    } finally {
      this.archiving = false;
    }
  }

  get isIdleAndObserverless(): boolean {
    return this.isOpen && this.observers.size === 0 && !this.busy && !this.record?.stagedContext?.length;
  }

  canExpireDraft(observer: ExternalObserver): boolean {
    return (
      this.isOpen &&
      this.observers.size === 1 &&
      this.observers.has(observer) &&
      !this.busy &&
      !this.record?.archived &&
      (this.record?.messages.length ?? 0) === 0 &&
      !this.record?.stagedContext?.length
    );
  }

  async open(harness: ExternalHarness, openOptions?: ExternalOpenOptions): Promise<void> {
    this.harness = harness;
    if (this.record?.turnPending) {
      await this.updateRecord((record) => ({
        ...record,
        turnPending: false,
        messages: [...record.messages, interruptedMessage(INTERRUPTED)],
        modified: new Date().toISOString(),
      }));
    }
    const signal = this.scope.signal;
    signal.throwIfAborted();
    const externalId = openOptions?.reuseExternalId === false ? undefined : this.record?.externalId || undefined;
    const requestedModelId = openOptions?.modelId ?? (!externalId ? this.record?.preferences?.modelId : undefined);
    const thinkingLevel = openOptions?.thinkingLevel ?? (!externalId ? this.record?.preferences?.thinkingLevel : undefined);
    const seedContext = openOptions?.seedContext ?? (!externalId ? this.record?.pendingSeedContext : undefined);
    this.mcp = await this.registerMcp({
      sessionId: this.id,
      cwd: this.workspacePath,
      signal,
      acceptsToolCalls: () => this.isOpen && this.turn?.phase === 'running' && this.turn.dispatched && !this.turn.cancelRequested,
      send: (event) => {
        if (this.isOpen) {
          this.broadcast(event);
        }
      },
    });
    signal.throwIfAborted();
    const context = await this.hostContext?.(this.id, this.workspacePath);
    signal.throwIfAborted();
    const runtime = await harness.open({
      cwd: this.workspacePath,
      externalId,
      ...(requestedModelId !== undefined && { modelId: requestedModelId }),
      ...(thinkingLevel !== undefined && { thinkingLevel }),
      ...(seedContext !== undefined && { seedContext }),
      signal,
      mcpServers: [this.mcp.server],
      ...(context?.env && { env: context.env }),
      ...(context?.instructions && { instructions: context.instructions }),
      emit: (event) => this.receive(event),
      askQuestion: (question) => this.select(question),
      onExit: (message) => this.fail(message || 'The external harness exited.'),
    });
    this.runtime = runtime;
    this.canDelete = typeof harness.deleteConversation === 'function';
    signal.throwIfAborted();
    if (!runtime.externalId || (externalId !== undefined && runtime.externalId !== externalId)) {
      throw new Error('The harness did not open the requested external conversation.');
    }
    const creating = !this.record;
    if (!this.record) {
      await applyInitialPreferences(runtime, { modelId: requestedModelId, thinkingLevel }, signal);
      const now = new Date().toISOString();
      const record: ExternalSessionRecord = {
        version: 1,
        id: this.id,
        workspacePath: this.workspacePath,
        harnessId: this.harnessId,
        harnessLabel: this.harnessLabel,
        externalId: runtime.externalId,
        ...(openOptions?.handedOffFrom && { handedOffFrom: openOptions.handedOffFrom }),
        ...((requestedModelId || thinkingLevel) && { preferences: { modelId: requestedModelId, thinkingLevel } }),
        created: now,
        modified: now,
        messages: [],
        archived: false,
        turnPending: false,
      };
      await this.save(record);
      this.record = record;
    } else if (externalId === undefined || openOptions?.persistRecord) {
      const currentModel = this.currentModel();
      const messages = this.record.messages.map((message, index, array) => {
        if (index === array.length - 1 && message.role === 'compactionSummary' && message.harnessSwitch && !message.harnessSwitch.toModel && currentModel) {
          return {
            ...message,
            harnessSwitch: { ...message.harnessSwitch, toModel: currentModel.name || currentModel.id },
          };
        }
        return message;
      });
      const updated: ExternalSessionRecord = {
        ...this.record,
        harnessId: this.harnessId,
        harnessLabel: this.harnessLabel,
        externalId: runtime.externalId,
        pendingSeedContext: undefined,
        ...(requestedModelId !== undefined && { preferences: { ...this.record.preferences, modelId: requestedModelId } }),
        messages,
      };
      await this.save(updated);
      this.record = updated;
    }
    if (!creating && this.record.preferences) {
      await restoreExternalPreferences(runtime, this.record.preferences, signal);
    }
    this.reportDiscoveredModels();
    await this.refreshGitMeta();
    signal.throwIfAborted();
    if (this.record.archived) {
      await this.updateRecord((record) => {
        const title = runtime.title;
        signal.throwIfAborted();
        return { ...(title === undefined ? record : withHarnessTitle(record, title)), archived: false };
      });
      signal.throwIfAborted();
    }
    this.ready = true;
    this.workBinding = this.rotationFacts?.bindRuntime({
      id: this.id,
      cwd: this.workspacePath,
      token: this.workToken,
      branch: () => this.workBranch(),
      isRunning: () => this.isStreaming,
      hasPendingInput: () => this.followUps.hasWaiting,
      hasPendingChildren: () => false,
      hasStagedPosts: () => (this.record?.stagedContext?.length ?? 0) > 0,
      settledReply: () => this.settledReply(),
    });
    if (runtime.acceptsPromptContext === true && this.record.kickoff) {
      this.kickoff.restore(this.record.kickoff.starterEntryId, this.record.kickoff.startedAtMs);
    }
    await this.saveHarnessTitle({ reportStatus: false });
    signal.throwIfAborted();
    this.statusChanged(this);
  }

  private reportDiscoveredModels(): void {
    const models = this.runtime?.models?.snapshot();
    if (models?.available.length) {
      const levels = this.runtime?.thinking?.snapshot()?.available.map(({ id }) => id);
      this.reportModels?.(
        this.harnessId,
        models.available.map((model) => (model.id === models.current.id && levels && !model.availableThinkingLevels ? { ...model, availableThinkingLevels: levels } : model)),
      );
    }
  }

  abortPendingLifecycle(): void {
    if (!this.ready || this.forking) {
      this.scope.abort(new Error(CLOSED));
    }
  }

  stop(): Promise<void> {
    if (this.disposal) {
      return this.disposal;
    }
    this.disposal = this.dispose();
    return this.disposal;
  }

  private async dispose(): Promise<void> {
    this.scope.abort(new Error(CLOSED));
    this.archiveAfterReplyBy = undefined;
    this.kickoff.close();
    this.recoverFollowUps();
    this.dismissDialogs();
    await this.turn?.done;
    await this.writes;
    this.workBinding?.close();
    this.workBinding = undefined;
    try {
      try {
        await this.runtime?.dispose();
      } finally {
        await this.mcp?.dispose?.();
      }
    } finally {
      this.observers.clear();
      if (this.ready) {
        this.statusChanged(this);
      }
    }
  }

  attach(observer: ExternalObserver, send: (event: PimoteEvent) => boolean, username = 'default', onResync?: (reason?: 'compaction') => void): void {
    if (!this.isOpen) {
      throw new Error(CLOSED);
    }
    this.observers.set(observer, { send, username, onResync });
    this.publishChat();
  }

  detach(observer: ExternalObserver): void {
    if (this.observers.delete(observer) && this.isOpen) {
      this.publishChat();
    }
  }

  isAttached(observer: ExternalObserver): boolean {
    return this.observers.has(observer);
  }

  attachedUsers(): Array<string> {
    return [...new Set([...this.observers.values()].map(({ username }) => username))];
  }

  private broadcast(event: PimoteEvent): void {
    for (const [observer, { send }] of this.observers) {
      try {
        if (send(event)) {
          continue;
        }
      } catch (error) {
        console.error('[ExternalSessions] Observer failed:', error);
      }
      this.observers.delete(observer);
    }
  }

  private publish(event: ExternalSessionEvent): void {
    this.buffer.publish(this.id, event, (stamped) => this.broadcast(stamped));
  }

  pendingDialogs(): Iterable<ExtensionUiRequestEvent> {
    return Array.from(this.dialogs.values(), ({ event }) => event);
  }

  settledReply(): SettledReply | undefined {
    if (this.turn || this.dialogs.size || this.followUps.hasWaiting || this.kickoff.snapshot() || this.archiveAfterReplyBy) {
      return undefined;
    }
    return externalSettledReply(this.record?.messages);
  }

  private workBranch() {
    const record = this.record;
    const last = record?.messages.at(-1);
    const anchor = JSON.stringify([this.workspacePath, record?.created, last?.entryId, record?.messages.length ?? 0]);
    const since = Date.parse(record?.modified ?? record?.created ?? '') || Date.now();
    return { anchor, since, started: (record?.messages.length ?? 0) > 0 };
  }

  declareDone(landed: Readonly<Record<string, string>>, assessment?: GoalAssessment): void {
    if (!this.rotationFacts) {
      throw new Error('Session completion is unavailable.');
    }
    this.rotationFacts.declareRuntime(this.id, this.workToken, landed, assessment);
  }

  deliverySnapshot(): Array<PimoteEvent> {
    return this.mcp?.snapshot?.() ?? [];
  }

  answerVote(id: string, vote: QuestionVote): boolean {
    const dialog = this.dialogs.get(id);
    if (!dialog) {
      return false;
    }
    const { event } = dialog;
    let value: string | undefined;
    if ('optionIndex' in vote) {
      if (!Number.isSafeInteger(vote.optionIndex) || vote.optionIndex < 0 || vote.optionIndex >= event.options.length) {
        return false;
      }
      value = event.options[vote.optionIndex];
    } else if ('customAnswer' in vote) {
      if (!event.allowCustomAnswer || typeof vote.customAnswer !== 'string' || !vote.customAnswer.trim()) {
        return false;
      }
      value = vote.customAnswer.trim();
    } else {
      return false;
    }
    return this.answer(id, value);
  }

  answer(id: string, value: ExtensionUiResponseValue): boolean {
    const dialog = this.dialogs.get(id);
    if (!dialog) {
      return true; // Another observer may have already answered.
    }
    const { event } = dialog;
    if (value !== undefined && (typeof value !== 'string' || !value.trim() || (!event.allowCustomAnswer && !event.options.includes(value)))) {
      return false;
    }
    this.dialogs.delete(id);
    dialog.resolve(value);
    this.broadcast({ type: 'extension_ui_resolved', sessionId: this.id, requestId: id });
    this.workBinding?.input(this.dialogs.size > 0);
    this.statusChanged(this);
    return true;
  }

  private dismissDialogs(): void {
    for (const id of this.dialogs.keys()) {
      this.answer(id, undefined);
    }
  }

  private select(question: ExternalQuestion): Promise<string | undefined> {
    const turn = this.turn;
    if (!this.isOpen || turn?.phase !== 'running' || !turn.dispatched || turn.cancelRequested || question.signal?.aborted) {
      return Promise.resolve(undefined);
    }
    const { title, allowCustomAnswer, signal } = question;
    const options = Array.isArray(question.options) ? Array.from<string>(question.options) : [];
    if (
      typeof title !== 'string' ||
      !title.trim() ||
      (allowCustomAnswer !== undefined && typeof allowCustomAnswer !== 'boolean') ||
      !options.length ||
      options.some((option) => typeof option !== 'string' || !option.trim()) ||
      new Set(options).size !== options.length
    ) {
      return Promise.resolve(undefined);
    }
    const requestId = randomUUID();
    const interaction = { method: 'select', title, options };
    const event: PendingDialog['event'] = {
      type: 'extension_ui_request',
      sessionId: this.id,
      requestId,
      ...interaction,
      ...(allowCustomAnswer && { allowCustomAnswer }),
    };
    return new Promise((resolve) => {
      const dismiss = () => this.answer(requestId, undefined);
      signal?.addEventListener('abort', dismiss, { once: true });
      this.dialogs.set(requestId, {
        event,
        resolve: (value) => {
          signal?.removeEventListener('abort', dismiss);
          resolve(value);
        },
      });
      this.archiveAfterReplyBy = undefined;
      this.broadcast(event);
      this.workBinding?.input(true);
      this.statusChanged(this);
      void this.push({ reason: 'interaction', interaction });
    });
  }

  private async push(message: Pick<PushNotificationPayload, 'reason' | 'interaction' | 'lastAgentMessage'>): Promise<void> {
    if (!this.notify || !this.isOpen) {
      return;
    }
    const { name, firstMessage } = this.summary();
    try {
      await this.notify({
        ...message,
        workspaceName: this.workspacePath.split('/').filter(Boolean).at(-1) ?? 'Unknown',
        workspacePath: this.workspacePath,
        sessionId: this.id,
        sessionName: name,
        firstMessage: firstMessage?.slice(0, 100),
      });
    } catch (error) {
      console.warn('[ExternalSessions] Notification failed:', error);
    }
  }

  private fail(message: string): void {
    if (this.scope.signal.aborted) {
      return;
    }
    this.scope.abort(new Error(message));
    this.dismissDialogs();
    this.retire();
  }

  private receive(event: ExternalHarnessEvent): void {
    if (!this.isOpen) {
      return;
    }
    if (event.type === 'models_changed' || event.type === 'settings_changed') {
      this.reportDiscoveredModels();
      if (!this.changingSetting) {
        this.broadcastSettings();
      }
    } else if (event.type === 'compacted') {
      if (this.compacting) {
        if (event.summary !== undefined) {
          this.manualCompactionEventSummary = event.summary;
        }
      } else {
        void this.handleHarnessAutoCompacted(event.summary).catch((error: unknown) => {
          console.error('[ExternalSessions] Auto-compaction update failed:', error);
        });
      }
    } else if (event.type === 'context_usage') {
      this.updateContextUsage(event.used, event.size);
    } else if (event.type === 'title_changed') {
      void this.saveHarnessTitle();
    } else if (event.type === 'commands_changed') {
      const promptCommands = this.currentPromptCommands();
      this.publish({ type: 'session_prompt_commands', features: this.features(promptCommands), promptCommands });
    } else if (this.turn?.phase === 'running' && this.turn.dispatched) {
      if (event.type === 'turn_usage') {
        if (isPimoteTokenTotals(event.tokens)) {
          this.turn.tokenUsage = event.tokens;
          if (event.lifetimeCostUsd !== undefined && Number.isFinite(event.lifetimeCostUsd) && event.lifetimeCostUsd >= 0) {
            this.turn.lifetimeCostUsd = event.lifetimeCostUsd;
          }
        }
      } else {
        this.turn.transcript.emit(event);
      }
    }
  }

  private async handleHarnessAutoCompacted(summaryText?: string): Promise<void> {
    if (!this.isOpen) {
      return;
    }
    const summary = summaryText?.trim() ?? '';
    const message: PimoteAgentMessage = {
      role: 'compactionSummary',
      entryId: randomUUID(),
      content: [{ type: 'text', text: summary }],
    };
    await this.updateRecord((record) => ({
      ...record,
      messages: [...record.messages, message],
      modified: new Date().toISOString(),
    }));
    if (!this.isOpen) {
      return;
    }
    this.buffer.invalidateReplay();
    this.publish({ type: 'auto_compaction_end', result: { summary }, aborted: false, willRetry: false, meta: this.meta() });
    this.resyncObservers('compaction');
    this.statusChanged(this, false);
  }

  private resyncObservers(reason?: 'compaction'): void {
    let sharedSnapshot: ReturnType<LiveExternalSlot['sync']>['snapshot'];
    for (const [observer, attachment] of this.observers) {
      if (attachment.onResync) {
        try {
          attachment.onResync(reason);
        } catch (error) {
          console.error('[ExternalSessions] Observer resync failed:', error);
        }
        continue;
      }
      sharedSnapshot ??= this.sync().snapshot;
      if (!sharedSnapshot) {
        continue;
      }
      try {
        const resyncEvent: Extract<PimoteEvent, { type: 'full_resync' }> = { ...sharedSnapshot, type: 'full_resync', sessionId: this.id };
        if (reason) {
          resyncEvent.reason = reason;
        }
        if (!attachment.send(resyncEvent)) {
          this.observers.delete(observer);
        }
      } catch (error) {
        console.error('[ExternalSessions] Observer resync send failed:', error);
        this.observers.delete(observer);
      }
    }
  }

  async compact(customInstructions?: string): Promise<{ summary: string }> {
    const runtime = this.runtime;
    if (!this.isOpen || !runtime) {
      throw new Error(CLOSED);
    }
    if (this.archiving || this.turn || this.changingSetting || this.forking || this.staging || this.compacting) {
      throw new Error('Wait for the session to become idle before compacting.');
    }
    this.compacting = true;
    this.manualCompactionEventSummary = undefined;
    this.publish({ type: 'auto_compaction_start', reason: 'manual' });
    try {
      if (typeof runtime.compact === 'function') {
        const result = await raceSignal(runtime.compact(customInstructions), this.scope.signal);
        const summary = (result?.summary ?? this.manualCompactionEventSummary ?? '').trim();
        const compactionMessage: PimoteAgentMessage = {
          role: 'compactionSummary',
          entryId: randomUUID(),
          content: [{ type: 'text', text: summary }],
        };
        await this.updateRecord((record) => ({
          ...record,
          messages: [...record.messages, compactionMessage],
          modified: new Date().toISOString(),
        }));
        this.buffer.invalidateReplay();
        this.publish({ type: 'auto_compaction_end', result: { summary }, aborted: false, willRetry: false, meta: this.meta() });
        this.resyncObservers('compaction');
        this.statusChanged(this, false);
        return { summary };
      }

      if (!this.distillCompaction || !this.harness || !this.mcp) {
        throw new Error('Manual compaction is not available for this harness.');
      }
      const { summary } = await this.distillCompaction({
        messages: this.messages(),
        customInstructions,
        signal: this.scope.signal,
      });
      this.scope.signal.throwIfAborted();
      const currentModel = this.currentModel();
      const preservedModelId = this.record?.preferences?.modelId ?? currentModel?.id;
      const context = await this.hostContext?.(this.id, this.workspacePath);
      this.scope.signal.throwIfAborted();

      await runtime.dispose();
      this.runtime = undefined;

      const nextRuntime = await this.harness.open({
        cwd: this.workspacePath,
        externalId: undefined,
        ...(preservedModelId !== undefined && { modelId: preservedModelId }),
        seedContext: summary,
        signal: this.scope.signal,
        mcpServers: [this.mcp.server],
        ...(context?.env && { env: context.env }),
        ...(context?.instructions && { instructions: context.instructions }),
        emit: (event) => this.receive(event),
        askQuestion: (question) => this.select(question),
        onExit: (message) => this.fail(message || 'The external harness exited.'),
      });
      this.runtime = nextRuntime;
      this.scope.signal.throwIfAborted();
      if (!nextRuntime.externalId) {
        throw new Error('The harness did not return a session ID after compaction.');
      }
      this.reportDiscoveredModels();
      if (this.record?.preferences) {
        await restoreExternalPreferences(nextRuntime, this.record.preferences, this.scope.signal);
      }
      const nextModel = this.currentModel() ?? currentModel;
      const harnessSwitch: NonNullable<PimoteAgentMessage['harnessSwitch']> = {
        fromHarnessId: this.harnessId,
        toHarnessId: this.harnessId,
        toHarnessLabel: this.harnessLabel,
        freshSessionOnly: true,
      };
      if (nextModel) {
        harnessSwitch.toModel = nextModel.name || nextModel.id;
      }
      const compactionMessage: PimoteAgentMessage = {
        role: 'compactionSummary',
        entryId: randomUUID(),
        content: [{ type: 'text', text: summary }],
        harnessSwitch,
      };
      await this.updateRecord((record) => ({
        ...record,
        externalId: nextRuntime.externalId,
        messages: [...record.messages, compactionMessage],
        forkCursors: undefined,
        modified: new Date().toISOString(),
      }));
      this.buffer.invalidateReplay();
      this.publish({ type: 'auto_compaction_end', result: { summary }, aborted: false, willRetry: false, meta: this.meta() });
      this.resyncObservers('compaction');
      this.statusChanged(this, false);
      return { summary };
    } catch (error) {
      if (this.isOpen) {
        this.publish({ type: 'auto_compaction_end', result: null, aborted: true, willRetry: false, errorMessage: errorMessage(error), meta: this.meta() });
      }
      throw error;
    } finally {
      this.compacting = false;
      this.manualCompactionEventSummary = undefined;
      if (this.isOpen) {
        this.kickoff.schedule();
      }
    }
  }

  private updateContextUsage(used: number, size: number): void {
    if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(size) || size <= 0) {
      return;
    }
    const percent = (used / size) * 100;
    if (this.contextUsage?.percent === percent && this.contextUsage.contextWindow === size) {
      return;
    }
    this.contextUsage = { percent, contextWindow: size };
    this.publish({ type: 'session_context_usage', features: this.features(), contextUsage: this.contextUsage });
  }

  private promptRuntime(input: ExternalPrompt, hasImages = Boolean(input.images?.length)): ExternalHarnessSession {
    const runtime = this.runtime;
    if (!this.isOpen || !runtime) {
      throw new Error(CLOSED);
    }
    if (this.archiving || this.changingSetting || this.forking || this.compacting) {
      throw new Error('Wait for the setting change, compaction, or fork to finish.');
    }
    if (this.staging) {
      throw new Error('Wait for the staged message to finish saving.');
    }
    if (hasImages && runtime.acceptsImages !== true) {
      throw new Error('This harness does not accept image prompts.');
    }
    if (!input.text.trim() && !hasImages) {
      throw new Error('The prompt is empty.');
    }
    return runtime;
  }

  get canSteer(): boolean {
    return typeof this.runtime?.steer === 'function';
  }

  prompt(input: ExternalPrompt): Promise<void> {
    return this.startPrompt(input);
  }

  steer(input: ExternalPrompt, observer?: ExternalObserver): Promise<'started' | 'queued'> {
    const { text: message, images, clientMessageId } = input;
    const bytes = promptInputBytes({ type: 'submit_chat_message', message, images, clientMessageId });
    return this.promptAdmission.run(async () => {
      if (observer) {
        this.assertObserver(observer);
      }
      const runtime = this.promptRuntime(input);
      if (typeof runtime.steer !== 'function') {
        throw new Error('This harness does not support steering.');
      }
      const textBytes = Buffer.byteLength(message);
      const prepared = await prepareImageInputs(images, MAX_CHAT_CONTENT_BYTES - textBytes);
      if (observer) {
        this.assertObserver(observer);
      }
      this.promptRuntime(input);
      const turn = await this.waitTurnForSteer();
      if (turn) {
        await this.steerActiveTurn(turn, runtime, input, prepared);
        return 'queued';
      }
      const refs = prepared.blocks.flatMap((block) => (block.type === 'image' && block.image.url ? [block.image.url] : []));
      await this.startPrompt({ ...input, images: refs }, { prepared });
      return 'started';
    }, bytes);
  }

  async stageContext(input: ExternalPrompt, observer: ExternalObserver, username: string): Promise<void> {
    await this.stageOrStart(input, observer, username, 'stage');
  }

  submitChat(input: ExternalPrompt, observer: ExternalObserver, username: string): Promise<'started' | 'queued'> {
    return this.stageOrStart(input, observer, username, 'send');
  }

  holdKickoff(held: boolean): void {
    this.kickoff.hold(held);
  }

  setTyping(username: string, typing: boolean): void {
    this.kickoff.setTyping(username, typing);
  }

  runKickoff(observer: ExternalObserver): Promise<void> {
    return this.kickoff.runNow(() => this.assertObserver(observer));
  }

  messages(): ReadonlyArray<PimoteAgentMessage> {
    return this.transcriptState().messages;
  }

  private assertObserver(observer: ExternalObserver): void {
    if (!this.isAttached(observer) || !this.isOpen) {
      throw new Error('Open the session before submitting a message.');
    }
  }

  private async stageOrStart(input: ExternalPrompt, observer: ExternalObserver, username: string, action: 'stage' | 'send'): Promise<'started' | 'queued'> {
    const { text: message, images, clientMessageId } = input;
    const bytes = promptInputBytes({ type: 'submit_chat_message', message, images, clientMessageId });
    return this.promptAdmission.run(async () => {
      this.assertObserver(observer);
      const runtime = this.promptRuntime(input);
      const slash = message.trimStart().startsWith('/');
      const canSteer = typeof runtime.steer === 'function';
      if (action === 'stage') {
        if (runtime.acceptsPromptContext !== true || slash) {
          throw new Error('This message cannot be staged as context.');
        }
        if (this.turn || this.followUps.hasWaiting) {
          throw new Error('Wait for the current turn to finish before staging context.');
        }
      } else {
        if (runtime.acceptsPromptContext !== true && !canSteer) {
          throw new Error('This message cannot be staged as context.');
        }
        if (this.turn) {
          if (!canSteer) {
            throw new Error('Wait for the current turn to finish before staging context.');
          }
          const textBytes = Buffer.byteLength(message);
          const prepared = await prepareImageInputs(images, MAX_CHAT_CONTENT_BYTES - textBytes);
          this.assertObserver(observer);
          this.promptRuntime(input);
          const turn = await this.waitTurnForSteer();
          if (turn) {
            await this.steerActiveTurn(turn, runtime, { ...input, username }, prepared);
            return 'queued';
          }
          const refs = prepared.blocks.flatMap((block) => (block.type === 'image' && block.image.url ? [block.image.url] : []));
          await this.startPrompt({ ...input, images: refs, username }, { prepared });
          return 'started';
        }
        if (this.followUps.hasWaiting) {
          throw new Error('Wait for the current turn to finish before staging context.');
        }
        if (slash || runtime.acceptsPromptContext !== true) {
          await this.startPrompt({ ...input, username });
          return 'started';
        }
      }
      const hasStarter = this.kickoff.starterId !== undefined;
      const shared = this.chatSnapshot().participants.length > 1;
      const doneFact = this.rotationFacts?.get(this.id);
      const archiveAfterReply =
        action === 'send' &&
        !hasStarter &&
        !this.record?.stagedContext?.length &&
        !!input.archiveAfterReplyRevision &&
        doneFact?.phase === 'done' &&
        doneFact.revision === input.archiveAfterReplyRevision;
      if (action === 'send' && !hasStarter && !shared) {
        this.archiveAfterReplyBy = archiveAfterReply ? username : undefined;
        try {
          await this.startPrompt({ ...input, username });
        } catch (error) {
          this.archiveAfterReplyBy = undefined;
          throw error;
        }
        return 'started';
      }
      this.archiveAfterReplyBy = undefined;
      this.staging = true;
      try {
        await this.saveChatPost(input, observer, username, action === 'send' && !hasStarter, hasStarter, archiveAfterReply ? username : undefined);
        return 'queued';
      } finally {
        this.staging = false;
        this.kickoff.schedule();
      }
    }, bytes);
  }

  private async saveChatPost(
    input: ExternalPrompt,
    observer: ExternalObserver,
    username: string,
    starter: boolean,
    hasStarter: boolean,
    archiveAfterReplyBy?: string,
  ): Promise<void> {
    const textBytes = Buffer.byteLength(input.text);
    const { payloads, blocks } = await prepareImageInputs(input.images, MAX_CHAT_CONTENT_BYTES - textBytes);
    this.assertObserver(observer);
    const entryId = randomUUID();
    const user = userMessage({ ...input, username }, blocks, entryId);
    user.submissionId = entryId;
    const entry = { entryId, bytes: textBytes + imageBytes(payloads) };
    const now = Date.now();
    const kickoff = starter ? { starterEntryId: entryId, startedAtMs: now } : this.record?.kickoff;
    await this.updateRecord((record) => ({
      ...record,
      kickoff,
      stagedContext: addStagedPost(record.stagedContext ?? [], entry, !starter && !hasStarter),
      messages: [...record.messages, user],
      modified: new Date(now).toISOString(),
    }));
    this.publishUserMessage(user, input.clientMessageId);
    this.noteParticipation(username, entryId);
    this.workBinding?.pending(true);
    this.statusChanged(this);
    if (starter) {
      this.kickoff.start(entryId, input.text, now, archiveAfterReplyBy);
    } else if (hasStarter) {
      this.kickoff.contribute(input.text);
    }
  }

  private async launchKickoff(starterId: string, archiveAfterReplyBy?: string): Promise<void> {
    const record = this.savedRecord();
    const kickoff = record.kickoff;
    const user = record.messages.find((message) => message.entryId === starterId);
    if (!kickoff || kickoff.starterEntryId !== starterId || !user) {
      throw new Error('The staged turn is unavailable.');
    }
    this.staging = true;
    let prompt: ExternalPromptContext;
    let context: ReadonlyArray<ExternalPromptContext> | undefined;
    try {
      prompt = await stagedPrompt(user);
      context = await readStagedContext(record, starterId);
    } finally {
      this.staging = false;
    }
    this.archiveAfterReplyBy = !context?.length ? archiveAfterReplyBy : undefined;
    try {
      await this.startPrompt({ text: prompt.text, username: prompt.username }, { kickoff: { kickoff, user, images: prompt.images, context, staged: record.stagedContext } });
    } catch (error) {
      this.archiveAfterReplyBy = undefined;
      throw error;
    }
  }

  receiveSessionMessage(sender: SessionMessageDetails, message: string): Promise<'started' | 'queued'> {
    const input: ExternalPrompt = { text: message, sender };
    if (this.canSteer) {
      return this.steerSessionMessage(input);
    }
    return this.admitFollowUp(input, sender.sessionName ?? sender.sessionId);
  }

  private steerSessionMessage(input: ExternalPrompt): Promise<'started' | 'queued'> {
    const bytes = promptInputBytes({ type: 'steer', message: input.text });
    return this.promptAdmission.run(async () => {
      const runtime = this.promptRuntime(input);
      if (typeof runtime.steer !== 'function') {
        throw new Error('This harness does not support steering.');
      }
      const turn = await this.waitTurnForSteer();
      if (turn) {
        await this.steerActiveTurn(turn, runtime, input, { blocks: [] });
        return 'queued';
      }
      await this.startPrompt(input, { prepared: { blocks: [] } });
      return 'started';
    }, bytes);
  }

  private async waitTurnForSteer(): Promise<ActiveTurn | undefined> {
    while (this.turn) {
      const turn = this.turn;
      if (turn.cancelRequested) {
        throw new Error('The turn stopped before it could accept the message.');
      }
      if (turn.phase === 'running' && turn.dispatched) {
        return turn;
      }
      if (turn.phase === 'settling') {
        await raceSignal(turn.done ?? Promise.resolve(), this.scope.signal);
        continue;
      }
      await raceSignal(turn.ready, this.scope.signal);
    }
    return undefined;
  }

  private async steerActiveTurn(turn: ActiveTurn, runtime: ExternalHarnessSession, input: ExternalPrompt, prepared: PreparedImages): Promise<void> {
    if (typeof runtime.steer !== 'function') {
      throw new Error('This harness does not support steering.');
    }
    const text = input.sender ? sessionMessageHeader(input.sender.sessionId, input.sender.sessionName) + input.text : input.text;
    await raceSignal(runtime.steer(text, prepared.payloads), this.scope.signal);
    const user = userMessage(input, prepared.blocks);
    if (this.turn === turn && turn.phase === 'running') {
      turn.transcript.appendUserMessage(user, input.clientMessageId);
    } else {
      await this.updateRecord((record) => ({
        ...record,
        messages: [...record.messages, user],
        modified: new Date().toISOString(),
      }));
      this.publishUserMessage(user, input.clientMessageId);
    }
    this.archiveAfterReplyBy = undefined;
    this.workBinding?.userInput();
    if (user.role === 'user') {
      this.noteParticipation(user.username, user.entryId);
      if (user.username) {
        void this.rotation?.dispatch?.(this.id, [user.username]).catch((error: unknown) => console.warn('[rotation] dispatch failed', error));
      }
    }
    this.statusChanged(this);
  }

  followUp(input: ExternalPrompt, observer: ExternalObserver, username: string): Promise<'started' | 'queued'> {
    return this.admitFollowUp(input, username, observer);
  }

  private async admitFollowUp(input: ExternalPrompt, username: string, observer?: ExternalObserver): Promise<'started' | 'queued'> {
    const { text: message, images, clientMessageId } = input;
    const bytes = promptInputBytes({ type: 'submit_chat_message', message, images, clientMessageId });
    const epoch = this.queueEpoch;
    return this.promptAdmission.run(async () => {
      this.promptRuntime(input);
      const textBytes = Buffer.byteLength(message);
      const prepared = await prepareImageInputs(images, MAX_CHAT_CONTENT_BYTES - textBytes);
      this.promptRuntime(input);
      if (observer && !this.isAttached(observer)) {
        throw new Error('Open the session before sending a follow-up.');
      }
      if (epoch !== this.queueEpoch || this.turn?.cancelRequested) {
        throw new Error('The turn stopped before it could accept the follow-up.');
      }
      const refs = prepared.blocks.flatMap((block) => (block.type === 'image' && block.image.url ? [block.image.url] : []));
      const prompt = { ...input, images: refs, username };
      if (!this.turn && !this.followUps.hasWaiting) {
        await this.startPrompt(prompt, { prepared });
        return 'started';
      }
      this.archiveAfterReplyBy = undefined;
      this.followUps.add({
        clientId: observer?.clientId,
        bytes: textBytes + imageBytes(prepared.payloads),
        input: { prompt, images: prepared },
        display: { submissionId: randomUUID(), username, message, delivery: 'followUp', images: refs.length ? refs : undefined },
      });
      this.workBinding?.userInput();
      this.publishChat();
      return 'queued';
    }, bytes);
  }

  recallFollowUp(submissionId: string, username: string): void {
    this.followUps.recall(submissionId, username);
    this.publishChat();
  }

  restoreFollowUpDraft(observer: ExternalObserver): void {
    const attachment = this.observers.get(observer);
    if (attachment) {
      this.followUps.deliverDraft(observer.clientId, (draft) => attachment.send({ type: 'queued_drafts_restored', sessionId: this.id, ...draft }));
    }
  }

  private chatSnapshot(): SessionChatSnapshot {
    const typingUsers = this.kickoff.typingUsers();
    return {
      ...this.followUps.snapshot(),
      participants: [...new Set([...this.observers.values()].map(({ username }) => username))].sort(),
      ...(typingUsers.length && { typingUsers }),
      kickoff: this.kickoff.snapshot(),
    };
  }

  private noteParticipation(username: string | undefined, entryId: string | undefined): void {
    if (!username || !entryId || !this.recordParticipation) {
      return;
    }
    void this.recordParticipation(username, this.id, entryId).catch((error: unknown) => console.warn('[ExternalSessions] Could not record participation:', error));
  }

  private publishChat(): void {
    if (!this.isOpen) {
      return;
    }
    const chat = this.chatSnapshot();
    const encoded = JSON.stringify(chat);
    if (encoded !== this.lastPublishedChat) {
      this.lastPublishedChat = encoded;
      this.publish({ type: 'session_chat', chat });
    }
  }

  private recoverFollowUps(caller?: ExternalObserver, first?: FollowUp<PreparedFollowUp>): AbortResponseData {
    this.queueEpoch++;
    const wasWaiting = this.followUps.hasWaiting;
    this.followUps.recoverWaiting(first);
    if (wasWaiting) {
      this.publishChat();
    }
    for (const observer of this.observers.keys()) {
      if (observer.clientId !== caller?.clientId) {
        this.restoreFollowUpDraft(observer);
      }
    }
    return caller ? this.followUps.takeDraft(caller.clientId) : { steering: [], followUp: [] };
  }

  private async startNextFollowUp(next: FollowUp<PreparedFollowUp>): Promise<void> {
    const admission = this.startPrompt(next.input.prompt, { prepared: next.input.images, followUp: next });
    this.publishChat();
    try {
      await admission;
    } catch (error) {
      this.publish({ type: 'agent_end', error: errorMessage(error) });
      this.settleTurn(false);
    }
  }

  private async startPrompt(input: ExternalPrompt, options: PromptAdmissionOptions = {}): Promise<void> {
    const runtime = this.promptRuntime(input, options.kickoff ? Boolean(options.kickoff.images?.length) : undefined);
    if (this.turn) {
      throw new Error('An external turn is already in progress.');
    }
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const turn: ActiveTurn = {
      transcript: new ExternalTurnTranscript((event) => this.publish(event), runtime.acceptsForkCursor === true),
      ready,
      resolveReady,
      phase: 'admitting',
      cancelRequested: false,
      dispatched: false,
    };
    this.turn = turn;
    const admission = this.admitTurn(turn, input, options);
    const text = input.sender ? sessionMessageHeader(input.sender.sessionId, input.sender.sessionName) + input.text : input.text;
    turn.done = this.runTurn(turn, runtime, text, admission);
    try {
      await admission;
    } catch (error) {
      this.recoverFollowUps(undefined, options.followUp);
      this.kickoff.schedule();
      throw error;
    }
  }

  private async prepareTurn(input: ExternalPrompt, prepared?: PreparedImages): Promise<AdmittedContext> {
    const record = this.savedRecord();
    const usesStaged = !input.sender && this.runtime?.acceptsPromptContext === true && !record.kickoff && !input.text.trimStart().startsWith('/');
    const staged = usesStaged ? record.stagedContext : undefined;
    const { payloads, blocks } = prepared ?? (await prepareImageInputs(input.images));
    if (staged?.length && Buffer.byteLength(input.text) + imageBytes(payloads) > MAX_CHAT_CONTENT_BYTES) {
      throw new Error('Chat message is too large to send with staged context.');
    }
    const context = staged?.length ? await readStagedContext(record) : undefined;
    return { user: userMessage(input, blocks), images: payloads, context, staged };
  }

  private async admitTurn(turn: ActiveTurn, input: ExternalPrompt, options: PromptAdmissionOptions): Promise<AdmittedContext> {
    const admitted = options.kickoff ?? (await this.prepareTurn(input, options.prepared));
    this.scope.signal.throwIfAborted();
    await this.updateRecord((record) => ({
      ...record,
      messages: options.kickoff ? record.messages : [...record.messages, admitted.user],
      turnPending: true,
      modified: new Date().toISOString(),
    }));
    turn.phase = 'running';
    this.workBinding?.started();
    this.publish({ type: 'agent_start' });
    if (!options.kickoff) {
      this.publishUserMessage(admitted.user, input.clientMessageId);
      if (admitted.user.role === 'user') {
        this.noteParticipation(admitted.user.username, admitted.user.entryId);
      }
    }
    this.statusChanged(this);
    return admitted;
  }

  private publishUserMessage(message: PimoteAgentMessage, clientMessageId?: string): void {
    this.publish({ type: 'message_start', role: message.role, clientMessageId });
    this.publish({ type: 'message_end', message, clientMessageId });
  }

  private async runTurn(turn: ActiveTurn, runtime: ExternalHarnessSession, text: string, admission: Promise<AdmittedContext>): Promise<void> {
    let admitted: AdmittedContext;
    try {
      admitted = await admission;
    } catch {
      turn.resolveReady();
      this.turn = undefined;
      return;
    }
    const result = await this.executeTurn(turn, runtime, text, admitted);
    turn.phase = 'settling';
    this.dismissDialogs();
    turn.transcript.finish(result, turn.tokenUsage);
    let error = 'message' in result ? result.message : undefined;
    const previousUsage = this.record?.tokenUsage;
    try {
      await this.updateRecord((record) => {
        const forkCursors = turn.transcript.forkCursors.size ? { ...record.forkCursors, ...Object.fromEntries(turn.transcript.forkCursors) } : record.forkCursors;
        const next: ExternalSessionRecord = {
          ...record,
          messages: [...record.messages, ...turn.transcript.messages],
          tokenUsage: accumulateTokenUsage(record.tokenUsage, turn.tokenUsage),
          lifetimeCostUsd: turn.lifetimeCostUsd ?? record.lifetimeCostUsd,
          turnPending: false,
          modified: new Date().toISOString(),
        };
        if (forkCursors) {
          next.forkCursors = forkCursors;
        }
        return next;
      });
      if (previousUsage !== this.record?.tokenUsage) {
        this.publish({ type: 'session_meta_updated', meta: this.meta() });
        if (!previousUsage) {
          this.broadcastSettings();
        }
      }
      if (turn.dispatched) {
        await this.captureTurnHistory(admitted.user, turn.transcript.messages);
      }
    } catch (error_) {
      error = `Could not save the external turn: ${errorMessage(error_)}`;
      console.error('[ExternalSessions]', error);
      this.fail(error);
    }
    this.turn = undefined;
    if (!turn.dispatched && admitted.kickoff && this.isOpen) {
      this.kickoff.restore(admitted.kickoff.starterEntryId, admitted.kickoff.startedAtMs);
    }
    this.publish({ type: 'agent_end', error });
    const next = this.isOpen && result.type === 'completed' && !error ? this.followUps.take() : undefined;
    if (next) {
      void this.startNextFollowUp(next);
      return;
    }
    if (result.type !== 'completed' || error) {
      this.recoverFollowUps();
    }
    const lastReply = [...turn.transcript.messages].reverse().find((message) => message.role === 'assistant');
    const lastText = lastReply?.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('')
      .slice(0, 200);
    this.settleTurn(result.type === 'cancelled' || turn.cancelRequested, lastText || undefined);
  }

  private settleTurn(aborted: boolean, lastAgentMessage?: string): void {
    this.needsAttention = !aborted;
    const archiveBy = !aborted && !this.followUps.hasWaiting && !this.kickoff.snapshot() ? this.archiveAfterReplyBy : undefined;
    this.archiveAfterReplyBy = undefined;
    this.workBinding?.settled(aborted);
    this.publish({ type: 'agent_settled', aborted, meta: this.meta() });
    this.statusChanged(this);
    if (archiveBy && this.onArchiveAfterReply) {
      void this.onArchiveAfterReply(archiveBy, this.id, this.workspacePath).catch((error: unknown) => console.warn('[ExternalSessions] archiveAfterReply failed:', error));
    } else if (!aborted) {
      void this.push({ reason: 'idle', lastAgentMessage });
    }
    this.kickoff.schedule();
  }

  private async executeTurn(turn: ActiveTurn, runtime: ExternalHarnessSession, text: string, admitted: AdmittedContext): Promise<TurnResult> {
    const signal = this.scope.signal;
    try {
      signal.throwIfAborted();
      if (!turn.cancelRequested && this.changeHistory) {
        await this.changeHistory.recorder.ensureBaseline(this.id, this.workspacePath, this.changeHistory.recordPath);
        signal.throwIfAborted();
      }
      if (turn.cancelRequested) {
        return { type: 'cancelled' };
      }
      if (admitted.staged?.length) {
        await this.updateRecord((record) => ({ ...record, stagedContext: undefined, kickoff: admitted.kickoff ? undefined : record.kickoff }));
        this.workBinding?.pending(false);
        if (turn.cancelRequested || signal.aborted) {
          await this.updateRecord((record) => ({ ...record, stagedContext: admitted.staged, kickoff: admitted.kickoff ?? record.kickoff }));
          this.workBinding?.pending(true);
          signal.throwIfAborted();
          return { type: 'cancelled' };
        }
      }
      turn.dispatched = true;
      const pending = runtime.prompt(text, admitted.images, admitted.context);
      turn.resolveReady();
      const users = new Set(admitted.context?.map(({ username }) => username));
      if (admitted.user.role === 'user' && admitted.user.username) {
        users.add(admitted.user.username);
      }
      if (users.size) {
        void this.rotation?.dispatch?.(this.id, [...users]).catch((error: unknown) => console.warn('[rotation] dispatch failed', error));
      }
      const outcome = await raceSignal(pending, signal);
      if (turn.cancel) {
        await turn.cancel.catch(() => undefined);
      }
      signal.throwIfAborted();
      return turnResult(outcome);
    } catch (error) {
      if (turn.cancel) {
        await turn.cancel.catch(() => undefined);
      }
      if (signal.aborted) {
        return { type: 'interrupted', message: errorMessage(signal.reason) };
      }
      return { type: 'failed', message: errorMessage(error) };
    } finally {
      turn.resolveReady();
    }
  }

  async cancel(observer?: ExternalObserver): Promise<{ drafts: AbortResponseData; error?: string }> {
    const drafts = this.recoverFollowUps(observer);
    const turn = this.turn;
    const runtime = this.runtime;
    if (!turn || turn.phase === 'settling' || !runtime || !this.isOpen) {
      return { drafts };
    }
    turn.cancelRequested = true;
    if (turn.dispatched && !turn.cancel) {
      turn.cancel = raceSignal(
        Promise.resolve().then(() => runtime.cancel()),
        this.scope.signal,
      );
    }
    this.dismissDialogs();
    try {
      await turn.cancel;
      return { drafts };
    } catch (error) {
      return { drafts, error: errorMessage(error) };
    }
  }

  private async captureTurnHistory(user: PimoteAgentMessage | undefined, replies: ReadonlyArray<PimoteAgentMessage>): Promise<void> {
    const history = this.changeHistory;
    if (!history) {
      return;
    }
    const source = linearTurnSource(this.id, user, replies);
    if (source) {
      await history.recorder.capture(this.id, source, { cwd: this.workspacePath, sessionFilePath: history.recordPath });
    }
    await this.refreshGitMeta();
  }

  async refreshObservedGit(): Promise<void> {
    if (this.isObserved && (await this.refreshGitMeta()) && this.isObserved) {
      this.statusChanged(this, false);
    }
  }

  private refreshGitMeta(): Promise<boolean> {
    const recorder = this.changeHistory?.recorder;
    if (!recorder || this.scope.signal.aborted) {
      return Promise.resolve(false);
    }
    return (this.gitRefresh ??= this.updateGitMeta(recorder).finally(() => {
      this.gitRefresh = undefined;
    }));
  }

  private async updateGitMeta(recorder: SessionChangeRecorder): Promise<boolean> {
    const signal = this.scope.signal;
    let git: Pick<SessionMeta, 'gitBranch' | 'gitScope'>;
    try {
      const gitScope = await recorder.getGitScope(this.workspacePath);
      if (signal.aborted) {
        return false;
      }
      const gitBranch = gitScope === 'checkout' ? await getGitBranch(this.workspacePath) : null;
      git = { gitScope, gitBranch };
    } catch {
      git = { gitScope: 'unavailable', gitBranch: null };
    }
    if (signal.aborted || (git.gitScope === this.git?.gitScope && git.gitBranch === this.git?.gitBranch)) {
      return false;
    }
    this.git = git;
    return true;
  }

  meta(): SessionMeta {
    return {
      gitBranch: null,
      ...this.git,
      contextUsage: this.contextUsage,
      tokenUsage: this.record?.tokenUsage,
      lifetimeCostUsd: this.record?.lifetimeCostUsd,
      ...(this.record?.handedOffFrom && { handedOffFrom: this.record.handedOffFrom }),
    };
  }

  private modelInfo({ id, name }: ExternalModel): NonNullable<SessionState['model']> {
    return { provider: this.harnessLabel, id, name };
  }

  private currentModel(): SessionState['model'] {
    const selection = this.runtime?.models?.snapshot();
    return selection?.available.length ? this.modelInfo(selection.current) : null;
  }

  availableModels(): Array<NonNullable<SessionState['model']>> {
    return this.runtime?.models?.snapshot()?.available.map((model) => this.modelInfo(model)) ?? [];
  }

  async completeFileRefs(prefix: string): Promise<Array<AutocompleteResponseItem>> {
    if (!this.isOpen || this.runtime?.acceptsFileReferences !== true) {
      throw new Error('This session does not offer file references.');
    }
    return (await completeFileRefs({ prefix, cwd: this.workspacePath })).items;
  }

  async selectModel(provider: string, modelId: string): Promise<SessionState['model']> {
    if (provider !== this.harnessLabel) {
      throw new Error('The harness does not offer that model.');
    }
    await this.changeSelection('modelId', modelId);
    return this.currentModel();
  }

  async selectThinkingLevel(level: string): Promise<string> {
    await this.changeSelection('thinkingLevel', level);
    return this.runtime?.thinking?.snapshot()?.current.id ?? 'off';
  }

  async cycleThinkingLevel(): Promise<string> {
    const selection = this.runtime?.thinking?.snapshot();
    const choices = selection?.available ?? [];
    const current = choices.findIndex(({ id }) => id === selection?.current.id);
    const next = choices[(current + 1) % choices.length];
    if (!next) {
      throw new Error('This harness does not offer thinking levels.');
    }
    return this.selectThinkingLevel(next.id);
  }

  private async changeSelection(preference: keyof ExternalSessionPreferences, id: string): Promise<void> {
    if (!this.isOpen) {
      throw new Error(CLOSED);
    }
    const setting = preference === 'modelId' ? this.runtime?.models : this.runtime?.thinking;
    const name = preference === 'modelId' ? 'model' : 'thinking level';
    if (!setting?.snapshot()?.available.some((choice) => choice.id === id)) {
      throw new Error(`The harness does not offer that ${name}.`);
    }
    if (this.archiving || this.turn || this.changingSetting || this.forking || this.staging || this.compacting) {
      throw new Error('Wait for the current session operation to finish.');
    }
    this.changingSetting = true;
    try {
      await raceSignal(setting.select(id), this.scope.signal);
      if (setting.snapshot()?.current.id === id) {
        await this.updateRecord((record) => (record.preferences?.[preference] === id ? record : { ...record, preferences: { ...record.preferences, [preference]: id } }));
      }
    } finally {
      this.changingSetting = false;
      if (this.isOpen) {
        this.broadcastSettings();
        this.kickoff.schedule();
      }
    }
  }

  private currentPromptCommands() {
    return this.runtime?.promptCommands?.map(({ name, description, argumentHint }) => ({ name, description, argumentHint })) ?? [];
  }

  private features(promptCommands = this.runtime?.promptCommands): ReadonlyArray<SessionFeature> {
    const features = [...EXTERNAL_BASE_FEATURES];
    if (this.currentModel()) {
      features.push('modelSelection');
    }
    if (this.runtime?.thinking?.snapshot()?.available.length) {
      features.push('thinkingLevel');
    }
    if (this.runtime?.acceptsImages === true) {
      features.push('imageInput');
    }
    if (this.runtime?.readsFolderInstructions === true) {
      features.push('folderInstructions');
    }
    if (this.runtime?.acceptsFileReferences === true) {
      features.push('fileReferences');
    }
    if (this.runtime?.acceptsPromptContext === true) {
      features.push('stageContext', 'sharedChat', 'chatTyping');
      if (this.recapAvailable?.()) {
        features.push('recap');
      }
    }
    if (this.contextUsage) {
      features.push('contextUsage');
    }
    if (this.record?.tokenUsage) {
      features.push('usage');
    }
    if (this.git?.gitScope === 'checkout' || this.git?.gitScope === 'detached' || this.git?.gitScope === 'hub') {
      features.push('changeHistory');
    }
    if (promptCommands?.length) {
      features.push('promptCommands');
    }
    if (typeof this.runtime?.forkConversation === 'function') {
      features.push('forkConversation');
    }
    if (typeof this.runtime?.steer === 'function') {
      features.push('promptWhileRunning');
    }
    if (this.canDelete) {
      features.push('delete');
    }
    if (this.hasConversationTree?.(this.id)) {
      features.push('treeNavigation');
    }
    return features;
  }

  private settings(
    promptCommands = this.runtime?.promptCommands,
  ): Pick<SessionState, 'features' | 'model' | 'thinkingLevel' | 'availableThinkingLevels' | 'autoCompactionEnabled'> {
    const thinking = this.runtime?.thinking?.snapshot();
    return {
      features: this.features(promptCommands),
      model: this.currentModel(),
      thinkingLevel: thinking?.current.id ?? 'off',
      availableThinkingLevels: thinking?.available.map(({ id }) => id) ?? [],
      autoCompactionEnabled: false,
    };
  }

  private broadcastSettings(): void {
    this.broadcast({ type: 'session_settings_changed', sessionId: this.id, ...this.settings() });
  }

  async forkConversation(id: string, entryId: string): Promise<ExternalSessionRecord> {
    const runtime = this.runtime;
    if (!this.isOpen || !runtime) {
      throw new Error(CLOSED);
    }
    if (!runtime.forkConversation) {
      throw new Error('This harness cannot fork the conversation.');
    }
    if (this.turn || this.changingSetting || this.forking || this.staging || this.compacting) {
      throw new Error('Wait for the session to become idle before forking.');
    }
    const record = this.savedRecord();
    const index = record.messages.findIndex((message) => message.entryId === entryId);
    const target = index >= 0 ? record.messages[index] : undefined;
    if (target?.role !== 'assistant' || target.aborted || target.errorMessage) {
      throw new Error('Only an assistant message can fork this conversation.');
    }
    const isTip = index === record.messages.length - 1;
    const cursor = record.forkCursors?.[entryId];
    if (!isTip && (!runtime.acceptsForkCursor || !cursor)) {
      throw new Error('Only the final assistant message can fork this conversation.');
    }
    this.forking = true;
    try {
      const externalId = await raceSignal(runtime.forkConversation(isTip ? undefined : cursor), this.scope.signal);
      if (typeof externalId !== 'string' || !externalId.trim() || externalId === record.externalId) {
        throw new Error('The harness did not return a distinct fork ID.');
      }
      const now = new Date().toISOString();
      const staged = new Set(record.stagedContext?.map(({ entryId: stagedId }) => stagedId));
      const messages = record.messages.slice(0, index + 1).filter(({ entryId: messageId }) => !messageId || !staged.has(messageId));
      const keptEntryIds = new Set(messages.flatMap(({ entryId: messageId }) => (messageId ? [messageId] : [])));
      const keptCursors = record.forkCursors ? Object.fromEntries(Object.entries(record.forkCursors).filter(([messageId]) => keptEntryIds.has(messageId))) : undefined;
      return {
        ...record,
        id,
        externalId,
        name: undefined,
        created: now,
        modified: now,
        messages,
        forkCursors: keptCursors && Object.keys(keptCursors).length ? keptCursors : undefined,
        stagedContext: undefined,
        kickoff: undefined,
      };
    } finally {
      this.forking = false;
      this.kickoff.schedule();
    }
  }

  async rename(name: string): Promise<void> {
    if (!this.isOpen) {
      throw new Error(CLOSED);
    }
    await this.updateRecord((record) => ({ ...record, name }));
  }

  restoreArchive(): Promise<void> {
    return this.updateRecord((record) => (record.archived ? record : { ...record, archived: true }));
  }

  private async saveHarnessTitle({ reportStatus = true } = {}): Promise<void> {
    const reported = this.runtime?.title;
    if (reported === undefined) {
      return;
    }
    try {
      await this.updateRecord((record) => withHarnessTitle(record, reported));
      if (reportStatus && this.isOpen) {
        this.statusChanged(this, false);
      }
    } catch (error) {
      console.warn('[ExternalSessions] Could not save the harness title:', error);
    }
  }

  private updateRecord(update: (record: ExternalSessionRecord) => ExternalSessionRecord): Promise<void> {
    const write = this.writes.then(async () => {
      const previous = this.savedRecord();
      const record = update(previous);
      if (record !== previous) {
        await this.save(record);
        this.record = record;
      }
    });
    this.writes = write.catch(() => undefined);
    return write;
  }

  private savedRecord(): ExternalSessionRecord {
    if (!this.record) {
      throw new Error('External session is not saved.');
    }
    return this.record;
  }

  markViewed(): void {
    if (this.needsAttention) {
      this.needsAttention = false;
      this.statusChanged(this, false);
    }
  }

  workspaceActivity(): WorkspaceLiveSession | null {
    return this.isOpen ? { status: this.isStreaming ? 'working' : 'idle', needsAttention: this.needsAttention } : null;
  }

  summary(): SessionInfo {
    return summary(this.savedRecord(), this.workspaceActivity()?.status ?? null, this.isOpen ? this.features() : EXTERNAL_BASE_FEATURES);
  }

  get isStreaming(): boolean {
    return this.turn !== undefined && this.turn.phase !== 'admitting';
  }

  private transcriptState() {
    const record = this.savedRecord();
    const transcript = this.isStreaming ? this.turn?.transcript : undefined;
    // While the turn settles, the durable write and the live projection can overlap.
    const messages = transcript && record.turnPending ? [...record.messages, ...transcript.messages] : [...record.messages];
    return { record, transcript, messages };
  }

  get history() {
    return externalTranscriptHistory(this.transcriptState().messages);
  }

  sync(after?: number, replayId?: string, attachment?: TranscriptAttachment): SessionSurfaceSync {
    const { record, transcript, messages } = this.transcriptState();
    const promptCommands = this.currentPromptCommands();
    const state: SessionState = {
      harnessId: this.harnessId,
      harnessLabel: this.harnessLabel,
      sessionId: this.id,
      sessionFile: undefined,
      cwd: this.workspacePath,
      sessionName: record.name ?? record.harnessTitle,
      contextUsage: this.contextUsage,
      tokenUsage: record.tokenUsage,
      ...this.settings(promptCommands),
      promptCommands,
      isStreaming: this.isStreaming,
      isCompacting: this.compacting,
      messageCount: messages.length,
    };
    const cursor = this.buffer.currentCursor;
    const currentReplayId = this.buffer.replayId;
    const events = after === undefined || this.isStreaming ? null : this.buffer.replayFor(after, replayId);
    if (events !== null) {
      return { cursor, replayId: currentReplayId, state, events };
    }
    const snapshot = {
      cursor,
      replayId: currentReplayId,
      state,
      messages,
      chat: this.chatSnapshot(),
      streamingMessage: transcript?.streamingMessage,
      runningToolCallIds: transcript?.runningToolCallIds,
    };
    const sync = { cursor, replayId: currentReplayId, state, snapshot };
    return attachment ? externalTranscriptSync(sync, attachment) : sync;
  }
}

interface ExternalSessionOperation {
  completion: Promise<void>;
  openingFolder?: string;
}

function containsFolder(base: string, workspacePath: string): boolean {
  const folder = resolve(workspacePath);
  return folder === base || folder.startsWith(base.endsWith(sep) ? base : base + sep);
}

export class ExternalSessions {
  private readonly records = new Map<string, ExternalSessionRecord>();
  private readonly slots = new Map<string, LiveExternalSlot>();
  private readonly operations = new Map<string, ExternalSessionOperation>();
  private shutdownTask?: Promise<void>;
  private refreshingGit = false;

  private constructor(
    private readonly storage: ExternalSessionStorage,
    private readonly options: ExternalSessionsOptions,
  ) {}

  static async load(options: ExternalSessionsOptions): Promise<ExternalSessions> {
    const storage = new ExternalSessionStorage(options.directory);
    const sessions = new ExternalSessions(storage, options);
    for (const record of await storage.list()) {
      sessions.records.set(record.id, record);
    }
    return sessions;
  }

  has(id: string): boolean {
    return this.records.has(id);
  }

  getRecord(id: string): ExternalSessionRecord | undefined {
    const record = this.records.get(id);
    return record ? { ...record, messages: [...record.messages] } : undefined;
  }

  savedTranscript(id: string): ReadonlyArray<PimoteAgentMessage> | undefined {
    return this.records.get(id)?.messages;
  }

  summaries(): Array<SessionInfo> {
    return Array.from(this.records.values(), (record) => this.summaryFor(record));
  }

  getSummary(id: string): SessionInfo | undefined {
    const record = this.records.get(id);
    return record && this.summaryFor(record);
  }

  liveManagementSummaries(): Array<WorkspaceLiveSession & { sessionId: string; workspacePath: string; name?: string }> {
    return [...this.slots.values()].flatMap((slot) => {
      const activity = slot.workspaceActivity();
      return activity ? [{ sessionId: slot.id, workspacePath: slot.workspacePath, name: slot.summary().name, ...activity }] : [];
    });
  }

  workspaceActivity(workspacePath: string): Array<WorkspaceLiveSession> {
    return [...this.slots.values()].flatMap((slot) => {
      const activity = slot.workspacePath === workspacePath ? slot.workspaceActivity() : null;
      return activity ? [activity] : [];
    });
  }

  list(workspacePath: string, includeArchived: boolean): Array<SessionInfo> {
    return Array.from(this.records.values())
      .filter((record) => record.workspacePath === workspacePath && (includeArchived || !record.archived))
      .map((record) => this.summaryFor(record))
      .sort((a, b) => b.modified.localeCompare(a.modified));
  }

  private summaryFor(record: ExternalSessionRecord): SessionInfo {
    const live = this.getLive(record.id);
    if (live) {
      return live.summary();
    }
    const harness = this.options.harnesses().find((candidate) => candidate.id === record.harnessId);
    const features = typeof harness?.deleteConversation === 'function' ? [...EXTERNAL_BASE_FEATURES, 'delete' as const] : EXTERNAL_BASE_FEATURES;
    return summary(record, null, features);
  }

  create(workspacePath: string, harnessId: string, options?: ExternalCreateOptions): Promise<ExternalSlot> {
    const id = options?.id ?? `external-${randomUUID()}`;
    return this.serialize(
      id,
      async () => {
        this.assertRunning();
        const harness = this.findHarness(harnessId);
        return this.open({ id, workspacePath, harnessId, harnessLabel: harness.label }, harness, undefined, {
          modelId: options?.modelId,
          seedContext: options?.seedContext,
          handedOffFrom: options?.handedOffFrom,
          thinkingLevel: options?.thinkingLevel,
        });
      },
      workspacePath,
    );
  }

  /** Replace or adopt a session ID on an external harness (used for harness switching and cross-harness tree navigation). */
  adoptSwitchedSession(record: ExternalSessionRecord, options?: ExternalAdoptOptions): Promise<ExternalSlot> {
    return this.serialize(
      record.id,
      async () => {
        this.assertRunning();
        const harness = this.findHarness(record.harnessId);
        await this.retire(record.id);
        const reuseExternalId = options?.reuseExternalId === true;
        const preparedRecord: ExternalSessionRecord = {
          ...record,
          harnessLabel: harness.label,
        };
        if (!reuseExternalId) {
          preparedRecord.externalId = record.externalId || 'pending';
        }
        return this.open({ id: record.id, workspacePath: record.workspacePath, harnessId: record.harnessId, harnessLabel: harness.label }, harness, preparedRecord, {
          modelId: options?.modelId,
          seedContext: options?.seedContext,
          reuseExternalId,
          persistRecord: true,
        });
      },
      record.workspacePath,
    );
  }

  /** Retire the live runtime and drop the local external JSON record without deleting the harness's backend conversation. */
  removeLocalRecord(id: string): Promise<void> {
    return this.serialize(id, async () => {
      await this.retire(id);
      this.records.delete(id);
      await this.storage.remove(id);
    });
  }

  /** Fork an external backend session (either currently live or temporarily opened) at an optional fork cursor. */
  async forkExternalBackend(id: string, harnessId: string, workspacePath: string, externalId: string, cursor?: string): Promise<string> {
    const live = this.slots.get(id);
    if (live?.isOpen && live.harnessId === harnessId && this.records.get(id)?.externalId === externalId) {
      const record = this.records.get(id);
      if (record) {
        const entryId = cursor ? Object.entries(record.forkCursors ?? {}).find(([, value]) => value === cursor)?.[0] : record.messages.at(-1)?.entryId;
        if (entryId) {
          const forked = await live.forkConversation(`temp-${randomUUID()}`, entryId);
          return forked.externalId;
        }
      }
    }
    const harness = this.findHarness(harnessId);
    const controller = new AbortController();
    const mcp = await this.options.registerMcp({
      sessionId: id,
      cwd: workspacePath,
      signal: controller.signal,
      acceptsToolCalls: () => false,
      send: () => {},
    });
    let runtime: ExternalHarnessSession | undefined;
    try {
      const context = await this.options.hostContext?.(id, workspacePath);
      runtime = await harness.open({
        cwd: workspacePath,
        externalId,
        signal: controller.signal,
        mcpServers: [mcp.server],
        ...(context?.env && { env: context.env }),
        ...(context?.instructions && { instructions: context.instructions }),
        emit: () => {},
        onExit: () => {},
      });
      if (typeof runtime.forkConversation !== 'function') {
        throw new Error('This harness cannot fork the conversation.');
      }
      const forkedId = await runtime.forkConversation(cursor);
      if (typeof forkedId !== 'string' || !forkedId.trim() || forkedId === externalId) {
        throw new Error('The harness did not return a distinct fork ID.');
      }
      return forkedId;
    } finally {
      controller.abort();
      await runtime?.dispose().catch(() => undefined);
      await mcp.dispose?.().catch(() => undefined);
    }
  }

  forkConversation(sourceId: string, entryId: string): Promise<ForkConversationResponseData> {
    return this.serialize(sourceId, async () => {
      this.assertRunning();
      const source = this.slots.get(sourceId);
      if (!source?.isOpen) {
        throw new Error('Open the session before forking it.');
      }
      const record = await source.forkConversation(`external-${randomUUID()}`, entryId);
      await this.save(record);
      return { sessionId: record.id, workspacePath: record.workspacePath };
    });
  }

  async reopen(id: string): Promise<ExternalSlot> {
    const result = await this.openExisting(id, { allowArchived: false });
    if (!result) {
      throw new Error('External session not found.');
    }
    return result.slot;
  }

  resume(id: string, prepare?: PrepareResume): Promise<ResumeResult | undefined> {
    return this.openExisting(id, { allowArchived: true, prepare });
  }

  withOpenSession<T>(id: string, prepare: PrepareResume, run: (slot: ExternalSlot) => Promise<T>): Promise<T> {
    return this.serialize(
      id,
      async () => {
        const opened = await this.openRecord(id, false, prepare);
        if (!opened) {
          throw new Error('External session not found.');
        }
        return run(opened.slot);
      },
      this.records.get(id)?.workspacePath,
    );
  }

  private openExisting(id: string, { allowArchived, prepare }: { allowArchived: boolean; prepare?: PrepareResume }): Promise<ResumeResult | undefined> {
    return this.serialize(id, () => this.openRecord(id, allowArchived, prepare), this.records.get(id)?.workspacePath);
  }

  private async openRecord(id: string, allowArchived: boolean, prepare?: PrepareResume): Promise<ResumeResult | undefined> {
    this.assertRunning();
    const record = this.records.get(id);
    if (!record) {
      return undefined;
    }
    if (record.archived && !allowArchived) {
      throw new Error('session_archived');
    }
    const live = this.getLive(id);
    if (live) {
      return { slot: live, alreadyOpen: true, wasArchived: false };
    }
    await this.retire(id);
    this.assertRunning();
    const saved = this.requireRecord(id);
    if (prepare) {
      await prepare(saved.workspacePath);
      this.assertRunning();
    }
    const slot = await this.open(saved, this.findHarness(saved.harnessId), saved);
    return { slot, alreadyOpen: false, wasArchived: saved.archived };
  }

  getLive(id: string): ExternalSlot | undefined {
    const slot = this.slots.get(id);
    return slot?.isOpen ? slot : undefined;
  }

  async refreshObservedGit(): Promise<void> {
    if (this.refreshingGit || this.shutdownTask || !this.options.changeHistoryRecorder) {
      return;
    }
    this.refreshingGit = true;
    try {
      const observed = [...this.slots.values()].filter((slot) => slot.isObserved);
      await mapWithConcurrency(observed, 4, async (slot) => {
        if (!this.shutdownTask) {
          await slot.refreshObservedGit();
        }
      });
    } finally {
      this.refreshingGit = false;
    }
  }

  detach(observer: ExternalObserver): void {
    for (const slot of this.slots.values()) {
      slot.detach(observer);
    }
  }

  expireEmptyDraft(id: string, observer: ExternalObserver): Promise<boolean> {
    return this.serialize(id, async () => {
      if (this.shutdownTask) {
        return false;
      }
      const slot = this.slots.get(id);
      if (!slot?.canExpireDraft(observer)) {
        return false;
      }
      await this.retire(id);
      this.records.delete(id);
      await this.storage.remove(id);
      this.options.rotationFacts?.clear(id);
      return true;
    });
  }

  close(id: string): Promise<void> {
    return this.serialize(id, () => this.retire(id));
  }

  async closeIdleSessionsAt(paths: ReadonlyArray<string>, except?: ReadonlySet<string>): Promise<ReadonlyArray<string>> {
    const bases = paths.map((path) => resolve(path));
    const stillHosted = new Set(this.openingFolders());
    const candidates = [...this.slots.values()].filter((slot) => !except?.has(slot.id) && bases.some((base) => containsFolder(base, slot.workspacePath)));
    await Promise.all(
      candidates.map(async (slot) => {
        if (!(await this.closeIdleSlot(slot))) {
          stillHosted.add(slot.workspacePath);
        }
      }),
    );

    // Opens can start while an unrelated slot is retiring.
    const hosted = [...stillHosted, ...this.openingFolders(), ...[...this.slots.values()].flatMap((slot) => (except?.has(slot.id) ? [] : [slot.workspacePath]))];
    return paths.filter((_, index) => hosted.some((workspacePath) => containsFolder(bases[index], workspacePath)));
  }

  private *openingFolders(): Iterable<string> {
    for (const { openingFolder } of this.operations.values()) {
      if (openingFolder !== undefined) {
        yield openingFolder;
      }
    }
  }

  private async closeIdleSlot(slot: LiveExternalSlot): Promise<boolean> {
    const { id } = slot;
    if (this.operations.has(id)) {
      return false;
    }
    const close = this.serialize(id, async () => {
      if (this.operations.get(id) !== scheduled || this.slots.get(id) !== slot || !slot.isIdleAndObserverless) {
        return false;
      }
      await this.retire(id);
      return this.operations.get(id) === scheduled;
    });
    const scheduled = this.operations.get(id);
    return close.catch(() => false);
  }

  requiresAbort(id: string): boolean {
    return this.slots.get(id)?.requiresAbort ?? false;
  }

  async archive(id: string, workspacePath: string, archived: boolean, actor?: string, abort?: true): Promise<boolean> {
    return (await this.updateArchive(id, archived, { workspacePath, actor, abort })) !== undefined;
  }

  async archiveForRotation(id: string, workspacePath: string, abort: true | undefined, admit: () => void): Promise<void> {
    if (!(await this.updateArchive(id, true, { workspacePath, abort, admit }))) {
      throw new Error('Session changed. Refresh and try again.');
    }
  }

  async unarchiveForManager(id: string): Promise<{ workspacePath: string; changed: boolean }> {
    const result = await this.updateArchive(id, false);
    if (!result) {
      throw new Error('External session not found.');
    }
    return { workspacePath: result.workspacePath, changed: result.changed };
  }

  async archiveForManager(id: string): Promise<ArchiveResult | undefined> {
    const result = await this.updateArchive(id, true);
    return result && { workspacePath: result.workspacePath, closedRuntime: result.closedRuntime };
  }

  private updateArchive(
    id: string,
    archived: boolean,
    { workspacePath, actor, abort, admit }: { workspacePath?: string; actor?: string; abort?: true; admit?: () => void } = {},
  ): Promise<(ArchiveResult & { changed: boolean }) | undefined> {
    return this.serialize(id, async () => {
      this.assertRunning();
      const record = this.records.get(id);
      if (!record || (workspacePath !== undefined && record.workspacePath !== workspacePath) || (admit && record.archived)) {
        return undefined;
      }
      let closedRuntime = false;
      if (record.archived !== archived) {
        if (archived) {
          const slot = this.slots.get(id);
          closedRuntime = slot?.isOpen === true;
          assertArchiveAllowed(admit ? undefined : this.options.rotation, id, !abort && closedRuntime && !!slot?.busy, actor);
          admit?.();
          if (abort) {
            if (!slot) {
              throw new Error('Session changed. Refresh and try again.');
            }
            await slot.abortForArchive();
          }
          await this.retire(id);
        }
        await this.save({ ...this.requireRecord(id), archived });
      }
      return { workspacePath: record.workspacePath, closedRuntime, changed: record.archived !== archived };
    });
  }

  deleteSession(id: string, workspacePath: string): Promise<boolean> {
    return this.serialize(id, async () => {
      this.assertRunning();
      const record = this.records.get(id);
      if (!record || record.workspacePath !== workspacePath) {
        return false;
      }
      const harness = this.options.harnesses().find((candidate) => candidate.id === record.harnessId);
      if (typeof harness?.deleteConversation !== 'function') {
        throw new Error('External conversation history cannot be deleted from Pimote');
      }
      await this.retire(id);
      await harness.deleteConversation({ cwd: record.workspacePath, externalId: record.externalId });
      this.records.delete(id);
      await this.storage.remove(id);
      this.options.rotationFacts?.clear(id);
      return true;
    });
  }

  rename(id: string, workspacePath: string, name: string): Promise<boolean> {
    return this.serialize(id, async () => {
      this.assertRunning();
      const record = this.records.get(id);
      if (!record || record.workspacePath !== workspacePath) {
        return false;
      }
      const slot = this.getLive(id);
      if (slot) {
        await slot.rename(name);
      } else {
        await this.retire(id);
        await this.save({ ...this.requireRecord(id), name });
      }
      const harness = this.options.harnesses().find((candidate) => candidate.id === record.harnessId);
      if (typeof harness?.renameConversation === 'function') {
        await harness.renameConversation({ cwd: record.workspacePath, externalId: record.externalId, title: name }).catch((error: unknown) => {
          console.warn('[ExternalSessions] Could not sync renamed title to harness:', error);
        });
      }
      return true;
    });
  }

  shutdown(): Promise<void> {
    if (this.shutdownTask) {
      return this.shutdownTask;
    }
    for (const slot of this.slots.values()) {
      slot.abortPendingLifecycle();
    }
    const ids = new Set([...this.slots.keys(), ...this.operations.keys()]);
    this.shutdownTask = Promise.allSettled(Array.from(ids, (id) => this.close(id))).then((results) => {
      const errors: Array<unknown> = [];
      for (const result of results) {
        if (result.status === 'rejected') {
          errors.push(result.reason);
        }
      }
      if (errors.length) {
        throw new AggregateError(errors, 'Could not close all external sessions.');
      }
    });
    return this.shutdownTask;
  }

  private assertRunning(): void {
    if (this.shutdownTask) {
      throw new Error('External sessions are shutting down.');
    }
  }

  private findHarness(id: string): ExternalHarness {
    const harness = this.options.harnesses().find((candidate) => candidate.id === id);
    if (!harness) {
      throw new Error(`External harness not available: ${id}`);
    }
    return harness;
  }

  private requireRecord(id: string): ExternalSessionRecord {
    const record = this.records.get(id);
    if (!record) {
      throw new Error('External session not found.');
    }
    return record;
  }

  private async open(identity: SlotIdentity, harness: ExternalHarness, record?: ExternalSessionRecord, openOptions?: ExternalOpenOptions): Promise<ExternalSlot> {
    const slot = new LiveExternalSlot(
      identity,
      record,
      (updated) => this.save(updated),
      this.options.registerMcp,
      (changed, activityChanged = true) => {
        try {
          this.options.onStatusChange?.(changed, activityChanged);
        } catch (error) {
          console.error('[ExternalSessions] Status handler failed:', error);
        }
      },
      () => {
        void this.serialize(identity.id, async () => {
          if (this.slots.get(identity.id) === slot) {
            await this.retire(identity.id);
          }
        }).catch((error: unknown) => console.error('[ExternalSessions] Close failed:', error));
      },
      this.options.changeHistoryRecorder && { recorder: this.options.changeHistoryRecorder, recordPath: join(this.options.directory, `${identity.id}.json`) },
      this.options.notify,
      this.options.rotation,
      this.options.rotationFacts,
      this.options.onArchiveAfterReply,
      this.options.recapAvailable,
      this.options.recordParticipation,
      this.options.hostContext,
      (harnessId, models) => {
        void this.options.modelCatalog
          ?.record(harnessId, models)
          .then((changed) => {
            if (changed) {
              this.options.onModelsCatalogChanged?.();
            }
          })
          .catch(() => undefined);
      },
      this.options.distillCompaction,
      this.options.hasConversationTree,
    );
    this.slots.set(identity.id, slot);
    try {
      await slot.open(harness, openOptions);
      if (!slot.isOpen) {
        throw new Error(CLOSED);
      }
      return slot;
    } catch (error) {
      try {
        if (record?.archived && this.records.get(identity.id)?.archived === false) {
          await slot.restoreArchive();
        }
      } finally {
        await this.retire(identity.id);
      }
      throw error;
    }
  }

  private async retire(id: string): Promise<void> {
    const slot = this.slots.get(id);
    if (!slot) {
      return;
    }
    await slot.stop();
    this.slots.delete(id);
  }

  private async save(record: ExternalSessionRecord): Promise<void> {
    await this.storage.write(record.id, record);
    this.records.set(record.id, record);
  }

  private serialize<T>(id: string, operation: () => Promise<T>, openingFolder?: string): Promise<T> {
    const previous = this.operations.get(id);
    const result = (previous?.completion ?? Promise.resolve()).then(operation);
    const completion = result.then(
      () => undefined,
      () => undefined,
    );
    const pending = { completion, openingFolder: openingFolder ?? previous?.openingFolder };
    this.operations.set(id, pending);
    return result.finally(() => {
      if (this.operations.get(id) === pending) {
        this.operations.delete(id);
      }
    });
  }
}
