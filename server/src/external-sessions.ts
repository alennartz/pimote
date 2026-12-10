import { randomUUID } from 'node:crypto';
import type { ExternalHarness, ExternalHarnessEvent, ExternalHarnessSession, ExternalMcpServer, ExternalModel, ExternalPermissionRequest } from '@pimote/sdk/pimote';
import type { ExtensionUiRequestEvent, ExtensionUiResponseValue, PimoteAgentMessage, PimoteEvent, SessionInfo, SessionState } from '../../shared/dist/index.js';
import { raceSignal } from './concurrency.js';
import { EventBuffer } from './event-buffer.js';
import { ExternalSessionStorage } from './external-session-storage.js';
import type { ExternalSessionRecord } from './external-session-storage.js';
import { ExternalTurnTranscript, interruptedMessage } from './external-session-transcript.js';
import type { ExternalSessionEvent, TurnResult } from './external-session-transcript.js';
import type { SessionSurfaceSync } from './session-surface.js';

interface ExternalPrompt {
  text: string;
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
  pendingPermissions(): Iterable<ExtensionUiRequestEvent>;
  answer(id: string, value: ExtensionUiResponseValue): void;
  prompt(prompt: ExternalPrompt): Promise<void>;
  cancel(): Promise<void>;
  availableModels(): Array<NonNullable<SessionState['model']>>;
  selectModel(provider: string, modelId: string): Promise<SessionState['model']>;
  rename(name: string): Promise<void>;
  summary(): SessionInfo;
}

interface ExternalSessionsOptions {
  directory: string;
  harnesses: () => ReadonlyArray<ExternalHarness>;
  registerMcp: (signal: AbortSignal) => ExternalMcpServer;
  onStatusChange?: (slot: ExternalSlot) => void;
}

type SlotIdentity = Pick<ExternalSessionRecord, 'id' | 'folderPath' | 'harnessId' | 'harnessLabel'>;

interface ActiveTurn {
  transcript: ExternalTurnTranscript;
  done?: Promise<void>;
  phase: 'admitting' | 'running' | 'settling';
  cancelRequested: boolean;
  dispatched: boolean;
  cancel?: Promise<void>;
}

const ALLOW = 'Allow once';
const DENY = 'Deny';
const CLOSED = 'External session closed.';
const INTERRUPTED = 'The server stopped before this turn finished.';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summary(record: ExternalSessionRecord, liveStatus: SessionInfo['liveStatus'] = null): SessionInfo {
  return {
    id: record.id,
    harnessId: record.harnessId,
    harnessLabel: record.harnessLabel,
    name: record.name,
    created: record.created,
    modified: record.modified,
    messageCount: record.messages.length,
    firstMessage: record.messages.find((row) => row.role === 'user')?.content.find((block) => block.type === 'text')?.text,
    archived: record.archived,
    liveStatus,
    cwd: record.folderPath,
  };
}

class LiveExternalSlot implements ExternalSlot {
  readonly id: string;
  readonly folderPath: string;
  readonly harnessId: string;
  readonly harnessLabel: string;
  private readonly scope = new AbortController();
  private readonly buffer = new EventBuffer(512);
  private readonly observers = new Map<ExternalObserver, (event: PimoteEvent) => boolean>();
  private readonly permissions = new Map<string, { event: ExtensionUiRequestEvent; resolve: (allowed: boolean) => void }>();
  private record: ExternalSessionRecord | undefined;
  private runtime: ExternalHarnessSession | undefined;
  private ready = false;
  private turn?: ActiveTurn;
  private selectingModel = false;
  private writes = Promise.resolve();
  private disposal?: Promise<void>;

  constructor(
    identity: SlotIdentity,
    record: ExternalSessionRecord | undefined,
    private readonly save: (record: ExternalSessionRecord) => Promise<void>,
    private readonly registerMcp: ExternalSessionsOptions['registerMcp'],
    private readonly statusChanged: (slot: ExternalSlot) => void,
    private readonly retire: () => void,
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
    const runtime = await harness.open({
      cwd: this.folderPath,
      externalId,
      signal,
      mcpServers: [this.registerMcp(signal)],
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
    signal.throwIfAborted();
    this.ready = true;
    this.statusChanged(this);
  }

  abortOpening(): void {
    if (!this.ready) {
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
    this.denyPermissions();
    await this.turn?.done;
    await this.writes;
    try {
      await this.runtime?.dispose();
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
    });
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
    if (event.type === 'models_changed') {
      if (!this.selectingModel) {
        this.broadcastModel();
      }
    } else if (this.turn?.phase === 'running' && this.turn.dispatched) {
      this.turn.transcript.emit(event);
    }
  }

  async prompt(input: ExternalPrompt): Promise<void> {
    const runtime = this.runtime;
    if (!this.isOpen || !runtime) {
      throw new Error(CLOSED);
    }
    if (this.turn) {
      throw new Error('An external turn is already in progress.');
    }
    if (this.selectingModel) {
      throw new Error('Wait for the model change to finish.');
    }
    if (!input.text.trim()) {
      throw new Error('The prompt is empty.');
    }
    const turn: ActiveTurn = {
      transcript: new ExternalTurnTranscript((event) => this.publish(event)),
      phase: 'admitting',
      cancelRequested: false,
      dispatched: false,
    };
    this.turn = turn;
    const admission = this.admitTurn(turn, input);
    turn.done = this.runTurn(turn, runtime, input.text, admission);
    await admission;
  }

  private async admitTurn(turn: ActiveTurn, { text, clientMessageId, username }: ExternalPrompt): Promise<void> {
    const user: PimoteAgentMessage = { role: 'user', entryId: randomUUID(), username, content: [{ type: 'text', text }] };
    await this.updateRecord((record) => ({
      ...record,
      messages: [...record.messages, user],
      turnPending: true,
      modified: new Date().toISOString(),
    }));
    turn.phase = 'running';
    this.publish({ type: 'agent_start' });
    this.publish({ type: 'message_start', role: 'user', clientMessageId });
    this.publish({ type: 'message_end', message: user, clientMessageId });
    this.statusChanged(this);
  }

  private async runTurn(turn: ActiveTurn, runtime: ExternalHarnessSession, text: string, admission: Promise<void>): Promise<void> {
    try {
      await admission;
    } catch {
      this.turn = undefined;
      return;
    }
    const result = await this.executeTurn(turn, runtime, text);
    turn.phase = 'settling';
    this.denyPermissions();
    turn.transcript.finish(result);
    let error = 'message' in result ? result.message : undefined;
    try {
      await this.updateRecord((record) => ({
        ...record,
        messages: [...record.messages, ...turn.transcript.messages],
        turnPending: false,
        modified: new Date().toISOString(),
      }));
    } catch (error_) {
      error = `Could not save the external turn: ${errorMessage(error_)}`;
      console.error('[ExternalSessions]', error);
      this.fail(error);
    }
    this.turn = undefined;
    this.publish({ type: 'agent_end', error });
    this.publish({ type: 'agent_settled', aborted: result.type === 'cancelled' });
    this.statusChanged(this);
  }

  private async executeTurn(turn: ActiveTurn, runtime: ExternalHarnessSession, text: string): Promise<TurnResult> {
    const signal = this.scope.signal;
    try {
      signal.throwIfAborted();
      if (turn.cancelRequested) {
        return { type: 'cancelled' };
      }
      turn.dispatched = true;
      const outcome = await raceSignal(runtime.prompt(text), signal);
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

  async cancel(): Promise<void> {
    const turn = this.turn;
    const runtime = this.runtime;
    if (!turn || turn.phase === 'settling' || !runtime || !this.isOpen) {
      return;
    }
    turn.cancelRequested = true;
    if (turn.dispatched && !turn.cancel) {
      turn.cancel = raceSignal(
        Promise.resolve().then(() => runtime.cancel()),
        this.scope.signal,
      );
    }
    this.denyPermissions();
    await turn.cancel;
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

  async selectModel(provider: string, modelId: string): Promise<SessionState['model']> {
    const models = this.runtime?.models;
    if (!this.isOpen) {
      throw new Error(CLOSED);
    }
    if (!models?.snapshot()) {
      throw new Error('This harness does not offer model selection.');
    }
    if (provider !== this.harnessLabel || !this.availableModels().some(({ id }) => id === modelId)) {
      throw new Error('The harness does not offer that model.');
    }
    if (this.turn || this.selectingModel) {
      throw new Error('Wait for the turn or model change to finish.');
    }
    this.selectingModel = true;
    try {
      await raceSignal(models.select(modelId), this.scope.signal);
      return this.currentModel();
    } finally {
      this.selectingModel = false;
      if (this.isOpen) {
        this.broadcastModel();
      }
    }
  }

  private broadcastModel(): void {
    this.broadcast({
      type: 'session_settings_changed',
      sessionId: this.id,
      model: this.currentModel(),
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      autoCompactionEnabled: false,
    });
  }

  async rename(name: string): Promise<void> {
    if (!this.isOpen) {
      throw new Error(CLOSED);
    }
    await this.updateRecord((record) => ({ ...record, name }));
  }

  private updateRecord(update: (record: ExternalSessionRecord) => ExternalSessionRecord): Promise<void> {
    const write = this.writes.then(async () => {
      const record = update(this.savedRecord());
      await this.save(record);
      this.record = record;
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

  summary(): SessionInfo {
    return summary(this.savedRecord(), this.isOpen ? (this.isStreaming ? 'working' : 'idle') : null);
  }

  private get isStreaming(): boolean {
    return this.turn !== undefined && this.turn.phase !== 'admitting';
  }

  sync(after?: number, replayId?: string): SessionSurfaceSync {
    const record = this.savedRecord();
    const transcript = this.isStreaming ? this.turn?.transcript : undefined;
    // While the turn settles, the durable write and the live projection can overlap.
    const messages = transcript && record.turnPending ? [...record.messages, ...transcript.messages] : [...record.messages];
    const state: SessionState = {
      harnessId: this.harnessId,
      harnessLabel: this.harnessLabel,
      sessionId: this.id,
      sessionFile: undefined,
      cwd: this.folderPath,
      sessionName: record.name,
      model: this.currentModel(),
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      autoCompactionEnabled: false,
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
    const snapshot = { cursor, replayId: currentReplayId, state, messages, streamingMessage: transcript?.streamingMessage, runningToolCallIds: transcript?.runningToolCallIds };
    return { cursor, replayId: currentReplayId, state, snapshot };
  }
}

export class ExternalSessions {
  private readonly records = new Map<string, ExternalSessionRecord>();
  private readonly slots = new Map<string, LiveExternalSlot>();
  private readonly operations = new Map<string, Promise<void>>();
  private shutdownTask?: Promise<void>;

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

  summaries(): Array<SessionInfo> {
    return Array.from(this.records.values(), (record) => this.summaryFor(record));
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
    return this.serialize(id, async () => {
      this.assertRunning();
      const harness = this.findHarness(harnessId);
      return this.open({ id, folderPath, harnessId, harnessLabel: harness.label }, harness);
    });
  }

  reopen(id: string): Promise<ExternalSlot> {
    return this.serialize(id, async () => {
      this.assertRunning();
      const record = this.records.get(id);
      if (!record) {
        throw new Error('External session not found.');
      }
      if (record.archived) {
        throw new Error('session_archived');
      }
      const live = this.getLive(id);
      if (live) {
        return live;
      }
      await this.retire(id);
      this.assertRunning();
      const saved = this.requireRecord(id);
      return this.open(saved, this.findHarness(saved.harnessId), saved);
    });
  }

  getLive(id: string): ExternalSlot | undefined {
    const slot = this.slots.get(id);
    return slot?.isOpen ? slot : undefined;
  }

  detach(observer: ExternalObserver): void {
    for (const slot of this.slots.values()) {
      slot.detach(observer);
    }
  }

  close(id: string): Promise<void> {
    return this.serialize(id, () => this.retire(id));
  }

  archive(id: string, folderPath: string, archived: boolean): Promise<boolean> {
    return this.serialize(id, async () => {
      this.assertRunning();
      const record = this.records.get(id);
      if (!record || record.folderPath !== folderPath) {
        return false;
      }
      if (record.archived === archived) {
        return true;
      }
      if (archived) {
        await this.retire(id);
      }
      await this.save({ ...this.requireRecord(id), archived });
      return true;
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
      slot.abortOpening();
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
    );
    this.slots.set(identity.id, slot);
    try {
      await slot.open(harness);
      if (!slot.isOpen) {
        throw new Error(CLOSED);
      }
      return slot;
    } catch (error) {
      await this.retire(identity.id);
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

  private serialize<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.operations.get(id) ?? Promise.resolve()).then(operation);
    const completion = result.then(
      () => undefined,
      () => undefined,
    );
    this.operations.set(id, completion);
    void completion.then(() => {
      if (this.operations.get(id) === completion) {
        this.operations.delete(id);
      }
    });
    return result;
  }
}
