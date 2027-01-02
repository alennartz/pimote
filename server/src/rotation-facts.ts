import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AgentSession, AgentSessionEvent, SessionManager } from '@earendil-works/pi-coding-agent';
import { CONVERSATION_MESSAGE_TYPE, isWorkItemState } from '../../shared/dist/index.js';
import type { RotationFact, WorkItemState } from '../../shared/dist/index.js';
import type { SettledReply } from './conversation-history.js';
import { readChatPost, stagedChatPosts } from './conversation-chat-posts.js';

const SAVE_RETRY_MS = [100, 500, 2000, 5000, 15_000];

type Landed = Readonly<Record<string, string>>;

export interface GoalAssessment {
  taskGoalComplete: boolean;
  assessedGoalVersion: number;
}

export type WorkFact = RotationFact & Partial<GoalAssessment>;

interface SavedWork {
  fact: WorkFact;
  file?: string;
  anchor: string;
  landed?: Landed;
  agent?: { created: number; messageCount: number };
}

export type WorkRuntimeToken = SessionManager | { readonly kind: 'external-work-token' };

export interface WorkConversationRuntime {
  readonly id: string;
  readonly cwd: string;
  readonly file?: string;
  readonly token: WorkRuntimeToken;
  branch(): { anchor: string; since: number; started: boolean };
  isRunning(): boolean;
  hasPendingInput(): boolean;
  hasPendingChildren(): boolean;
  hasStagedPosts(): boolean;
  settledReply(anchor: string): SettledReply | undefined;
}

interface LiveWork {
  id: string;
  runtime: WorkConversationRuntime;
  anchor: string;
  started: boolean;
  running: boolean;
  compacting: boolean;
  awaitingInput: boolean;
  pending: boolean;
  declaration?: { landed: Landed; assessment?: Partial<GoalAssessment> };
}

function phase(work: LiveWork): WorkItemState {
  if (work.awaitingInput) {
    return 'blocked';
  }
  if (work.running || work.compacting) {
    return 'active';
  }
  if (work.pending) {
    return 'blocked';
  }
  if (!work.started) {
    return 'new';
  }
  return work.declaration ? 'done' : 'blocked';
}

// Identity, model and extension metadata can change without changing the assignment.
function branchWork(manager: SessionManager) {
  let last = manager.getLeafEntry();
  while (last) {
    const message = last.type === 'message' && (last.message.role === 'user' || last.message.role === 'assistant');
    const post = last.type === 'custom' && readChatPost(last);
    if (message || (last.type === 'custom_message' && last.customType === CONVERSATION_MESSAGE_TYPE) || (post && !post.author)) {
      break;
    }
    last = last.parentId ? manager.getEntry(last.parentId) : undefined;
  }
  const created = manager.getHeader()?.timestamp;
  const anchor = JSON.stringify([manager.getCwd(), created, last?.id, last?.timestamp]);
  const since = Date.parse(last?.timestamp ?? created ?? '') || Date.now();
  return { anchor, since, started: !!last };
}

function object(value: unknown): value is object {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

type StoredFact = Omit<WorkFact, 'phase'> & { phase: WorkItemState | 'draft' | 'working' | 'waiting' };

function savedWork(value: unknown): value is Omit<SavedWork, 'fact'> & { fact: StoredFact } {
  if (!object(value) || !('fact' in value) || !object(value.fact)) {
    return false;
  }
  const { fact } = value;
  return (
    'anchor' in value &&
    typeof value.anchor === 'string' &&
    (!('file' in value) || typeof value.file === 'string') &&
    (!('agent' in value) ||
      (object(value.agent) &&
        'created' in value.agent &&
        Number.isSafeInteger(value.agent.created) &&
        'messageCount' in value.agent &&
        Number.isSafeInteger(value.agent.messageCount))) &&
    'phase' in fact &&
    (isWorkItemState(fact.phase) || fact.phase === 'draft' || fact.phase === 'working' || fact.phase === 'waiting') &&
    'revision' in fact &&
    typeof fact.revision === 'string' &&
    'since' in fact &&
    Number.isSafeInteger(fact.since) &&
    (!('taskGoalComplete' in fact) || typeof fact.taskGoalComplete === 'boolean') &&
    (!('assessedGoalVersion' in fact) || Number.isSafeInteger(fact.assessedGoalVersion)) &&
    (!('landed' in value) || (object(value.landed) && Object.values(value.landed).every((sha: unknown) => typeof sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha))))
  );
}

/** Work belongs to a root conversation, never a viewer or an observer connection. */
export class RotationFacts {
  private readonly saved = new Map<string, SavedWork>();
  private readonly live = new Map<string, LiveWork>();
  private dirty = false;
  private writing?: Promise<void>;
  private scheduled?: ReturnType<typeof setTimeout>;
  private retries = 0;

  constructor(
    private readonly file: string,
    private readonly changed: (id: string, workspacePath?: string) => void,
  ) {}

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return;
      }
      throw error;
    }
    const entries: unknown = JSON.parse(raw);
    if (!object(entries)) {
      throw new Error('Invalid rotation facts');
    }
    for (const [id, entry] of Object.entries(entries)) {
      if (!savedWork(entry)) {
        continue;
      }
      // Renames preserve the clock and revision. Only an interrupted run changes state at boot.
      const { phase } = entry.fact;
      const fact: WorkFact =
        phase === 'working' || phase === 'active'
          ? { phase: 'blocked', since: Date.now(), revision: randomUUID() }
          : { ...entry.fact, phase: phase === 'draft' ? 'new' : phase === 'waiting' ? 'blocked' : phase };
      this.dirty ||= phase !== fact.phase;
      this.saved.set(id, { ...entry, fact });
    }
    await this.flush();
  }

  /** Boot sweep uses the complete conversation inventory, including archived records. */
  async gc(validConversationIds: ReadonlySet<string>): Promise<void> {
    for (const id of this.saved.keys()) {
      if (!validConversationIds.has(id) && !this.live.has(id)) {
        this.saved.delete(id);
        this.dirty = true;
      }
    }
    await this.flush();
  }

  get(id: string): WorkFact | undefined {
    return this.saved.get(id)?.fact;
  }

  agentSummary(id: string) {
    return this.saved.get(id)?.agent;
  }

  recordTeam(id: string, active: boolean): void {
    const phase = active ? 'active' : 'blocked';
    if (this.saved.get(id)?.fact.phase === phase) {
      return;
    }
    this.saved.set(id, { anchor: id, fact: { phase, revision: randomUUID(), since: Date.now() } });
    this.invalidate(id);
  }

  recordAgent(id: string, folder: string, phase: WorkItemState, messageCount: number): void {
    const previous = this.saved.get(id);
    if (previous?.fact.phase === phase && previous.agent?.messageCount === messageCount) {
      return;
    }
    const now = Date.now();
    this.saved.set(id, {
      anchor: folder,
      fact: { phase, revision: randomUUID(), since: now },
      agent: { created: previous?.agent?.created ?? now, messageCount },
    });
    this.invalidate(id, folder);
  }

  /** Only a reply at the current branch tip, never text from an earlier assignment. */
  settlement(id: string) {
    const work = this.live.get(id);
    if (!work || work.running || work.compacting || work.awaitingInput || work.pending) {
      return;
    }
    return work.runtime.settledReply(work.anchor);
  }

  landed(id: string): Landed | undefined {
    const saved = this.saved.get(id);
    return saved?.fact.phase === 'done' ? saved.landed : undefined;
  }

  clear(id: string): void {
    const path = this.live.get(id)?.runtime.cwd;
    this.live.delete(id);
    if (this.saved.delete(id)) {
      this.invalidate(id, path);
    }
  }

  declare(manager: SessionManager, landed: Landed, assessment?: GoalAssessment): void {
    this.declareRuntime(manager.getSessionId(), manager, landed, assessment);
  }

  declareRuntime(id: string, token: WorkRuntimeToken, landed: Landed, assessment?: GoalAssessment): void {
    const work = this.live.get(id);
    if (!work || work.runtime.token !== token || !work.running) {
      throw new Error('Only the running coding conversation can declare Done.');
    }
    if (work.awaitingInput || work.pending || work.runtime.hasPendingInput()) {
      throw new Error('Resolve pending input before declaring completion.');
    }
    if (work.runtime.hasPendingChildren()) {
      throw new Error('Wait for all child agents and resolve held results before declaring completion.');
    }
    work.declaration = { landed, assessment };
    this.publish(work, true);
  }

  bindRuntime(runtime: WorkConversationRuntime, { replaced = false }: { replaced?: boolean } = {}) {
    const { id } = runtime;
    const branch = runtime.branch();
    const saved = this.saved.get(id);
    const same = !replaced && saved && saved.anchor === branch.anchor && saved.file === runtime.file;
    const pending = runtime.hasStagedPosts();
    const running = runtime.isRunning();
    const work: LiveWork = {
      id,
      runtime,
      running,
      compacting: false,
      started: branch.started || running,
      anchor: branch.anchor,
      awaitingInput: false,
      pending,
      declaration:
        same && saved.fact.phase === 'done' && !pending && !running
          ? { landed: saved.landed ?? {}, assessment: { taskGoalComplete: saved.fact.taskGoalComplete, assessedGoalVersion: saved.fact.assessedGoalVersion } }
          : undefined,
    };
    this.live.set(id, work);
    this.publish(work, !same, same ? undefined : branch.since);

    const current = () => this.live.get(id) === work;
    const newWork = () => {
      work.started = true;
      work.declaration = undefined;
      this.publish(work, true);
    };
    return {
      started: () => {
        if (!current() || work.running) {
          return;
        }
        work.running = true;
        newWork();
      },
      userInput: () => {
        if (current() && work.declaration) {
          newWork();
        }
      },
      compacting: (active: boolean, clearDone = false) => {
        if (!current()) {
          return;
        }
        work.compacting = active;
        if (clearDone) {
          work.declaration = undefined;
        }
        this.publish(work);
      },
      settled: (aborted: boolean) => {
        if (!current()) {
          return;
        }
        work.running = false;
        work.anchor = runtime.branch().anchor;
        if (work.declaration && (aborted || work.awaitingInput || work.pending || runtime.hasPendingInput() || runtime.hasPendingChildren())) {
          work.declaration = undefined;
        }
        this.publish(work);
      },
      input: (waiting: boolean) => {
        if (!current()) {
          return;
        }
        work.awaitingInput = waiting;
        this.publish(work, true);
      },
      pending: (pending: boolean) => {
        if (!current()) {
          return;
        }
        work.pending = pending;
        if (pending) {
          work.anchor = runtime.branch().anchor;
          newWork();
        } else {
          this.publish(work);
        }
      },
      dispatch: () => {
        if (!current()) {
          return false;
        }
        work.running ||= runtime.isRunning();
        newWork();
        return true;
      },
      reset: () => {
        if (!current()) {
          return;
        }
        const next = runtime.branch();
        work.anchor = next.anchor;
        work.pending = runtime.hasStagedPosts();
        work.started = next.started;
        work.declaration = undefined;
        this.publish(work, true, next.since);
      },
      close: () => {
        if (!current()) {
          return;
        }
        if (work.running || work.compacting || work.awaitingInput) {
          work.compacting = false;
          work.running = false;
          work.declaration = undefined;
          this.publish(work);
        }
        this.live.delete(id);
        if (work.awaitingInput) {
          // The phase can remain Blocked even though every live question just expired.
          this.changed(id, runtime.cwd);
        }
      },
    };
  }

  bind(session: AgentSession, { replaced, hasPendingChildren }: { replaced: boolean; hasPendingChildren: () => boolean }) {
    const binding = this.bindRuntime(
      {
        id: session.sessionId,
        cwd: session.sessionManager.getCwd(),
        file: session.sessionFile,
        token: session.sessionManager,
        branch: () => branchWork(session.sessionManager),
        isRunning: () => session.isStreaming,
        hasPendingInput: () => session.pendingMessageCount > 0,
        hasPendingChildren,
        hasStagedPosts: () => stagedChatPosts(session.sessionManager.getBranch()).some((post) => !post.author),
        settledReply: (anchor) => {
          const last = session.messages.at(-1);
          if (last?.role !== 'assistant' || last.stopReason === 'aborted' || last.stopReason === 'toolUse') {
            return undefined;
          }
          const text = last.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
          return { anchor, message: text || last.errorMessage };
        },
      },
      { replaced },
    );
    return {
      event: (event: AgentSessionEvent) => {
        if (event.type === 'agent_start') {
          binding.started();
        } else if (event.type === 'message_start') {
          const { message } = event;
          if (message.role === 'user' || (message.role === 'custom' && message.customType === CONVERSATION_MESSAGE_TYPE)) {
            binding.userInput();
          }
        } else if (event.type === 'compaction_start' && event.reason === 'manual') {
          binding.compacting(true);
        } else if (event.type === 'compaction_end' && event.reason === 'manual') {
          binding.compacting(false, !!event.result);
        } else if (event.type === 'agent_settled') {
          binding.settled(event.aborted);
        }
      },
      input: binding.input,
      pending: binding.pending,
      dispatch: binding.dispatch,
      reset: binding.reset,
      close: binding.close,
    };
  }

  private publish(work: LiveWork, revise = false, initialSince?: number): void {
    const { id, runtime } = work;
    const previous = this.saved.get(id)?.fact;
    const next = phase(work);
    if (!revise && previous?.phase === next) {
      return;
    }
    const since = initialSince ?? (previous?.phase === next ? previous.since : Date.now());
    const done = next === 'done' ? work.declaration : undefined;
    this.saved.set(id, {
      fact: { phase: next, revision: randomUUID(), since, ...done?.assessment },
      anchor: work.anchor,
      file: runtime.file,
      landed: done?.landed,
    });
    this.invalidate(id, runtime.cwd);
  }

  private invalidate(id: string, path?: string): void {
    this.scheduleSave();
    this.changed(id, path);
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (!this.writing && !this.scheduled) {
      this.retries = 0;
      this.scheduleFlush(25);
    }
  }

  private scheduleFlush(delay: number): void {
    this.scheduled = setTimeout(() => {
      void this.flush().catch((error: unknown) => console.error('[rotation] Could not save work state:', error));
    }, delay);
    this.scheduled.unref();
  }

  /** Drain pending changes now, including changes received during the previous write. */
  flush(): Promise<void> {
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
    if (!this.dirty) {
      return this.writing ?? Promise.resolve();
    }
    this.writing ??= this.save();
    return this.writing;
  }

  private async save(): Promise<void> {
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.file), { recursive: true });
      while (this.dirty) {
        this.dirty = false;
        await writeFile(temp, JSON.stringify(Object.fromEntries(this.saved)), { mode: 0o600 });
        await rename(temp, this.file);
        this.retries = 0;
      }
    } catch (error) {
      this.dirty = true;
      await unlink(temp).catch(() => undefined);
      const delay = SAVE_RETRY_MS[this.retries++];
      if (delay !== undefined) {
        this.scheduleFlush(delay);
      }
      throw error;
    } finally {
      this.writing = undefined;
    }
  }
}
