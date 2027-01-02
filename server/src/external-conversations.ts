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
  ConversationMember,
  ExtensionUiRequestEvent,
  ExtensionUiResponseValue,
  ForkConversationResponseData,
  PimoteAgentMessage,
  PimoteEvent,
  PimoteMessageContent,
  PimoteTokenTotals,
  QuestionVote,
  ConversationChatSnapshot,
  ConversationMessageDetails,
  ConversationFeature,
  ConversationInfo,
  ConversationMeta,
  ConversationState,
  TranscriptAttachment,
} from '../../shared/dist/index.js';
import type { HarnessModelCatalog } from './harness-model-catalog.js';
import { externalFirstPrompt, externalMessageText, externalSettledReply } from './conversation-history.js';
import type { SettledReply } from './conversation-history.js';
import type { Conversations } from './conversations/router.js';
import { codingParticipants } from './conversation-chat-presence.js';
import type { ConversationLine } from './conversation-chat-posts.js';
import { conversationMessageHeader } from './conversation-message.js';
import { DEFAULT_USER_NAME, HARNESS_DEFAULT_MODEL_ID, CONVERSATION_MESSAGE_TYPE, isPimoteTokenTotals, replyForModel } from '../../shared/dist/index.js';
import { mapWithConcurrency, raceSignal } from './concurrency.js';
import { EventBuffer } from './event-buffer.js';
import { ExternalConversationStorage } from './external-conversation-storage.js';
import type { ExternalKickoffRecord, ExternalConversationPreferences, ExternalConversationRecord, ExternalStagedPost } from './external-conversation-storage.js';
import { ExternalTurnTranscript, interruptedMessage } from './external-conversation-transcript.js';
import type { ExternalConversationEvent, TurnResult } from './external-conversation-transcript.js';
import { accumulateTokenUsage } from './external-token-usage.js';
import { applyInitialPreferences, restoreExternalPreferences } from './external-settings.js';
import { addStagedPost, hasStagedWork, readStagedContext, stagedPrompt } from './external-staged-context.js';
import { ExternalChatKickoff } from './external-chat-kickoff.js';
import { persistImageRef, registerImage, resolveImageInputs } from './image-registry.js';
import { completeFileRefs } from './file-references.js';
import type { WorkspaceLiveConversation } from './workspace-live-activity.js';
import { FollowUpQueue } from './follow-up-queue.js';
import type { FollowUp } from './follow-up-queue.js';
import { MAX_CHAT_CONTENT_BYTES, PromptAdmission, promptInputBytes } from './conversation-prompt-admission.js';
import type { PimoteMcpBinding } from './pimote-mcp.js';
import type { ConversationHostContext } from './conversation-host-context.js';
import type { DeliveryScope } from './pimote-delivery-conversation.js';
import type { PushNotificationPayload } from './push-notification.js';
import { assertArchiveAllowed } from './conversation-archive.js';
import type { Rotation } from './rotation.js';
import type { GoalAssessment, RotationFacts } from './rotation-facts.js';
import { EXTERNAL_BASE_FEATURES } from './conversation-features.js';
import { externalTranscriptHistory, externalTranscriptSync } from './transcript-history.js';
import type { ConversationSurfaceSync } from './conversation-surface.js';
import { getGitBranch } from './git-branch.js';
import { linearTurnSource } from './conversation-change-history/linear-transcript.js';
import type { ConversationChangeRecorder } from './conversation-change-history/recorder.js';

interface ExternalPrompt {
  text: string;
  sender?: ConversationMessageDetails;
  requestId?: string;
  author?: ConversationMember;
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
  readonly conversationId: string;
  readonly workspacePath: string;
  readonly harnessId: string;
  readonly harnessLabel: string;
  attach(observer: ExternalObserver, send: (event: PimoteEvent) => boolean, username?: string, onResync?: (reason?: 'compaction') => void): void;
  detach(observer: ExternalObserver): void;
  isAttached(observer: ExternalObserver): boolean;
  attachedUsers(): Array<string>;
  readonly history: ReturnType<typeof externalTranscriptHistory>;
  sync(after?: number, replayId?: string, attachment?: TranscriptAttachment): ConversationSurfaceSync;
  meta(): ConversationMeta;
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
  receiveConversationMessage(sender: ConversationMessageDetails, message: string): Promise<'started' | 'queued'>;
  stageContext(prompt: ExternalPrompt, observer: ExternalObserver, username: string): Promise<void>;
  postPassive(prompt: ExternalPrompt, observer: ExternalObserver, username: string): Promise<void>;
  appendContext(text: string, author: ConversationMember, requestId: string, wake: boolean): Promise<boolean>;
  recentConversation(): Array<ConversationLine>;
  submitChat(prompt: ExternalPrompt, observer: ExternalObserver, username: string): Promise<'started' | 'queued'>;
  holdKickoff(held: boolean): void;
  setTyping(username: string, typing: boolean): void;
  runKickoff(observer: ExternalObserver): Promise<void>;
  followUp(prompt: ExternalPrompt, observer: ExternalObserver, username: string): Promise<'started' | 'queued'>;
  recallFollowUp(submissionId: string, username: string): void;
  restoreFollowUpDraft(observer: ExternalObserver): void;
  messages(): ReadonlyArray<PimoteAgentMessage>;
  cancel(observer?: ExternalObserver): Promise<{ drafts: AbortResponseData; error?: string }>;
  availableModels(): Array<NonNullable<ConversationState['model']>>;
  completeFileRefs(prefix: string): Promise<Array<AutocompleteResponseItem>>;
  selectModel(provider: string, modelId: string): Promise<ConversationState['model']>;
  selectThinkingLevel(level: string): Promise<string>;
  cycleThinkingLevel(): Promise<string>;
  declareDone(landed: Readonly<Record<string, string>>, assessment?: GoalAssessment): void;
  rename(name: string): Promise<void>;
  summary(): ConversationInfo;
}

export interface ExternalCreateOptions {
  id?: string;
  thinkingLevel?: string;
  modelId?: string;
  seedContext?: string;
}

export interface ExternalAdoptOptions {
  modelId?: string;
  thinkingLevel?: string;
  seedContext?: string;
  reuseExternalId?: boolean;
  beforeCommit?: (updated: ExternalConversationRecord, slot: ExternalSlot) => Promise<void>;
}

interface ExternalRuntime {
  controller: AbortController;
  signal: AbortSignal;
  session: ExternalHarnessSession;
  mcp: PimoteMcpBinding;
}

async function disposeRuntime(runtime: ExternalRuntime): Promise<void> {
  runtime.controller.abort();
  try {
    await runtime.session.dispose();
  } finally {
    await runtime.mcp.dispose?.();
  }
}

interface ExternalConversationsOptions {
  conversations?: Conversations;
  prepareExternalWorkspace?: PrepareResume;
  rotation?: Partial<Pick<Rotation, 'dispatch' | 'assertManualArchive'>>;
  rotationFacts?: RotationFacts;
  onArchiveAfterReply?: (by: string, conversationId: string, workspacePath: string) => Promise<void>;
  directory: string;
  harnesses: () => ReadonlyArray<ExternalHarness>;
  registerMcp: (scope: DeliveryScope, context?: ConversationHostContext) => Promise<PimoteMcpBinding>;
  hostContext?: (conversationId: string, cwd: string) => Promise<ConversationHostContext>;
  changeHistoryRecorder?: ConversationChangeRecorder;
  onStatusChange?: (slot: ExternalSlot, activityChanged: boolean) => void;
  notify?: (payload: PushNotificationPayload) => Promise<void>;
  recapAvailable?: () => boolean;
  recordParticipation?: (username: string, conversationId: string, entryId: string) => Promise<void>;
  modelCatalog?: Pick<HarnessModelCatalog, 'record'>;
  onModelsCatalogChanged?: () => void;
  distillCompaction?: (options: { messages: ReadonlyArray<PimoteAgentMessage>; customInstructions?: string; signal?: AbortSignal }) => Promise<{ summary: string }>;
  hasConversationTree?: (conversationId: string) => boolean;
}

type SlotIdentity = Pick<ExternalConversationRecord, 'id' | 'workspacePath' | 'harnessId' | 'harnessLabel'>;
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
  steering?: Promise<void>;
}

const CLOSED = 'External conversation closed.';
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

function promptForModel({ text, sender }: ExternalPrompt): string {
  return sender ? conversationMessageHeader(sender.conversationId, sender.conversationName) + text : replyForModel(text);
}

function userMessage(
  { text, username, sender, requestId, author }: ExternalPrompt,
  blocks: Array<PimoteMessageContent>,
  entryId: string = requestId ?? randomUUID(),
): PimoteAgentMessage {
  if (sender) {
    return {
      role: 'custom',
      customType: CONVERSATION_MESSAGE_TYPE,
      details: sender,
      display: true,
      entryId,
      content: [
        { type: 'text', text: conversationMessageHeader(sender.conversationId, sender.conversationName) },
        { type: 'text', text },
      ],
    };
  }
  return {
    role: 'user',
    entryId,
    username,
    content: text ? [{ type: 'text', text }, ...blocks] : blocks,
    ...(requestId && { submissionId: requestId }),
    ...(author && { author: { kind: author.kind, id: author.id, handle: author.handle, name: author.name } }),
  };
}

function imageBytes(images: ReadonlyArray<ExternalImage> | undefined): number {
  return images?.reduce((sum, image) => sum + image.data.length, 0) ?? 0;
}

function summary(
  record: ExternalConversationRecord,
  liveStatus: ConversationInfo['liveStatus'] = null,
  features: ReadonlyArray<ConversationFeature> = EXTERNAL_BASE_FEATURES,
): ConversationInfo {
  return {
    id: record.id,
    harnessId: record.harnessId,
    harnessLabel: record.harnessLabel,
    features,
    name: record.name ?? record.harnessTitle,
    created: record.created,
    modified: record.modified,
    messageCount: record.messages.length,
    firstMessage: externalFirstPrompt(record.messages),
    archived: record.archived,
    liveStatus,
    cwd: record.workspacePath,
  };
}

function withHarnessTitle(record: ExternalConversationRecord, reported: string | null): ExternalConversationRecord {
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
  private record: ExternalConversationRecord | undefined;
  private harness: ExternalHarness | undefined;
  private binding?: ExternalRuntime;
  private canDelete = false;
  private replacing = false;
  private get runtime(): ExternalHarnessSession | undefined {
    return this.binding?.session;
  }
  private ready = false;
  private turn?: ActiveTurn;
  private needsAttention = false;
  private archiving = false;
  private changingSetting = false;
  private staging = false;
  private forking = false;
  private compaction?: Promise<string>;
  private get compacting(): boolean {
    return !!this.compaction;
  }
  private manualCompactionEventSummary?: string;
  private contextUsage: NonNullable<ConversationState['contextUsage']> | null = null;
  private git?: Pick<ConversationMeta, 'gitBranch' | 'gitScope'>;
  private gitRefresh?: Promise<boolean>;
  private writes = Promise.resolve();
  private disposal?: Promise<void>;

  constructor(
    identity: SlotIdentity,
    record: ExternalConversationRecord | undefined,
    private readonly save: (record: ExternalConversationRecord, beforeCommit?: () => void) => Promise<void>,
    private readonly registerMcp: ExternalConversationsOptions['registerMcp'],
    private readonly statusChanged: (slot: ExternalSlot, activityChanged?: boolean) => void,
    private readonly retire: () => void,
    private readonly changeHistory?: { recorder: ConversationChangeRecorder; recordPath: string },
    private readonly notify?: ExternalConversationsOptions['notify'],
    private readonly rotation?: ExternalConversationsOptions['rotation'],
    private readonly rotationFacts?: ExternalConversationsOptions['rotationFacts'],
    private readonly onArchiveAfterReply?: ExternalConversationsOptions['onArchiveAfterReply'],
    private readonly recapAvailable?: ExternalConversationsOptions['recapAvailable'],
    private readonly recordParticipation?: ExternalConversationsOptions['recordParticipation'],
    private readonly hostContext?: ExternalConversationsOptions['hostContext'],
    private readonly reportModels?: (harnessId: string, models: ReadonlyArray<ExternalModel>) => void,
    private readonly distillCompaction?: ExternalConversationsOptions['distillCompaction'],
    private readonly hasConversationTree?: ExternalConversationsOptions['hasConversationTree'],
    private readonly conversations?: Conversations,
  ) {
    this.id = identity.id;
    this.workspacePath = identity.workspacePath;
    this.harnessId = identity.harnessId;
    this.harnessLabel = identity.harnessLabel;
    this.record = record;
  }

  get conversationId(): string {
    return this.id;
  }
  get isOpen(): boolean {
    return this.ready && !this.scope.signal.aborted;
  }

  get isObserved(): boolean {
    return this.isOpen && this.observers.size > 0;
  }

  get busy(): boolean {
    return (
      this.replacing ||
      !!this.turn ||
      this.changingSetting ||
      this.staging ||
      this.forking ||
      this.compacting ||
      this.followUps.hasWaiting ||
      !!this.kickoff.snapshot() ||
      !!this.conversations?.busy(this.id)
    );
  }

  get isBusy(): boolean {
    return this.busy;
  }

  get requiresAbort(): boolean {
    return this.isOpen && !!this.turn;
  }

  async abortForArchive(): Promise<void> {
    if (!this.requiresAbort) {
      throw new Error('Conversation changed. Refresh and try again.');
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

  private get hasStagedWork(): boolean {
    return hasStagedWork(this.record);
  }

  get isIdleAndObserverless(): boolean {
    return this.isOpen && this.observers.size === 0 && !this.busy && !this.hasStagedWork;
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

  async holdForReplacement(): Promise<void> {
    if (this.busy || this.hasStagedWork) {
      throw new Error('Wait for the conversation to become idle before switching.');
    }
    this.replacing = true;
    await this.writes;
  }

  releaseReplacement(): void {
    this.replacing = false;
  }

  private async openRuntime(harness: ExternalHarness, externalId: string | undefined, preferences: ExternalConversationPreferences): Promise<ExternalRuntime> {
    const controller = new AbortController();
    const signal = AbortSignal.any([this.scope.signal, controller.signal]);
    const active = () => this.binding?.controller === controller && this.isOpen && !this.replacing;
    const context = await this.hostContext?.(this.id, this.workspacePath);
    signal.throwIfAborted();
    const mcp = await this.registerMcp(
      {
        conversationId: this.id,
        cwd: this.workspacePath,
        signal,
        acceptsToolCalls: () => active() && this.turn?.phase === 'running' && this.turn.dispatched && !this.turn.cancelRequested,
        send: (event) => {
          if (active()) {
            this.broadcast(event);
          }
        },
      },
      context,
    );
    let session: ExternalHarnessSession | undefined;
    try {
      signal.throwIfAborted();
      session = await harness.open({
        cwd: this.workspacePath,
        externalId,
        ...(preferences.modelId && { modelId: preferences.modelId }),
        ...(preferences.thinkingLevel && { thinkingLevel: preferences.thinkingLevel }),
        signal,
        mcpServers: [mcp.server],
        ...(context?.env && { env: context.env }),
        ...(context?.instructions && { instructions: context.instructions }),
        emit: (event) => {
          if (active()) {
            this.receive(event);
          }
        },
        askQuestion: (question) => (active() ? this.select(question) : Promise.resolve(undefined)),
        onExit: (message) => {
          const reason = message || 'The external harness exited.';
          controller.abort(new Error(reason));
          if (this.binding?.controller === controller) {
            this.fail(reason);
          }
        },
      });
      signal.throwIfAborted();
      if (!session.externalId?.trim() || (externalId !== undefined && session.externalId !== externalId)) {
        throw new Error('The harness did not open the requested external session.');
      }
      if (!externalId) {
        await applyInitialPreferences(session, preferences, signal);
      }
      signal.throwIfAborted();
      return { controller, signal, session, mcp };
    } catch (error) {
      controller.abort();
      await session?.dispose().catch(() => undefined);
      await mcp.dispose?.().catch(() => undefined);
      throw error;
    }
  }

  async prepare(harness: ExternalHarness, options?: ExternalAdoptOptions): Promise<ExternalConversationRecord> {
    this.harness = harness;
    this.canDelete = typeof harness.deleteConversation === 'function';
    this.scope.signal.throwIfAborted();
    const externalId = options?.reuseExternalId === false ? undefined : this.record?.externalId;
    let modelId = options?.modelId ?? (!externalId ? this.record?.preferences?.modelId : undefined);
    let thinkingLevel = options?.thinkingLevel ?? (!externalId ? this.record?.preferences?.thinkingLevel : undefined);
    if (harness.supportsDefaultModel && modelId === HARNESS_DEFAULT_MODEL_ID) {
      modelId = undefined;
      thinkingLevel = undefined;
    }
    this.binding = await this.openRuntime(harness, externalId, { modelId, thinkingLevel });
    const { session: runtime, signal } = this.binding;
    if (externalId && this.record?.preferences) {
      await restoreExternalPreferences(runtime, this.record.preferences, signal);
    }
    const now = new Date().toISOString();
    let record: ExternalConversationRecord = this.record ?? {
      version: 1,
      id: this.id,
      workspacePath: this.workspacePath,
      harnessId: this.harnessId,
      harnessLabel: this.harnessLabel,
      externalId: runtime.externalId,
      created: now,
      modified: now,
      messages: [],
      archived: false,
      turnPending: false,
    };
    if (record.turnPending) {
      record = { ...record, turnPending: false, messages: [...record.messages, interruptedMessage(INTERRUPTED)], modified: now };
    }
    if (!externalId) {
      const messages = [...record.messages];
      const last = messages.at(-1);
      const currentModel = this.currentModel();
      if (last?.role === 'compactionSummary' && last.harnessSwitch && !last.harnessSwitch.toModel && currentModel) {
        messages[messages.length - 1] = { ...last, harnessSwitch: { ...last.harnessSwitch, toModel: currentModel.name || currentModel.id } };
      }
      record = {
        ...record,
        externalId: runtime.externalId,
        pendingSeedContext: options?.seedContext?.trim() || record.pendingSeedContext,
        preferences: modelId || thinkingLevel ? { modelId, thinkingLevel } : undefined,
        messages,
      };
    }
    if (record.archived) {
      record = { ...record, archived: false, archivedBy: undefined, archivedAt: undefined };
    }
    const title = runtime.title;
    this.record = title === undefined ? record : withHarnessTitle(record, title);
    this.reportDiscoveredModels();
    await this.refreshGitMeta();
    signal.throwIfAborted();
    return this.record;
  }

  assertReady(): void {
    this.scope.signal.throwIfAborted();
    this.binding?.signal.throwIfAborted();
  }

  activate(): void {
    if (this.scope.signal.aborted) {
      return;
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
      hasStagedPosts: () => this.hasStagedWork,
      settledReply: () => this.settledReply(),
    });
    if (this.record?.kickoff && (this.runtime?.acceptsPromptContext === true || this.record.stagedContext?.every((entry) => entry.directed))) {
      this.kickoff.restore(this.record.kickoff.starterEntryId, this.record.kickoff.startedAtMs);
    }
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
    await this.compaction?.catch(() => undefined);
    await this.writes;
    this.workBinding?.close();
    this.workBinding = undefined;
    try {
      if (this.binding) {
        await disposeRuntime(this.binding);
      }
    } finally {
      this.observers.clear();
      if (this.ready) {
        this.statusChanged(this);
      }
    }
  }

  attach(observer: ExternalObserver, send: (event: PimoteEvent) => boolean, username: string = DEFAULT_USER_NAME, onResync?: (reason?: 'compaction') => void): void {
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
        console.error('[ExternalConversations] Observer failed:', error);
      }
      this.observers.delete(observer);
    }
  }

  private publish(event: ExternalConversationEvent): void {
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
      throw new Error('Conversation completion is unavailable.');
    }
    this.rotationFacts.declareRuntime(this.id, this.workToken, landed, assessment);
  }

  deliverySnapshot(): Array<PimoteEvent> {
    return this.binding?.mcp.snapshot?.() ?? [];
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
    this.broadcast({ type: 'extension_ui_resolved', conversationId: this.id, requestId: id });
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
      conversationId: this.id,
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
        conversationId: this.id,
        conversationName: name,
        firstMessage: firstMessage?.slice(0, 100),
      });
    } catch (error) {
      console.warn('[ExternalConversations] Notification failed:', error);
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
          console.error('[ExternalConversations] Auto-compaction update failed:', error);
        });
      }
    } else if (event.type === 'context_usage') {
      this.updateContextUsage(event.used, event.size);
    } else if (event.type === 'title_changed') {
      void this.saveHarnessTitle();
    } else if (event.type === 'commands_changed') {
      const promptCommands = this.currentPromptCommands();
      this.publish({ type: 'conversation_prompt_commands', features: this.features(promptCommands), promptCommands });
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
    const summary = summaryText?.trim() ?? '';
    await this.saveCompaction(summary);
    this.publishCompaction(summary);
  }

  private async saveCompaction(summary: string, replacement?: ExternalRuntime): Promise<void> {
    const message: PimoteAgentMessage = {
      role: 'compactionSummary',
      entryId: randomUUID(),
      content: [{ type: 'text', text: summary }],
    };
    if (replacement) {
      const model = replacement.session.models?.snapshot()?.current;
      message.harnessSwitch = {
        fromHarnessId: this.harnessId,
        toHarnessId: this.harnessId,
        toHarnessLabel: this.harnessLabel,
        freshSessionOnly: true,
        ...(model && { toModel: model.name || model.id }),
      };
    }
    await this.updateRecord(
      (record) => ({
        ...record,
        ...(replacement && {
          externalId: replacement.session.externalId,
          pendingSeedContext: summary,
          forkCursors: undefined,
        }),
        messages: [...record.messages, message],
        modified: new Date().toISOString(),
      }),
      replacement &&
        (() => {
          replacement.signal.throwIfAborted();
          this.binding = replacement;
          this.contextUsage = null;
        }),
    );
  }

  private publishCompaction(summary: string): void {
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
          console.error('[ExternalConversations] Observer resync failed:', error);
        }
        continue;
      }
      sharedSnapshot ??= this.sync().snapshot;
      if (!sharedSnapshot) {
        continue;
      }
      try {
        const resyncEvent: Extract<PimoteEvent, { type: 'full_resync' }> = { ...sharedSnapshot, type: 'full_resync', conversationId: this.id };
        if (reason) {
          resyncEvent.reason = reason;
        }
        if (!attachment.send(resyncEvent)) {
          this.observers.delete(observer);
        }
      } catch (error) {
        console.error('[ExternalConversations] Observer resync send failed:', error);
        this.observers.delete(observer);
      }
    }
  }

  async compact(customInstructions?: string): Promise<{ summary: string }> {
    const previous = this.binding;
    if (!this.isOpen || !previous) {
      throw new Error(CLOSED);
    }
    if (this.archiving || this.busy) {
      throw new Error('Wait for the conversation to become idle before compacting.');
    }
    this.compaction = Promise.resolve()
      .then(async () => {
        this.scope.signal.throwIfAborted();
        const runtime = previous.session;
        if (!runtime.compact) {
          return this.compactIntoFreshSession(previous, customInstructions);
        }
        const result = await raceSignal(runtime.compact(customInstructions), this.scope.signal);
        const summary = (result?.summary ?? this.manualCompactionEventSummary ?? '').trim();
        await this.saveCompaction(summary);
        return summary;
      })
      .finally(() => {
        this.compaction = undefined;
        this.manualCompactionEventSummary = undefined;
        if (this.isOpen) {
          this.kickoff.schedule();
        }
      });
    this.publish({ type: 'auto_compaction_start', reason: 'manual' });
    try {
      const summary = await this.compaction;
      this.publishCompaction(summary);
      return { summary };
    } catch (error) {
      if (this.isOpen) {
        this.publish({ type: 'auto_compaction_end', result: null, aborted: true, willRetry: false, errorMessage: errorMessage(error), meta: this.meta() });
      }
      throw error;
    }
  }

  private async compactIntoFreshSession(previous: ExternalRuntime, customInstructions?: string): Promise<string> {
    if (!this.distillCompaction || !this.harness) {
      throw new Error('Manual compaction is not available for this harness.');
    }
    const { signal } = this.scope;
    const { summary } = await raceSignal(this.distillCompaction({ messages: this.messages(), customInstructions, signal }), signal);
    signal.throwIfAborted();
    if (!summary.trim()) {
      throw new Error('The compaction checkpoint is empty.');
    }
    const preferences = this.record?.preferences;
    const replacement = await this.openRuntime(this.harness, undefined, {
      modelId: preferences?.modelId ?? this.currentModel()?.id,
      thinkingLevel: preferences?.thinkingLevel,
    });
    try {
      if (replacement.session.externalId === previous.session.externalId) {
        throw new Error('The harness did not return a distinct session after compaction.');
      }
      await this.saveCompaction(summary, replacement);
    } catch (error) {
      await disposeRuntime(replacement).catch((error_: unknown) => console.warn('[ExternalConversations] Replacement cleanup failed:', error_));
      throw error;
    }
    await disposeRuntime(previous).catch((error: unknown) => console.warn('[ExternalConversations] Compacted runtime cleanup failed:', error));
    this.reportDiscoveredModels();
    return summary;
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
    this.publish({ type: 'conversation_context_usage', features: this.features(), contextUsage: this.contextUsage });
  }

  private promptRuntime(input: ExternalPrompt, hasImages = Boolean(input.images?.length)): ExternalHarnessSession {
    const runtime = this.runtime;
    if (!this.isOpen || !runtime) {
      throw new Error(CLOSED);
    }
    if (this.replacing) {
      throw new Error('Wait for the harness switch to finish.');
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

  async postPassive(input: ExternalPrompt, observer: ExternalObserver, username: string): Promise<void> {
    await this.postDirected({ ...input, username }, false, observer);
  }

  appendContext(text: string, author: ConversationMember, requestId: string, wake: boolean): Promise<boolean> {
    return this.postDirected({ text, author, requestId, username: author.handle }, wake);
  }

  private async postDirected(input: ExternalPrompt, wake: boolean, observer?: ExternalObserver): Promise<boolean> {
    const { author, requestId, text, images, clientMessageId, username } = input;
    if (!author || !username || !requestId || (observer ? author.kind !== 'human' || author.id !== username : author.kind !== 'agent')) {
      throw new Error('Invalid conversation author');
    }
    const bytes = promptInputBytes({ type: observer ? 'submit_chat_message' : 'prompt', message: text, images, clientMessageId });
    return this.promptAdmission.run(async () => {
      const runtime = this.promptRuntime(input);
      if (images?.length && !runtime.acceptsPromptContext) {
        throw new Error('This harness cannot stage images as context.');
      }
      if (this.savedRecord().messages.some((message) => message.submissionId === requestId)) {
        return false;
      }
      // A launch in progress must finish consuming its own context before we stage more.
      if (this.turn && !this.turn.dispatched) {
        await this.turn.ready;
        this.promptRuntime(input);
      }
      const hasStarter = this.kickoff.starterId !== undefined;
      if (wake && !this.turn && !hasStarter) {
        await this.startPrompt(input);
        return true;
      }
      this.staging = true;
      try {
        await this.saveChatPost(input, observer, username, wake && !hasStarter, hasStarter);
        return true;
      } finally {
        this.staging = false;
        this.kickoff.schedule();
      }
    }, bytes);
  }

  recentConversation(): Array<ConversationLine> {
    const messages = this.messages();
    const lines: Array<ConversationLine> = [];
    for (let index = messages.length - 1; index >= 0 && lines.length < 50; index--) {
      const row = messages[index];
      if (!row.entryId || (row.role !== 'user' && row.role !== 'assistant')) {
        continue;
      }
      const message = externalMessageText(row);
      if (message.trim()) {
        lines.push({ id: row.submissionId ?? row.entryId, author: row.role === 'assistant' ? 'coding' : (row.author?.handle ?? row.username ?? 'user'), message });
      }
    }
    return lines.reverse();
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
      throw new Error('Open the conversation before submitting a message.');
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
        !this.hasStagedWork &&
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
    observer: ExternalObserver | undefined,
    username: string,
    starter: boolean,
    hasStarter: boolean,
    archiveAfterReplyBy?: string,
  ): Promise<void> {
    const textBytes = Buffer.byteLength(input.text);
    const { payloads, blocks } = await prepareImageInputs(input.images, MAX_CHAT_CONTENT_BYTES - textBytes);
    if (observer) {
      this.assertObserver(observer);
    }
    const entryId = input.requestId ?? randomUUID();
    const user = userMessage({ ...input, username }, blocks, entryId);
    user.submissionId = entryId;
    const entry = { entryId, bytes: textBytes + imageBytes(payloads), ...(input.author && { directed: true }) };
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
    if (input.author?.kind !== 'agent') {
      this.noteParticipation(username, entryId);
    }
    if (!input.author) {
      this.workBinding?.pending(true);
    }
    this.statusChanged(this);
    if (starter) {
      this.kickoff.start(entryId, input.text, now, archiveAfterReplyBy);
    } else if (hasStarter && !input.author) {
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
      await this.startPrompt(
        { text: prompt.text, username: prompt.username, author: user.author },
        { kickoff: { kickoff, user, images: prompt.images, context, staged: record.stagedContext } },
      );
    } catch (error) {
      this.archiveAfterReplyBy = undefined;
      throw error;
    }
  }

  receiveConversationMessage(sender: ConversationMessageDetails, message: string): Promise<'started' | 'queued'> {
    const input: ExternalPrompt = { text: message, sender };
    if (this.canSteer) {
      return this.steerConversationMessage(input);
    }
    return this.admitFollowUp(input, sender.conversationName ?? sender.conversationId);
  }

  private steerConversationMessage(input: ExternalPrompt): Promise<'started' | 'queued'> {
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
    if (this.turn !== turn || turn.phase !== 'running' || turn.cancelRequested) {
      throw new Error('The turn stopped before it could accept the message.');
    }
    // An overlapping prompt can stream its reply before acknowledging the steer.
    const position = turn.transcript.markSteerPosition();
    turn.steering = raceSignal(runtime.steer(promptForModel(input), prepared.payloads), this.scope.signal);
    try {
      await turn.steering;
    } finally {
      turn.steering = undefined;
    }
    const user = userMessage(input, prepared.blocks);
    const { needsResync } = turn.transcript.insertSteer(position, user, input.clientMessageId);
    if (needsResync) {
      this.buffer.invalidateReplay();
      this.resyncObservers();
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
        throw new Error('Open the conversation before sending a follow-up.');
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
      this.followUps.deliverDraft(observer.clientId, (draft) => attachment.send({ type: 'queued_drafts_restored', conversationId: this.id, ...draft }));
    }
  }

  private chatSnapshot(): ConversationChatSnapshot {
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
    void this.recordParticipation(username, this.id, entryId).catch((error: unknown) => console.warn('[ExternalConversations] Could not record participation:', error));
  }

  private publishChat(): void {
    if (!this.isOpen) {
      return;
    }
    const chat = this.chatSnapshot();
    const encoded = JSON.stringify(chat);
    if (encoded !== this.lastPublishedChat) {
      this.lastPublishedChat = encoded;
      this.publish({ type: 'conversation_chat', chat });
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
    const start = () => this.startPrompt(next.input.prompt, { prepared: next.input.images, followUp: next });
    const admission = this.staging ? this.promptAdmission.run(start) : start();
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
    turn.done = this.runTurn(turn, runtime, promptForModel(input), admission);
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
    const usesStaged =
      !input.sender && (this.runtime?.acceptsPromptContext === true || !this.hasStagedWork) && !record.kickoff && (!!input.author || !input.text.trimStart().startsWith('/'));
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
      if (admitted.user.role === 'user' && admitted.user.author?.kind !== 'agent') {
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
    if (turn.steering) {
      await turn.steering.catch(() => {});
    }
    turn.phase = 'settling';
    this.dismissDialogs();
    turn.transcript.finish(result, turn.tokenUsage);
    let error = 'message' in result ? result.message : undefined;
    const previousUsage = this.record?.tokenUsage;
    try {
      await this.updateRecord((record) => {
        const forkCursors = turn.transcript.forkCursors.size ? { ...record.forkCursors, ...Object.fromEntries(turn.transcript.forkCursors) } : record.forkCursors;
        const next: ExternalConversationRecord = {
          ...record,
          messages: [...record.messages, ...turn.transcript.messages],
          tokenUsage: accumulateTokenUsage(record.tokenUsage, turn.tokenUsage),
          lifetimeCostUsd: turn.lifetimeCostUsd ?? record.lifetimeCostUsd,
          pendingSeedContext: result.type === 'completed' ? undefined : record.pendingSeedContext,
          turnPending: false,
          modified: new Date().toISOString(),
        };
        if (forkCursors) {
          next.forkCursors = forkCursors;
        }
        return next;
      });
      if (previousUsage !== this.record?.tokenUsage) {
        this.publish({ type: 'conversation_meta_updated', meta: this.meta() });
        if (!previousUsage) {
          this.broadcastSettings();
        }
      }
      if (turn.dispatched) {
        await this.captureTurnHistory(admitted.user, turn.transcript.messages);
      }
    } catch (error_) {
      error = `Could not save the external turn: ${errorMessage(error_)}`;
      console.error('[ExternalConversations]', error);
      this.fail(error);
    }
    this.turn = undefined;
    if (!turn.dispatched && admitted.kickoff && this.isOpen) {
      this.kickoff.restore(admitted.kickoff.starterEntryId, admitted.kickoff.startedAtMs);
    }
    this.publish({ type: 'agent_end', error });
    if (this.isOpen && result.type === 'completed' && !error && !turn.cancelRequested) {
      const reply = externalSettledReply(turn.transcript.messages);
      if (reply?.message) {
        this.conversations?.reply(this.id, reply.message, reply.anchor);
      }
    }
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
      void this.onArchiveAfterReply(archiveBy, this.id, this.workspacePath).catch((error: unknown) => console.warn('[ExternalConversations] archiveAfterReply failed:', error));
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
      const { user } = admitted;
      const directory = user.role === 'user' && (user.author || !text.trimStart().startsWith('/')) ? await this.conversations?.codingDirectory(this.id) : undefined;
      signal.throwIfAborted();
      if (turn.cancelRequested) {
        return { type: 'cancelled' };
      }
      if (admitted.staged?.length) {
        await this.updateRecord((record) => ({ ...record, stagedContext: undefined, kickoff: admitted.kickoff ? undefined : record.kickoff }));
        this.workBinding?.pending(false);
        if (turn.cancelRequested || signal.aborted) {
          await this.updateRecord((record) => ({ ...record, stagedContext: admitted.staged, kickoff: admitted.kickoff ?? record.kickoff }));
          this.workBinding?.pending(this.hasStagedWork);
          signal.throwIfAborted();
          return { type: 'cancelled' };
        }
      }
      turn.dispatched = true;
      const context = admitted.context?.map((post) => ({ ...post, text: replyForModel(post.text) }));
      const checkpoint = this.record?.pendingSeedContext;
      const shared =
        user.author ||
        admitted.staged?.some((entry) => entry.directed) ||
        directory?.affinity.length ||
        directory?.members.some((member) => member.kind === 'agent' || (member.kind === 'human' && member.id !== user.username));
      const inline = context && !runtime.acceptsPromptContext;
      const headers: Array<string> = [];
      if (checkpoint) {
        headers.push(`<prior_conversation_checkpoint>\n${checkpoint}\n</prior_conversation_checkpoint>`);
      }
      if (shared && directory) {
        headers.push(codingParticipants(directory));
      }
      if (inline) {
        headers.push(`Directed posts (context only):\n${context.map(({ username, text }) => JSON.stringify({ author: username, text })).join('\n')}`);
      }
      if (shared && user.username) {
        headers.push(`From @${user.author?.handle ?? user.username}:`);
      }
      const prompt = headers.length ? [...headers, text].filter(Boolean).join('\n\n') : text;
      const pending = runtime.prompt(prompt, admitted.images, inline ? undefined : context);
      turn.resolveReady();
      const staged = admitted.staged?.filter((entry) => entry.entryId !== admitted.kickoff?.starterEntryId);
      const users = new Set(admitted.context?.flatMap(({ username }, index) => (staged?.[index]?.directed ? [] : [username])));
      if (user.role === 'user' && user.username && !user.author) {
        users.add(user.username);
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

  private async updateGitMeta(recorder: ConversationChangeRecorder): Promise<boolean> {
    const signal = this.scope.signal;
    let git: Pick<ConversationMeta, 'gitBranch' | 'gitScope'>;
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

  meta(): ConversationMeta {
    return {
      gitBranch: null,
      ...this.git,
      contextUsage: this.contextUsage,
      tokenUsage: this.record?.tokenUsage,
      lifetimeCostUsd: this.record?.lifetimeCostUsd,
    };
  }

  private modelInfo({ id, name }: ExternalModel): NonNullable<ConversationState['model']> {
    return { provider: this.harnessLabel, id, name };
  }

  private currentModel(): ConversationState['model'] {
    const selection = this.runtime?.models?.snapshot();
    return selection?.available.length ? this.modelInfo(selection.current) : null;
  }

  availableModels(): Array<NonNullable<ConversationState['model']>> {
    return this.runtime?.models?.snapshot()?.available.map((model) => this.modelInfo(model)) ?? [];
  }

  async completeFileRefs(prefix: string): Promise<Array<AutocompleteResponseItem>> {
    if (!this.isOpen || this.runtime?.acceptsFileReferences !== true) {
      throw new Error('This conversation does not offer file references.');
    }
    return (await completeFileRefs({ prefix, cwd: this.workspacePath })).items;
  }

  async selectModel(provider: string, modelId: string): Promise<ConversationState['model']> {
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

  private async changeSelection(preference: keyof ExternalConversationPreferences, id: string): Promise<void> {
    if (!this.isOpen) {
      throw new Error(CLOSED);
    }
    const setting = preference === 'modelId' ? this.runtime?.models : this.runtime?.thinking;
    const name = preference === 'modelId' ? 'model' : 'thinking level';
    if (!setting?.snapshot()?.available.some((choice) => choice.id === id)) {
      throw new Error(`The harness does not offer that ${name}.`);
    }
    if (this.replacing || this.archiving || this.turn || this.changingSetting || this.forking || this.staging || this.compacting || this.conversations?.busy(this.id)) {
      throw new Error('Wait for the current conversation operation to finish.');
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

  private features(promptCommands = this.runtime?.promptCommands): ReadonlyArray<ConversationFeature> {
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
  ): Pick<ConversationState, 'features' | 'model' | 'thinkingLevel' | 'availableThinkingLevels' | 'autoCompactionEnabled'> {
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
    this.broadcast({ type: 'conversation_settings_changed', conversationId: this.id, ...this.settings() });
  }

  async forkConversation(id: string, entryId: string): Promise<ExternalConversationRecord> {
    const runtime = this.runtime;
    if (!this.isOpen || !runtime) {
      throw new Error(CLOSED);
    }
    if (!runtime.forkConversation) {
      throw new Error('This harness cannot fork the conversation.');
    }
    if (this.replacing || this.turn || this.changingSetting || this.forking || this.staging || this.compacting || this.conversations?.busy(this.id)) {
      throw new Error('Wait for the conversation to become idle before forking.');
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
      const staged = new Set(record.stagedContext?.filter((post) => !post.directed).map(({ entryId: stagedId }) => stagedId));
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
    if (!this.isOpen || this.replacing) {
      throw new Error(CLOSED);
    }
    await this.updateRecord((record) => ({ ...record, name }));
  }

  private async saveHarnessTitle(): Promise<void> {
    const reported = this.runtime?.title;
    if (reported === undefined) {
      return;
    }
    try {
      await this.updateRecord((record) => withHarnessTitle(record, reported));
      if (this.isOpen) {
        this.statusChanged(this, false);
      }
    } catch (error) {
      console.warn('[ExternalConversations] Could not save the harness title:', error);
    }
  }

  private updateRecord(update: (record: ExternalConversationRecord) => ExternalConversationRecord, beforeCommit?: () => void): Promise<void> {
    const write = this.writes.then(async () => {
      const previous = this.savedRecord();
      const record = update(previous);
      if (record !== previous) {
        await this.save(record, beforeCommit);
        this.record = record;
      }
    });
    this.writes = write.catch(() => undefined);
    return write;
  }

  private savedRecord(): ExternalConversationRecord {
    if (!this.record) {
      throw new Error('External conversation is not saved.');
    }
    return this.record;
  }

  markViewed(): void {
    if (this.needsAttention) {
      this.needsAttention = false;
      this.statusChanged(this, false);
    }
  }

  workspaceActivity(): WorkspaceLiveConversation | null {
    return this.isOpen ? { status: this.isStreaming ? 'working' : 'idle', needsAttention: this.needsAttention } : null;
  }

  summary(): ConversationInfo {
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

  sync(after?: number, replayId?: string, attachment?: TranscriptAttachment): ConversationSurfaceSync {
    const { record, transcript, messages } = this.transcriptState();
    const promptCommands = this.currentPromptCommands();
    const state: ConversationState = {
      harnessId: this.harnessId,
      harnessLabel: this.harnessLabel,
      conversationId: this.id,
      sessionFile: undefined,
      cwd: this.workspacePath,
      conversationName: record.name ?? record.harnessTitle,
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

interface ExternalConversationOperation {
  completion: Promise<void>;
  openingFolder?: string;
}

function containsFolder(base: string, workspacePath: string): boolean {
  const folder = resolve(workspacePath);
  return folder === base || folder.startsWith(base.endsWith(sep) ? base : base + sep);
}

export class ExternalConversations {
  private readonly records = new Map<string, ExternalConversationRecord>();
  private readonly legacyContributors = new Map<string, Array<string>>();
  private readonly slots = new Map<string, LiveExternalSlot>();
  private readonly opening = new Set<LiveExternalSlot>();
  private readonly operations = new Map<string, ExternalConversationOperation>();
  private shutdownTask?: Promise<void>;
  private refreshingGit = false;

  private constructor(
    private readonly storage: ExternalConversationStorage,
    private readonly options: ExternalConversationsOptions,
  ) {}

  static async load(options: ExternalConversationsOptions): Promise<ExternalConversations> {
    const storage = new ExternalConversationStorage(options.directory);
    const conversations = new ExternalConversations(storage, options);
    for (const record of await storage.list()) {
      conversations.records.set(record.id, record);
      // Older profiles discarded participation on archive. Recover it once while loading saved messages.
      const contributors = new Set<string>();
      for (const message of record.messages) {
        if (message.role === 'user' && message.username && message.author?.kind !== 'agent') {
          contributors.add(message.username);
        }
      }
      if (contributors.size) {
        conversations.legacyContributors.set(record.id, [...contributors]);
      }
    }
    if (options.conversations) {
      options.conversations.externalConversations = conversations;
    }
    return conversations;
  }

  has(id: string): boolean {
    return this.records.has(id);
  }

  getRecord(id: string): ExternalConversationRecord | undefined {
    const record = this.records.get(id);
    return record ? { ...record, messages: [...record.messages] } : undefined;
  }

  savedTranscript(id: string): ReadonlyArray<PimoteAgentMessage> | undefined {
    return this.records.get(id)?.messages;
  }

  summaries() {
    return Array.from(this.records.values(), (record) => ({
      ...this.summaryFor(record),
      archivedAt: record.archivedAt,
      archivedBy: record.archivedBy,
      contributors: this.legacyContributors.get(record.id),
    }));
  }

  getSummary(id: string): ConversationInfo | undefined {
    const record = this.records.get(id);
    return record && this.summaryFor(record);
  }

  liveManagementSummaries(): Array<WorkspaceLiveConversation & { conversationId: string; workspacePath: string; name?: string }> {
    return [...this.slots.values()].flatMap((slot) => {
      const activity = slot.workspaceActivity();
      return activity ? [{ conversationId: slot.id, workspacePath: slot.workspacePath, name: slot.summary().name, ...activity }] : [];
    });
  }

  workspaceActivity(workspacePath: string): Array<WorkspaceLiveConversation> {
    return [...this.slots.values()].flatMap((slot) => {
      const activity = slot.workspacePath === workspacePath ? slot.workspaceActivity() : null;
      return activity ? [activity] : [];
    });
  }

  list(workspacePath: string, includeArchived: boolean): Array<ConversationInfo> {
    return Array.from(this.records.values())
      .filter((record) => record.workspacePath === workspacePath && (includeArchived || !record.archived))
      .map((record) => this.summaryFor(record))
      .sort((a, b) => b.modified.localeCompare(a.modified));
  }

  private summaryFor(record: ExternalConversationRecord): ConversationInfo {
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
          thinkingLevel: options?.thinkingLevel,
        });
      },
      workspacePath,
    );
  }

  /** Replace or adopt a conversation ID on an external harness (used for harness switching and cross-harness tree navigation). */
  adoptSwitchedConversation(record: ExternalConversationRecord, options?: ExternalAdoptOptions): Promise<ExternalSlot> {
    return this.serialize(
      record.id,
      async () => {
        this.assertRunning();
        this.assertNoGuest(record.id);
        const harness = this.findHarness(record.harnessId);
        const preparedRecord = { ...record, harnessLabel: harness.label };
        return this.open(preparedRecord, harness, preparedRecord, { ...options, reuseExternalId: options?.reuseExternalId === true });
      },
      record.workspacePath,
    );
  }

  private forgetRecord(id: string) {
    this.records.delete(id);
    this.legacyContributors.delete(id);
  }

  /** Retire the live runtime and drop the local external JSON record without deleting the harness's backend session. */
  removeLocalRecord(id: string, commit?: () => Promise<void>): Promise<void> {
    return this.serialize(id, async () => {
      this.assertNoGuest(id);
      const previous = this.slots.get(id);
      await previous?.holdForReplacement();
      try {
        await this.storage.remove(id);
        if (commit) {
          try {
            await commit();
          } catch (error) {
            await this.storage.write(id, this.requireRecord(id));
            throw error;
          }
        }
      } catch (error) {
        previous?.releaseReplacement();
        throw error;
      }
      this.forgetRecord(id);
      this.slots.delete(id);
      await previous?.stop().catch((error: unknown) => console.warn('[ExternalConversations] Removed runtime cleanup failed:', error));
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
    const context = await this.options.hostContext?.(id, workspacePath);
    const mcp = await this.options.registerMcp(
      {
        conversationId: id,
        cwd: workspacePath,
        signal: controller.signal,
        acceptsToolCalls: () => false,
        send: () => {},
      },
      context,
    );
    let runtime: ExternalHarnessSession | undefined;
    try {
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
      if (cursor && !runtime.acceptsForkCursor) {
        throw new Error('Only the final assistant message can fork this conversation.');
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
        throw new Error('Open the conversation before forking it.');
      }
      const record = await source.forkConversation(`external-${randomUUID()}`, entryId);
      await this.save(record);
      return { conversationId: record.id, workspacePath: record.workspacePath };
    });
  }

  async reopen(id: string): Promise<ExternalSlot> {
    const result = await this.openExisting(id, { allowArchived: false, prepare: this.options.prepareExternalWorkspace });
    if (!result) {
      throw new Error('External conversation not found.');
    }
    return result.slot;
  }

  resume(id: string, prepare?: PrepareResume): Promise<ResumeResult | undefined> {
    return this.openExisting(id, { allowArchived: true, prepare });
  }

  withOpenConversation<T>(id: string, prepare: PrepareResume, run: (slot: ExternalSlot) => Promise<T>): Promise<T> {
    return this.serialize(
      id,
      async () => {
        const opened = await this.openRecord(id, false, prepare);
        if (!opened) {
          throw new Error('External conversation not found.');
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
      throw new Error('conversation_archived');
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
      this.forgetRecord(id);
      await this.storage.remove(id);
      this.options.rotationFacts?.clear(id);
      return true;
    });
  }

  private assertNoGuest(id: string): void {
    if (this.options.conversations?.busy(id)) {
      throw new Error('Wait for the guest Agent to finish before closing or changing this conversation.');
    }
  }

  close(id: string): Promise<void> {
    return this.serialize(id, () => {
      this.assertNoGuest(id);
      return this.retire(id);
    });
  }

  async closeIdleConversationsAt(paths: ReadonlyArray<string>, except?: ReadonlySet<string>): Promise<ReadonlyArray<string>> {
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

  async archiveForRotation(id: string, workspacePath: string, abort: true | undefined, admit: () => void, actor?: string): Promise<void> {
    if (!(await this.updateArchive(id, true, { workspacePath, abort, admit, actor }))) {
      throw new Error('Conversation changed. Refresh and try again.');
    }
  }

  async unarchiveForManager(id: string): Promise<{ workspacePath: string; changed: boolean }> {
    const result = await this.updateArchive(id, false);
    if (!result) {
      throw new Error('External conversation not found.');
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
          this.assertNoGuest(id);
          const slot = this.slots.get(id);
          closedRuntime = slot?.isOpen === true;
          assertArchiveAllowed(admit ? undefined : this.options.rotation, id, !abort && closedRuntime && !!slot?.busy, actor);
          admit?.();
          if (abort) {
            if (!slot) {
              throw new Error('Conversation changed. Refresh and try again.');
            }
            await slot.abortForArchive();
          }
          await this.retire(id);
        }
        await this.save({ ...this.requireRecord(id), archived, archivedAt: archived ? new Date().toISOString() : undefined, archivedBy: archived ? actor : undefined });
      }
      return { workspacePath: record.workspacePath, closedRuntime, changed: record.archived !== archived };
    });
  }

  async deleteBackend(harnessId: string, cwd: string, externalId: string): Promise<void> {
    const harness = this.options.harnesses().find((candidate) => candidate.id === harnessId);
    await harness?.deleteConversation?.({ cwd, externalId });
  }

  deleteConversation(id: string, workspacePath: string): Promise<boolean> {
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
      this.assertNoGuest(id);
      await this.retire(id);
      await harness.deleteConversation({ cwd: record.workspacePath, externalId: record.externalId });
      this.forgetRecord(id);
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
          console.warn('[ExternalConversations] Could not sync renamed title to harness:', error);
        });
      }
      return true;
    });
  }

  shutdown(): Promise<void> {
    if (this.shutdownTask) {
      return this.shutdownTask;
    }
    for (const slot of [...this.opening, ...this.slots.values()]) {
      slot.abortPendingLifecycle();
    }
    const ids = new Set([...this.slots.keys(), ...this.operations.keys()]);
    this.shutdownTask = Promise.allSettled(Array.from(ids, (id) => this.serialize(id, () => this.retire(id)))).then((results) => {
      const errors: Array<unknown> = [];
      for (const result of results) {
        if (result.status === 'rejected') {
          errors.push(result.reason);
        }
      }
      if (errors.length) {
        throw new AggregateError(errors, 'Could not close all external conversations.');
      }
    });
    return this.shutdownTask;
  }

  private assertRunning(): void {
    if (this.shutdownTask) {
      throw new Error('External conversations are shutting down.');
    }
  }

  private findHarness(id: string): ExternalHarness {
    const harness = this.options.harnesses().find((candidate) => candidate.id === id);
    if (!harness) {
      throw new Error(`External harness not available: ${id}`);
    }
    return harness;
  }

  private requireRecord(id: string): ExternalConversationRecord {
    const record = this.records.get(id);
    if (!record) {
      throw new Error('External conversation not found.');
    }
    return record;
  }

  private async open(identity: SlotIdentity, harness: ExternalHarness, record?: ExternalConversationRecord, openOptions?: ExternalAdoptOptions): Promise<ExternalSlot> {
    const slot = new LiveExternalSlot(
      identity,
      record,
      (updated, beforeCommit) => this.save(updated, beforeCommit),
      this.options.registerMcp,
      (changed, activityChanged = true) => {
        if (this.slots.get(identity.id) !== changed) {
          return;
        }
        try {
          this.options.onStatusChange?.(changed, activityChanged);
        } catch (error) {
          console.error('[ExternalConversations] Status handler failed:', error);
        }
      },
      () => {
        void this.serialize(identity.id, async () => {
          if (this.slots.get(identity.id) === slot) {
            await this.retire(identity.id);
          }
        }).catch((error: unknown) => console.error('[ExternalConversations] Close failed:', error));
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
      this.options.conversations,
    );
    const previous = this.slots.get(identity.id);
    this.opening.add(slot);
    try {
      await previous?.holdForReplacement();
      const updated = await slot.prepare(harness, openOptions);
      if (updated !== this.records.get(identity.id)) {
        await this.save(updated, async () => {
          slot.assertReady();
          if (openOptions?.beforeCommit) {
            await openOptions.beforeCommit(updated, slot);
          }
        });
      }
    } catch (error) {
      previous?.releaseReplacement();
      await slot.stop().catch((error_: unknown) => console.warn('[ExternalConversations] Failed open cleanup:', error_));
      throw error;
    } finally {
      this.opening.delete(slot);
    }
    this.slots.set(identity.id, slot);
    slot.activate();
    await previous?.stop().catch((error: unknown) => console.warn('[ExternalConversations] Previous runtime cleanup failed:', error));
    return slot;
  }

  private async retire(id: string): Promise<void> {
    const slot = this.slots.get(id);
    if (!slot) {
      return;
    }
    try {
      await slot.stop();
    } finally {
      this.slots.delete(id);
    }
  }

  private async save(record: ExternalConversationRecord, beforeCommit?: () => void | Promise<void>): Promise<void> {
    await this.storage.write(record.id, record);
    if (beforeCommit) {
      try {
        const commit = beforeCommit();
        if (commit) {
          await commit;
        }
      } catch (error) {
        const previous = this.records.get(record.id);
        if (previous) {
          await this.storage.write(record.id, previous);
        } else {
          await this.storage.remove(record.id);
        }
        throw error;
      }
    }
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
