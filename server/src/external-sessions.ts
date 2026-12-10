import { randomUUID } from 'node:crypto';
import { join, resolve, sep } from 'node:path';
import type {
  ExternalHarness,
  ExternalHarnessEvent,
  ExternalHarnessSession,
  ExternalImage,
  ExternalModel,
  ExternalPermissionRequest,
  ExternalPromptContext,
} from '@pimote/sdk/pimote';
import type {
  AbortResponseData,
  AutocompleteResponseItem,
  ExtensionUiRequestEvent,
  ExtensionUiResponseValue,
  ForkConversationResponseData,
  PimoteAgentMessage,
  PimoteEvent,
  PimoteMessageContent,
  PimoteTokenTotals,
  SessionFeature,
  SessionInfo,
  SessionMeta,
  SessionState,
} from '../../shared/dist/index.js';
import { isPimoteTokenTotals } from '../../shared/dist/index.js';
import { mapWithConcurrency, raceSignal } from './concurrency.js';
import { EventBuffer } from './event-buffer.js';
import { ExternalSessionStorage } from './external-session-storage.js';
import type { ExternalSessionRecord, ExternalStagedPost } from './external-session-storage.js';
import { ExternalTurnTranscript, interruptedMessage } from './external-session-transcript.js';
import type { ExternalSessionEvent, TurnResult } from './external-session-transcript.js';
import { accumulateTokenUsage } from './external-token-usage.js';
import { addStagedPost, readStagedContext } from './external-staged-context.js';
import { persistImageRef, registerImage, resolveImageInputs } from './image-registry.js';
import { completeFileRefs } from './file-references.js';
import type { FolderLiveSession } from './folder-live-activity.js';
import { FollowUpQueue } from './follow-up-queue.js';
import type { FollowUp } from './follow-up-queue.js';
import { MAX_CHAT_CONTENT_BYTES, PromptAdmission, promptInputBytes } from './session-prompt-admission.js';
import type { PimoteMcpBinding } from './pimote-mcp.js';
import type { DeliveryScope } from './pimote-delivery-session.js';
import type { PushNotificationPayload } from './push-notification.js';
import { EXTERNAL_BASE_FEATURES } from './session-features.js';
import type { SessionSurfaceSync } from './session-surface.js';
import { getGitBranch } from './git-branch.js';
import { linearTurnSource } from './session-change-history/linear-transcript.js';
import type { SessionChangeRecorder } from './session-change-history/recorder.js';

interface ExternalPrompt {
  text: string;
  images?: ReadonlyArray<string>;
  clientMessageId?: string;
  username?: string;
}

interface ExternalObserver {
  readonly clientId: string;
}

export interface ExternalSlot {
  readonly id: string;
  readonly sessionId: string;
  readonly folderPath: string;
  readonly harnessId: string;
  readonly harnessLabel: string;
  attach(observer: ExternalObserver, send: (event: PimoteEvent) => boolean): void;
  detach(observer: ExternalObserver): void;
  isAttached(observer: ExternalObserver): boolean;
  sync(after?: number, replayId?: string): SessionSurfaceSync;
  meta(): SessionMeta;
  pendingPermissions(): Iterable<ExtensionUiRequestEvent>;
  deliverySnapshot(): Array<PimoteEvent>;
  markViewed(): void;
  answer(id: string, value: ExtensionUiResponseValue): void;
  prompt(prompt: ExternalPrompt): Promise<void>;
  stageContext(prompt: ExternalPrompt, observer: ExternalObserver, username: string): Promise<void>;
  followUp(prompt: ExternalPrompt, observer: ExternalObserver, username: string): Promise<'started' | 'queued'>;
  recallFollowUp(submissionId: string, username: string): void;
  restoreFollowUpDraft(observer: ExternalObserver): void;
  cancel(observer?: ExternalObserver): Promise<{ drafts: AbortResponseData; error?: string }>;
  availableModels(): Array<NonNullable<SessionState['model']>>;
  completeFileRefs(prefix: string): Promise<Array<AutocompleteResponseItem>>;
  selectModel(provider: string, modelId: string): Promise<SessionState['model']>;
  selectThinkingLevel(level: string): Promise<string>;
  cycleThinkingLevel(): Promise<string>;
  rename(name: string): Promise<void>;
  summary(): SessionInfo;
}

interface ExternalSessionsOptions {
  directory: string;
  harnesses: () => ReadonlyArray<ExternalHarness>;
  registerMcp: (scope: DeliveryScope) => Promise<PimoteMcpBinding>;
  changeHistoryRecorder?: SessionChangeRecorder;
  onStatusChange?: (slot: ExternalSlot) => void;
  notify?: (payload: PushNotificationPayload) => Promise<void>;
}

type SlotIdentity = Pick<ExternalSessionRecord, 'id' | 'folderPath' | 'harnessId' | 'harnessLabel'>;
type ResumeResult = { slot: ExternalSlot; alreadyOpen: boolean; wasArchived: boolean };
type PrepareResume = (cwd: string) => Promise<void>;
type ArchiveResult = { folderPath: string; closedRuntime: boolean };
type PreparedImages = Awaited<ReturnType<typeof prepareImageInputs>>;
interface PreparedFollowUp {
  prompt: ExternalPrompt;
  images: PreparedImages;
}

interface AdmittedContext {
  images?: ReadonlyArray<ExternalImage>;
  context?: ReadonlyArray<ExternalPromptContext>;
  staged?: Array<ExternalStagedPost>;
}

interface ActiveTurn {
  transcript: ExternalTurnTranscript;
  done?: Promise<void>;
  phase: 'admitting' | 'running' | 'settling';
  cancelRequested: boolean;
  dispatched: boolean;
  tokenUsage?: PimoteTokenTotals;
  cancel?: Promise<void>;
}

const ALLOW = 'Allow once';
const DENY = 'Deny';
const CLOSED = 'External session closed.';
const INTERRUPTED = 'The server stopped before this turn finished.';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

function userMessage({ text, username }: ExternalPrompt, blocks: Array<PimoteMessageContent>, entryId = randomUUID()): PimoteAgentMessage {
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
    created: record.created,
    modified: record.modified,
    messageCount: record.messages.length,
    firstMessage: record.messages.find((row) => row.role === 'user')?.content.find((block) => block.type === 'text')?.text,
    archived: record.archived,
    liveStatus,
    cwd: record.folderPath,
  };
}

function withHarnessTitle(record: ExternalSessionRecord, reported: string | null): ExternalSessionRecord {
  const title = reported?.trim().slice(0, 256) || undefined;
  return record.harnessTitle === title ? record : { ...record, harnessTitle: title };
}

class LiveExternalSlot implements ExternalSlot {
  readonly id: string;
  readonly folderPath: string;
  readonly harnessId: string;
  readonly harnessLabel: string;
  private readonly scope = new AbortController();
  private readonly buffer = new EventBuffer(512);
  private readonly followUps = new FollowUpQueue<PreparedFollowUp>();
  private readonly promptAdmission = new PromptAdmission();
  private queueEpoch = 0;
  private readonly observers = new Map<ExternalObserver, (event: PimoteEvent) => boolean>();
  private readonly permissions = new Map<string, { event: ExtensionUiRequestEvent; resolve: (allowed: boolean) => void }>();
  private record: ExternalSessionRecord | undefined;
  private runtime: ExternalHarnessSession | undefined;
  private mcp?: PimoteMcpBinding;
  private ready = false;
  private turn?: ActiveTurn;
  private needsAttention = false;
  private changingSetting = false;
  private staging = false;
  private forking = false;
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
    private readonly statusChanged: (slot: ExternalSlot) => void,
    private readonly retire: () => void,
    private readonly changeHistory?: { recorder: SessionChangeRecorder; recordPath: string },
    private readonly notify?: ExternalSessionsOptions['notify'],
  ) {
    this.id = identity.id;
    this.folderPath = identity.folderPath;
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

  get isIdleAndObserverless(): boolean {
    return (
      this.isOpen &&
      !this.turn &&
      this.observers.size === 0 &&
      !this.changingSetting &&
      !this.staging &&
      !this.forking &&
      !this.followUps.hasWaiting &&
      !this.record?.stagedContext?.length
    );
  }

  async open(harness: ExternalHarness): Promise<void> {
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
    const externalId = this.record?.externalId;
    this.mcp = await this.registerMcp({
      sessionId: this.id,
      cwd: this.folderPath,
      signal,
      acceptsToolCalls: () => this.isOpen && this.turn?.phase === 'running' && this.turn.dispatched && !this.turn.cancelRequested,
      send: (event) => {
        if (this.isOpen) {
          this.broadcast(event);
        }
      },
    });
    signal.throwIfAborted();
    const runtime = await harness.open({
      cwd: this.folderPath,
      externalId,
      signal,
      mcpServers: [this.mcp.server],
      emit: (event) => this.receive(event),
      requestPermission: (request) => this.requestPermission(request),
      onExit: (message) => this.fail(message || 'The external harness exited.'),
    });
    this.runtime = runtime;
    signal.throwIfAborted();
    if (!runtime.externalId || (externalId !== undefined && runtime.externalId !== externalId)) {
      throw new Error('The harness did not open the requested external conversation.');
    }
    if (!this.record) {
      const now = new Date().toISOString();
      const record: ExternalSessionRecord = {
        version: 1,
        id: this.id,
        folderPath: this.folderPath,
        harnessId: this.harnessId,
        harnessLabel: this.harnessLabel,
        externalId: runtime.externalId,
        created: now,
        modified: now,
        messages: [],
        archived: false,
        turnPending: false,
      };
      await this.save(record);
      this.record = record;
    }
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
    await this.saveHarnessTitle({ reportStatus: false });
    signal.throwIfAborted();
    this.statusChanged(this);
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
    this.recoverFollowUps();
    this.denyPermissions();
    await this.turn?.done;
    await this.writes;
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

  attach(observer: ExternalObserver, send: (event: PimoteEvent) => boolean): void {
    if (!this.isOpen) {
      throw new Error(CLOSED);
    }
    this.observers.set(observer, send);
  }

  detach(observer: ExternalObserver): void {
    this.observers.delete(observer);
  }

  isAttached(observer: ExternalObserver): boolean {
    return this.observers.has(observer);
  }

  private broadcast(event: PimoteEvent): void {
    for (const [observer, send] of this.observers) {
      try {
        if (send(event)) {
          continue;
        }
      } catch (error) {
        console.error('[ExternalSessions] Observer failed:', error);
      }
      this.detach(observer);
    }
  }

  private publish(event: ExternalSessionEvent): void {
    this.buffer.publish(this.id, event, (stamped) => this.broadcast(stamped));
  }

  pendingPermissions(): Iterable<ExtensionUiRequestEvent> {
    return Array.from(this.permissions.values(), ({ event }) => event);
  }

  deliverySnapshot(): Array<PimoteEvent> {
    return this.mcp?.snapshot?.() ?? [];
  }

  answer(id: string, value: ExtensionUiResponseValue): void {
    if (value === undefined || value === ALLOW || value === DENY) {
      this.resolvePermission(id, value === ALLOW);
    }
  }

  private requestPermission(request: ExternalPermissionRequest): Promise<boolean> {
    const turn = this.turn;
    if (!this.isOpen || turn?.phase !== 'running' || turn.cancelRequested) {
      return Promise.resolve(false);
    }
    const requestId = randomUUID();
    const event: ExtensionUiRequestEvent = {
      type: 'extension_ui_request',
      sessionId: this.id,
      requestId,
      method: 'select',
      title: request.title,
      message: request.details,
      options: [ALLOW, DENY],
    };
    return new Promise((resolve) => {
      this.permissions.set(requestId, { event, resolve });
      this.broadcast(event);
      this.statusChanged(this);
      void this.push({
        reason: 'interaction',
        interaction: { method: 'select', title: request.title, options: [ALLOW, DENY], message: request.details },
      });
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
        projectName: this.folderPath.split('/').filter(Boolean).at(-1) ?? 'Unknown',
        folderPath: this.folderPath,
        sessionId: this.id,
        sessionName: name,
        firstMessage: firstMessage?.slice(0, 100),
      });
    } catch (error) {
      console.warn('[ExternalSessions] Notification failed:', error);
    }
  }

  private resolvePermission(id: string, allowed: boolean): void {
    const permission = this.permissions.get(id);
    if (!permission) {
      return;
    }
    this.permissions.delete(id);
    permission.resolve(allowed);
    this.broadcast({ type: 'extension_ui_resolved', sessionId: this.id, requestId: id });
    this.statusChanged(this);
  }

  private denyPermissions(): void {
    for (const id of this.permissions.keys()) {
      this.resolvePermission(id, false);
    }
  }

  private fail(message: string): void {
    if (this.scope.signal.aborted) {
      return;
    }
    this.scope.abort(new Error(message));
    this.denyPermissions();
    this.retire();
  }

  private receive(event: ExternalHarnessEvent): void {
    if (!this.isOpen) {
      return;
    }
    if (event.type === 'models_changed' || event.type === 'settings_changed') {
      if (!this.changingSetting) {
        this.broadcastSettings();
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
        }
      } else {
        this.turn.transcript.emit(event);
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

  private promptRuntime(input: ExternalPrompt): ExternalHarnessSession {
    const runtime = this.runtime;
    if (!this.isOpen || !runtime) {
      throw new Error(CLOSED);
    }
    if (this.changingSetting || this.forking) {
      throw new Error('Wait for the setting change or fork to finish.');
    }
    if (this.staging) {
      throw new Error('Wait for the staged message to finish saving.');
    }
    if (input.images?.length && runtime.acceptsImages !== true) {
      throw new Error('This harness does not accept image prompts.');
    }
    if (!input.text.trim() && !input.images?.length) {
      throw new Error('The prompt is empty.');
    }
    return runtime;
  }

  prompt(input: ExternalPrompt): Promise<void> {
    return this.startPrompt(input);
  }

  async stageContext(input: ExternalPrompt, observer: ExternalObserver, username: string): Promise<void> {
    const { text: message, images, clientMessageId } = input;
    const bytes = promptInputBytes({ type: 'submit_chat_message', message, images, clientMessageId });
    return this.promptAdmission.run(async () => {
      const runtime = this.promptRuntime(input);
      if (runtime.acceptsPromptContext !== true || message.trimStart().startsWith('/')) {
        throw new Error('This message cannot be staged as context.');
      }
      if (this.turn || this.followUps.hasWaiting) {
        throw new Error('Wait for the current turn to finish before staging context.');
      }
      this.staging = true;
      try {
        const textBytes = Buffer.byteLength(message);
        const { payloads, blocks } = await prepareImageInputs(images, MAX_CHAT_CONTENT_BYTES - textBytes);
        this.scope.signal.throwIfAborted();
        if (!this.isAttached(observer)) {
          throw new Error('Open the session before staging context.');
        }
        const entryId = randomUUID();
        const user = userMessage({ text: message, username }, blocks, entryId);
        user.submissionId = entryId;
        const entry = { entryId, bytes: textBytes + imageBytes(payloads) };
        await this.updateRecord((record) => ({
          ...record,
          stagedContext: addStagedPost(record.stagedContext ?? [], entry),
          messages: [...record.messages, user],
          modified: new Date().toISOString(),
        }));
        this.publishUserMessage(user, clientMessageId);
        this.statusChanged(this);
      } finally {
        this.staging = false;
      }
    }, bytes);
  }

  async followUp(input: ExternalPrompt, observer: ExternalObserver, username: string): Promise<'started' | 'queued'> {
    const { text: message, images, clientMessageId } = input;
    const bytes = promptInputBytes({ type: 'submit_chat_message', message, images, clientMessageId });
    const epoch = this.queueEpoch;
    return this.promptAdmission.run(async () => {
      this.promptRuntime(input);
      const textBytes = Buffer.byteLength(message);
      const prepared = await prepareImageInputs(images, MAX_CHAT_CONTENT_BYTES - textBytes);
      this.promptRuntime(input);
      if (!this.isAttached(observer)) {
        throw new Error('Open the session before sending a follow-up.');
      }
      if (epoch !== this.queueEpoch || this.turn?.cancelRequested) {
        throw new Error('The turn stopped before it could accept the follow-up.');
      }
      const refs = prepared.blocks.flatMap((block) => (block.type === 'image' && block.image.url ? [block.image.url] : []));
      const prompt = { text: message, images: refs, clientMessageId, username };
      if (!this.turn && !this.followUps.hasWaiting) {
        await this.startPrompt(prompt, prepared);
        return 'started';
      }
      this.followUps.add({
        clientId: observer.clientId,
        bytes: textBytes + imageBytes(prepared.payloads),
        input: { prompt, images: prepared },
        display: { submissionId: randomUUID(), username, message, delivery: 'followUp', images: refs.length ? refs : undefined },
      });
      this.publishFollowUps();
      return 'queued';
    }, bytes);
  }

  recallFollowUp(submissionId: string, username: string): void {
    this.followUps.recall(submissionId, username);
    this.publishFollowUps();
  }

  restoreFollowUpDraft(observer: ExternalObserver): void {
    const send = this.observers.get(observer);
    if (send) {
      this.followUps.deliverDraft(observer.clientId, (draft) => send({ type: 'queued_drafts_restored', sessionId: this.id, ...draft }));
    }
  }

  private publishFollowUps(): void {
    this.publish({ type: 'session_chat', chat: this.followUps.snapshot() });
  }

  private recoverFollowUps(caller?: ExternalObserver, first?: FollowUp<PreparedFollowUp>): AbortResponseData {
    this.queueEpoch++;
    const wasWaiting = this.followUps.hasWaiting;
    this.followUps.recoverWaiting(first);
    if (wasWaiting) {
      this.publishFollowUps();
    }
    for (const observer of this.observers.keys()) {
      if (observer.clientId !== caller?.clientId) {
        this.restoreFollowUpDraft(observer);
      }
    }
    return caller ? this.followUps.takeDraft(caller.clientId) : { steering: [], followUp: [] };
  }

  private async startNextFollowUp(next: FollowUp<PreparedFollowUp>): Promise<void> {
    const admission = this.startPrompt(next.input.prompt, next.input.images, next);
    this.publishFollowUps();
    try {
      await admission;
    } catch (error) {
      this.publish({ type: 'agent_end', error: errorMessage(error) });
      this.settleTurn(false);
    }
  }

  private async startPrompt(input: ExternalPrompt, prepared?: PreparedImages, followUp?: FollowUp<PreparedFollowUp>): Promise<void> {
    const runtime = this.promptRuntime(input);
    if (this.turn) {
      throw new Error('An external turn is already in progress.');
    }
    const turn: ActiveTurn = {
      transcript: new ExternalTurnTranscript((event) => this.publish(event)),
      phase: 'admitting',
      cancelRequested: false,
      dispatched: false,
    };
    this.turn = turn;
    const admission = this.admitTurn(turn, input, prepared);
    turn.done = this.runTurn(turn, runtime, input.text, admission);
    try {
      await admission;
    } catch (error) {
      this.recoverFollowUps(undefined, followUp);
      throw error;
    }
  }

  private async admitTurn(turn: ActiveTurn, input: ExternalPrompt, prepared?: PreparedImages): Promise<AdmittedContext> {
    const record = this.savedRecord();
    const staged = this.runtime?.acceptsPromptContext === true && !input.text.trimStart().startsWith('/') ? record.stagedContext : undefined;
    const { payloads, blocks } = prepared ?? (await prepareImageInputs(input.images));
    if (staged?.length && Buffer.byteLength(input.text) + imageBytes(payloads) > MAX_CHAT_CONTENT_BYTES) {
      throw new Error('Chat message is too large to send with staged context.');
    }
    const context = staged?.length ? await readStagedContext(record) : undefined;
    this.scope.signal.throwIfAborted();
    const user = userMessage(input, blocks);
    await this.updateRecord((current) => ({
      ...current,
      messages: [...current.messages, user],
      turnPending: true,
      modified: new Date().toISOString(),
    }));
    turn.phase = 'running';
    this.publish({ type: 'agent_start' });
    this.publishUserMessage(user, input.clientMessageId);
    this.statusChanged(this);
    return { images: payloads, context, staged };
  }

  private publishUserMessage(message: PimoteAgentMessage, clientMessageId?: string): void {
    this.publish({ type: 'message_start', role: 'user', clientMessageId });
    this.publish({ type: 'message_end', message, clientMessageId });
  }

  private async runTurn(turn: ActiveTurn, runtime: ExternalHarnessSession, text: string, admission: Promise<AdmittedContext>): Promise<void> {
    let admitted: AdmittedContext;
    try {
      admitted = await admission;
    } catch {
      this.turn = undefined;
      return;
    }
    const user = this.record?.messages.at(-1);
    const result = await this.executeTurn(turn, runtime, text, admitted);
    turn.phase = 'settling';
    this.denyPermissions();
    turn.transcript.finish(result, turn.tokenUsage);
    let error = 'message' in result ? result.message : undefined;
    const previousUsage = this.record?.tokenUsage;
    try {
      await this.updateRecord((record) => ({
        ...record,
        messages: [...record.messages, ...turn.transcript.messages],
        tokenUsage: accumulateTokenUsage(record.tokenUsage, turn.tokenUsage),
        turnPending: false,
        modified: new Date().toISOString(),
      }));
      if (previousUsage !== this.record?.tokenUsage) {
        this.publish({ type: 'session_meta_updated', meta: this.meta() });
        if (!previousUsage) {
          this.broadcastSettings();
        }
      }
      if (turn.dispatched) {
        await this.captureTurnHistory(user, turn.transcript.messages);
      }
    } catch (error_) {
      error = `Could not save the external turn: ${errorMessage(error_)}`;
      console.error('[ExternalSessions]', error);
      this.fail(error);
    }
    this.turn = undefined;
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
    this.publish({ type: 'agent_settled', aborted, meta: this.meta() });
    this.statusChanged(this);
    if (!aborted) {
      void this.push({ reason: 'idle', lastAgentMessage });
    }
  }

  private async executeTurn(turn: ActiveTurn, runtime: ExternalHarnessSession, text: string, admitted: AdmittedContext): Promise<TurnResult> {
    const signal = this.scope.signal;
    try {
      signal.throwIfAborted();
      if (!turn.cancelRequested && this.changeHistory) {
        await this.changeHistory.recorder.ensureBaseline(this.id, this.folderPath, this.changeHistory.recordPath);
        signal.throwIfAborted();
      }
      if (turn.cancelRequested) {
        return { type: 'cancelled' };
      }
      if (admitted.staged?.length) {
        await this.updateRecord((record) => ({ ...record, stagedContext: undefined }));
        if (turn.cancelRequested || signal.aborted) {
          await this.updateRecord((record) => ({ ...record, stagedContext: admitted.staged }));
          signal.throwIfAborted();
          return { type: 'cancelled' };
        }
      }
      turn.dispatched = true;
      const outcome = await raceSignal(runtime.prompt(text, admitted.images, admitted.context), signal);
      if (turn.cancel) {
        await turn.cancel.catch(() => undefined);
      }
      signal.throwIfAborted();
      return outcome === 'failed' ? { type: 'failed', message: 'The external harness could not complete the turn.' } : { type: outcome };
    } catch (error) {
      if (turn.cancel) {
        await turn.cancel.catch(() => undefined);
      }
      if (signal.aborted) {
        return { type: 'interrupted', message: errorMessage(signal.reason) };
      }
      return { type: 'failed', message: errorMessage(error) };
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
    this.denyPermissions();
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
      await history.recorder.capture(this.id, source, { cwd: this.folderPath, sessionFilePath: history.recordPath });
    }
    await this.refreshGitMeta();
  }

  async refreshObservedGit(): Promise<void> {
    if (this.isObserved && (await this.refreshGitMeta()) && this.isObserved) {
      this.statusChanged(this);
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
      const gitScope = await recorder.getGitScope(this.folderPath);
      if (signal.aborted) {
        return false;
      }
      const gitBranch = gitScope === 'checkout' ? await getGitBranch(this.folderPath) : null;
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
    return { gitBranch: null, ...this.git, contextUsage: this.contextUsage, tokenUsage: this.record?.tokenUsage };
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
    return (await completeFileRefs({ prefix, cwd: this.folderPath })).items;
  }

  async selectModel(provider: string, modelId: string): Promise<SessionState['model']> {
    if (provider !== this.harnessLabel) {
      throw new Error('The harness does not offer that model.');
    }
    await this.changeSelection(this.runtime?.models, modelId, 'model');
    return this.currentModel();
  }

  async selectThinkingLevel(level: string): Promise<string> {
    await this.changeSelection(this.runtime?.thinking, level, 'thinking level');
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

  private async changeSelection(setting: ExternalHarnessSession['models'], id: string, name: string): Promise<void> {
    if (!this.isOpen) {
      throw new Error(CLOSED);
    }
    if (!setting?.snapshot()?.available.some((choice) => choice.id === id)) {
      throw new Error(`The harness does not offer that ${name}.`);
    }
    if (this.turn || this.changingSetting || this.forking || this.staging) {
      throw new Error('Wait for the current session operation to finish.');
    }
    this.changingSetting = true;
    try {
      await raceSignal(setting.select(id), this.scope.signal);
    } finally {
      this.changingSetting = false;
      if (this.isOpen) {
        this.broadcastSettings();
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
      features.push('stageContext');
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
    if (this.turn || this.changingSetting || this.forking || this.staging) {
      throw new Error('Wait for the session to become idle before forking.');
    }
    const record = this.savedRecord();
    const latest = record.messages.at(-1);
    if (latest?.role !== 'assistant' || latest.entryId !== entryId || latest.aborted || latest.errorMessage) {
      throw new Error('Only the final assistant message can fork this conversation.');
    }
    this.forking = true;
    try {
      const externalId = await raceSignal(runtime.forkConversation(), this.scope.signal);
      if (typeof externalId !== 'string' || !externalId.trim() || externalId === record.externalId) {
        throw new Error('The harness did not return a distinct fork ID.');
      }
      const now = new Date().toISOString();
      const staged = new Set(record.stagedContext?.map(({ entryId }) => entryId));
      const messages = record.messages.filter(({ entryId }) => !entryId || !staged.has(entryId));
      return { ...record, id, externalId, name: undefined, created: now, modified: now, messages, stagedContext: undefined };
    } finally {
      this.forking = false;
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
        this.statusChanged(this);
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
      this.statusChanged(this);
    }
  }

  folderActivity(): FolderLiveSession | null {
    return this.isOpen ? { status: this.isStreaming ? 'working' : 'idle', needsAttention: this.needsAttention } : null;
  }

  summary(): SessionInfo {
    return summary(this.savedRecord(), this.folderActivity()?.status ?? null, this.isOpen ? this.features() : EXTERNAL_BASE_FEATURES);
  }

  private get isStreaming(): boolean {
    return this.turn !== undefined && this.turn.phase !== 'admitting';
  }

  sync(after?: number, replayId?: string): SessionSurfaceSync {
    const record = this.savedRecord();
    const transcript = this.isStreaming ? this.turn?.transcript : undefined;
    // While the turn settles, the durable write and the live projection can overlap.
    const messages = transcript && record.turnPending ? [...record.messages, ...transcript.messages] : [...record.messages];
    const promptCommands = this.currentPromptCommands();
    const state: SessionState = {
      harnessId: this.harnessId,
      harnessLabel: this.harnessLabel,
      sessionId: this.id,
      sessionFile: undefined,
      cwd: this.folderPath,
      sessionName: record.name ?? record.harnessTitle,
      contextUsage: this.contextUsage,
      tokenUsage: record.tokenUsage,
      ...this.settings(promptCommands),
      promptCommands,
      isStreaming: this.isStreaming,
      isCompacting: false,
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
      chat: this.followUps.snapshot(),
      streamingMessage: transcript?.streamingMessage,
      runningToolCallIds: transcript?.runningToolCallIds,
    };
    return { cursor, replayId: currentReplayId, state, snapshot };
  }
}

interface ExternalSessionOperation {
  completion: Promise<void>;
  openingFolder?: string;
}

function containsFolder(base: string, folderPath: string): boolean {
  const folder = resolve(folderPath);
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

  liveManagementSummaries(): Array<FolderLiveSession & { sessionId: string; folderPath: string }> {
    return [...this.slots.values()].flatMap((slot) => {
      const activity = slot.folderActivity();
      return activity ? [{ sessionId: slot.id, folderPath: slot.folderPath, ...activity }] : [];
    });
  }

  folderActivity(folderPath: string): Array<FolderLiveSession> {
    return [...this.slots.values()].flatMap((slot) => {
      const activity = slot.folderPath === folderPath ? slot.folderActivity() : null;
      return activity ? [activity] : [];
    });
  }

  list(folderPath: string, includeArchived: boolean): Array<SessionInfo> {
    return Array.from(this.records.values())
      .filter((record) => record.folderPath === folderPath && (includeArchived || !record.archived))
      .map((record) => this.summaryFor(record))
      .sort((a, b) => b.modified.localeCompare(a.modified));
  }

  private summaryFor(record: ExternalSessionRecord): SessionInfo {
    return this.getLive(record.id)?.summary() ?? summary(record);
  }

  create(folderPath: string, harnessId: string): Promise<ExternalSlot> {
    const id = `external-${randomUUID()}`;
    return this.serialize(
      id,
      async () => {
        this.assertRunning();
        const harness = this.findHarness(harnessId);
        return this.open({ id, folderPath, harnessId, harnessLabel: harness.label }, harness);
      },
      folderPath,
    );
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
      return { sessionId: record.id, folderPath: record.folderPath };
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

  private openExisting(id: string, { allowArchived, prepare }: { allowArchived: boolean; prepare?: PrepareResume }): Promise<ResumeResult | undefined> {
    return this.serialize(
      id,
      async () => {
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
          await prepare(saved.folderPath);
          this.assertRunning();
        }
        const slot = await this.open(saved, this.findHarness(saved.harnessId), saved);
        return { slot, alreadyOpen: false, wasArchived: saved.archived };
      },
      this.records.get(id)?.folderPath,
    );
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

  close(id: string): Promise<void> {
    return this.serialize(id, () => this.retire(id));
  }

  async closeIdleSessionsAt(paths: ReadonlyArray<string>): Promise<ReadonlyArray<string>> {
    const bases = paths.map((path) => resolve(path));
    const stillHosted = new Set(this.openingFolders());
    const candidates = [...this.slots.values()].filter((slot) => bases.some((base) => containsFolder(base, slot.folderPath)));
    await Promise.all(
      candidates.map(async (slot) => {
        if (!(await this.closeIdleSlot(slot))) {
          stillHosted.add(slot.folderPath);
        }
      }),
    );

    // Opens can start while an unrelated slot is retiring.
    const hosted = [...stillHosted, ...this.openingFolders(), ...Array.from(this.slots.values(), (slot) => slot.folderPath)];
    return paths.filter((_, index) => hosted.some((folderPath) => containsFolder(bases[index], folderPath)));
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

  async archive(id: string, folderPath: string, archived: boolean): Promise<boolean> {
    return (await this.updateArchive(id, archived, folderPath)) !== undefined;
  }

  archiveForManager(id: string): Promise<ArchiveResult | undefined> {
    return this.updateArchive(id, true);
  }

  private updateArchive(id: string, archived: boolean, folderPath?: string): Promise<ArchiveResult | undefined> {
    return this.serialize(id, async () => {
      this.assertRunning();
      const record = this.records.get(id);
      if (!record || (folderPath !== undefined && record.folderPath !== folderPath)) {
        return undefined;
      }
      let closedRuntime = false;
      if (record.archived !== archived) {
        if (archived) {
          closedRuntime = this.getLive(id) !== undefined;
          await this.retire(id);
        }
        await this.save({ ...this.requireRecord(id), archived });
      }
      return { folderPath: record.folderPath, closedRuntime };
    });
  }

  rename(id: string, folderPath: string, name: string): Promise<boolean> {
    return this.serialize(id, async () => {
      this.assertRunning();
      const record = this.records.get(id);
      if (!record || record.folderPath !== folderPath) {
        return false;
      }
      const slot = this.getLive(id);
      if (slot) {
        await slot.rename(name);
      } else {
        await this.retire(id);
        await this.save({ ...this.requireRecord(id), name });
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

  private async open(identity: SlotIdentity, harness: ExternalHarness, record?: ExternalSessionRecord): Promise<ExternalSlot> {
    const slot = new LiveExternalSlot(
      identity,
      record,
      (updated) => this.save(updated),
      this.options.registerMcp,
      (changed) => {
        try {
          this.options.onStatusChange?.(changed);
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
    );
    this.slots.set(identity.id, slot);
    try {
      await slot.open(harness);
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
