import { createHash, randomUUID } from 'node:crypto';
import { archivePark, compareWork, workState } from '../../shared/dist/index.js';
import type { RotationAction, RotationArchive, RotationEvent, RotationFact, RotationPark, RotationRow, RotationSnapshot } from '../../shared/dist/index.js';
import { assertArchivable, canArchiveConversation, conversationPreferences, conversationRow, ConversationWorkSource } from './conversations/work-source.js';
import type { ConversationWork } from './conversations/work-source.js';
import { WorkQueue } from './work-queue/index.js';
import { mapWithConcurrency } from './concurrency.js';
import { TaskPreservationRequiredError } from './task-workspaces.js';
import type { UserProfiles } from './user-profiles.js';

type Archive = Extract<RotationAction, { op: 'archive' }>;
type Advance = Extract<RotationEvent, { type: 'rotation_advance' }>;
type Tasks = RotationSnapshot['tasks'];
interface RotationPorts {
  profiles: UserProfiles;
  teamName?(id: string): string | undefined;
  scheduleFollowUp?(user: string, source: string, path: string, message: string): Promise<string>;
  facts: { get(id: string): RotationFact | undefined };
  tasks(): Tasks;
  cleanup: {
    summary(path: string): Promise<RotationRow['task']>;
    affected(path: string, request: Archive): Promise<Array<string>>;
    commit(path: string, request: Archive, admit: () => void, by?: string): Promise<void>;
  };
  participants(ids: Array<string>): Array<string>;
  emit(user: string, event: RotationEvent): void;
  requiresAbort?(id: string): boolean;
  hasPeer?(user: string): boolean;
}
interface Pending {
  request: Archive;
  path: string;
  state: RotationArchive;
  shared: boolean;
  timer?: NodeJS.Timeout;
  committing: boolean;
  admitted: boolean;
}
const grace = 15_000;
type QueuePosition = Pick<RotationRow, 'phase' | 'since' | 'conversationId'>;
export function compareRotationRows(a: QueuePosition, b: QueuePosition) {
  const order = a.phase === 'active' || b.phase === 'active' ? Number(a.phase === 'active') - Number(b.phase === 'active') : compareWork(workState(a.phase), workState(b.phase));
  return order || a.since - b.since || a.conversationId.localeCompare(b.conversationId);
}

function releaseArchivedTasks(park: RotationPark | undefined, active: ReadonlySet<string>) {
  if (!park || !('taskIds' in park)) {
    return park;
  }
  const taskIds = park.taskIds.filter((id) => active.has(id));
  if (taskIds.length === park.taskIds.length) {
    return park;
  }
  return archivePark(park.kind === 'mixed' ? park.conversationIds : [], taskIds);
}

/** Conversation actions and the legacy rotation wire format adapt the per-user work queue. */
export class Rotation {
  private readonly pending = new Map<string, Pending>();
  private readonly finishing = new Map<string, string>();
  private readonly conversations: ConversationWorkSource;
  private readonly queue: WorkQueue<ConversationWork>;
  private readonly summaries = new Map<string, { read: Promise<RotationRow['task']>; expires: number }>();
  private readonly users: UserProfiles;
  constructor(private readonly ports: RotationPorts) {
    this.users = ports.profiles;
    this.conversations = new ConversationWorkSource(this.users, ports.facts, this.finishing, (id) => ports.teamName?.(id));
    this.queue = new WorkQueue(
      [this.conversations],
      conversationPreferences(this.users, (user) => this.invalidate(user)),
    );
  }

  canExpireDraft(user: string, id: string): boolean {
    const pref = this.users.schedule(user).find((row) => row.conversationId === id);
    return (
      canArchiveConversation(id) &&
      !this.users.attention(user, id)?.mentioned &&
      this.ports.facts.get(id)?.phase === 'draft' &&
      !pref?.park &&
      !pref?.locked &&
      ![...this.pending.values()].some((item) => item.state.conversationIds.includes(id))
    );
  }

  private invalidate(user: string) {
    this.ports.emit(user, { type: 'rotation_changed' });
  }
  private needsAdvanceReceipt(user: string) {
    return this.users.autoAdvance(user) || this.ports.hasPeer?.(user);
  }
  private advance(user: string, sourceId: string, reason: Advance['reason']) {
    if (this.needsAdvanceReceipt(user)) {
      this.ports.emit(user, { type: 'rotation_advance', sourceId, reason });
    }
  }
  private interested(ids: Array<string>, path?: string) {
    return this.users.holders(new Set(ids), path);
  }
  private archivesFor(ids: ReadonlySet<string>) {
    return [...this.pending.values()].flatMap(({ shared, state }) => (shared && state.conversationIds.some((id) => ids.has(id)) ? [state] : []));
  }
  private announce(item: Pending, error?: string) {
    const recipients = new Set([item.state.by, ...this.interested(item.state.conversationIds)]);
    for (const user of recipients) {
      this.ports.emit(user, { type: 'rotation_archives', archives: this.archivesFor(new Set(this.users.order(user))) });
      this.invalidate(user);
      if (error) {
        this.ports.emit(user, { type: 'rotation_error', message: error });
      }
    }
  }
  changed(id: string, path?: string) {
    if (path) {
      this.summaries.delete(path);
    }
    for (const item of this.pending.values()) {
      const scopeChanged = item.state.conversationIds.includes(id) || (item.state.scope === 'task' && item.path === path);
      if (!item.admitted && scopeChanged) {
        this.remove(item, 'Archive cancelled because the work changed.');
      }
    }
    for (const user of this.interested([id], path)) {
      this.invalidate(user);
    }
  }
  async tasksChanged() {
    this.summaries.clear();
    const active = new Set(this.ports.tasks().map((t) => t.id));
    const writes: Array<Promise<void>> = [];
    for (const { name } of this.users.summaries()) {
      // Capture a one-shot release even if the task is restored before the next visit.
      for (const pref of this.users.schedule(name)) {
        const park = releaseArchivedTasks(pref.park, active);
        if (park !== pref.park) {
          writes.push(this.users.scheduleConversation(name, { ...pref, park }));
        }
      }
      this.invalidate(name);
    }
    await Promise.all(writes);
  }

  /** Display only; archive admission always re-reads membership and checks the decision token. */
  private summary(path: string) {
    const existing = this.summaries.get(path);
    if (existing && existing.expires > Date.now()) {
      return existing.read;
    }
    const read = this.ports.cleanup.summary(path).catch((error: unknown) => {
      if (this.summaries.get(path)?.read === read) {
        this.summaries.delete(path);
      }
      throw error;
    });
    this.summaries.set(path, { read, expires: Date.now() + 30_000 });
    return read;
  }
  workRows(user: string) {
    return this.queue.items(user).map((entry) => ({ ...conversationRow(entry), parked: entry.parked, locked: entry.locked }));
  }

  async snapshot(user: string): Promise<RotationSnapshot> {
    const tasks = this.ports.tasks();
    const active = new Set(tasks.map((t) => t.id));
    const taskPaths = new Set(tasks.map((t) => t.path));
    const now = Date.now();
    const refs = this.users.get(user);
    const preferences = new Map(this.users.schedule(user).map((x) => [x.conversationId, x]));
    const writes: Array<Promise<void>> = [];
    for (const [id, pref] of preferences) {
      const park = pref.park?.kind === 'until' && pref.park.at <= now ? undefined : releaseArchivedTasks(pref.park, active);
      if (park !== pref.park) {
        const next = { ...pref, park };
        preferences.set(id, next);
        writes.push(this.users.scheduleConversation(user, next));
      }
    }
    await Promise.all(writes);
    const summaries = new Map<string, RotationRow['task']>();
    const paths = new Set(refs.flatMap(({ workspacePath }) => (taskPaths.has(workspacePath) ? [workspacePath] : [])));
    await mapWithConcurrency([...paths], 4, async (path) => {
      // A missing or changing checkout must not take the rest of the rotation offline.
      // A task without a fresh token cannot be archived.
      try {
        summaries.set(path, await this.summary(path));
      } catch {
        summaries.set(path, undefined);
      }
    });
    const work = this.queue.items(user).map(conversationRow);
    const rows = [...work, ...this.conversations.navigationOnly(user)].map((row): RotationRow => {
      if (row.archived) {
        return row;
      }
      const { conversationId, workspacePath } = row;
      const pref = preferences.get(conversationId);
      return {
        ...row,
        requiresAbort: this.ports.requiresAbort?.(conversationId),
        park: pref?.park,
        followUp: pref?.followUp,
        locked: pref?.locked,
        task: summaries.get(workspacePath),
      };
    });
    const archives = this.archivesFor(new Set(rows.map((row) => row.conversationId)));
    return {
      rows: rows.sort(compareRotationRows),
      archives,
      tasks,
      autoAdvance: this.users.autoAdvance(user),
      delaySeconds: this.users.advanceDelay(user),
      parkMinutes: this.users.parkMinutes(user),
      queuePriorityPosition: this.users.queuePriorityPosition(user),
      transcriptWidth: this.users.transcriptWidth(user),
      costBands: this.users.costBands(user),
    };
  }
  async mention(user: string, conversationId: string, workspacePath: string): Promise<boolean> {
    const linked = await this.users.link(user, { conversationId, workspacePath }, true);
    this.invalidate(user);
    return linked;
  }
  async messageSent(user: string, conversationId: string) {
    if (await this.users.messageSent(user, conversationId)) {
      this.invalidate(user);
    }
  }
  async unpark(user: string, conversationId: string) {
    if (this.users.schedule(user).some((pref) => pref.conversationId === conversationId && pref.park)) {
      await this.action(user, { op: 'park', conversationId, park: null });
    }
  }
  async dispatch(id: string, users: ReadonlyArray<string>) {
    await Promise.all(
      [...new Set(users)].map(async (user) => {
        if (!this.users.hasOpenConversation(user, id)) {
          return;
        }
        if (this.needsAdvanceReceipt(user) && (await this.queue.dispatch(user, this.conversations.key, id))) {
          this.advance(user, id, 'dispatch');
        }
      }),
    );
  }
  async action(user: string, action: RotationAction): Promise<void> {
    if (action.op === 'auto' || action.op === 'preferences') {
      await this.users.setRotationPreferences(user, {
        autoAdvance: action.enabled,
        delaySeconds: action.delaySeconds,
        parkMinutes: action.op === 'preferences' ? action.parkMinutes : undefined,
        queuePriorityPosition: action.op === 'preferences' ? action.queuePriorityPosition : undefined,
        transcriptWidth: action.op === 'preferences' ? action.transcriptWidth : undefined,
        costBands: action.op === 'preferences' ? action.costBands : undefined,
      });
      this.invalidate(user);
      return;
    }
    if (action.op === 'control') {
      return this.control(user, action);
    }
    const { conversationId } = action;
    if (action.op === 'follow_up') {
      await this.scheduleFollowUp(user, conversationId, action.message);
      return;
    }
    if (action.op === 'lock' && action.leaving && !this.users.hasOpenConversation(user, conversationId)) {
      return;
    }
    const path = this.openPath(user, conversationId);
    if (action.op === 'archive') {
      await this.archive(user, path, action);
      return;
    }
    if (action.op === 'lock') {
      if (await this.queue.lock(user, this.conversations.key, conversationId, action.locked, action.leaving)) {
        this.advance(user, conversationId, 'unlock');
      }
      return;
    }
    const pref = this.users.schedule(user).find((p) => p.conversationId === conversationId);
    const { park } = action;
    if (park && 'conversationIds' in park && !park.conversationIds.every(canArchiveConversation)) {
      throw new Error('Cannot wait for a durable conversation to be archived.');
    }
    if (park && 'conversationIds' in park && !park.conversationIds.every((id) => id !== conversationId && this.users.hasOpenConversation(user, id))) {
      throw new Error('Choose other open conversations');
    }
    if (park && 'taskIds' in park) {
      const choices = new Set(
        this.ports
          .tasks()
          .filter((t) => t.path !== path)
          .map((t) => t.id),
      );
      if (!park.taskIds.every((id) => choices.has(id))) {
        throw new Error('Choose active tasks other than this conversation’s task');
      }
    }
    if (park?.kind === 'until' && park.at <= Date.now()) {
      throw new Error('Choose a time in the future');
    }
    await this.users.scheduleConversation(user, { ...pref, conversationId, park: park ?? undefined, followUp: undefined });
    this.queue.items(user);
    this.invalidate(user);
    if (park) {
      this.advance(user, conversationId, 'park');
    }
  }

  private openPath(user: string, conversationId: string) {
    const ref = this.users.get(user).find((r) => r.conversationId === conversationId);
    if (!ref || ref.archived) {
      throw new Error('Open this conversation first');
    }
    return ref.workspacePath;
  }

  async scheduleFollowUp(user: string, conversationId: string, message: string) {
    if (!canArchiveConversation(conversationId)) {
      throw new Error('A durable conversation cannot schedule a follow-up conversation.');
    }
    if (!this.ports.scheduleFollowUp) {
      throw new Error('Scheduling is unavailable');
    }
    const id = await this.ports.scheduleFollowUp(user, conversationId, this.openPath(user, conversationId), message.trim());
    this.invalidate(user);
    return id;
  }

  async archiveOpenConversation(user: string, conversationId: string) {
    assertArchivable(conversationId);
    const path = this.openPath(user, conversationId);
    const revision = this.ports.facts.get(conversationId)?.revision ?? '';
    const task = await this.ports.cleanup.summary(path);
    return this.archive(user, path, { op: 'archive', scope: 'conversation', conversationId, revision, token: task?.token });
  }

  /** Archives outside a user's rotation cannot participate in a shared countdown. */
  assertManualArchive(id: string, actor?: string) {
    assertArchivable(id);
    const shared = this.ports.participants([id]);
    if ([...this.pending.values()].some((item) => item.state.conversationIds.includes(id)) || shared.some((user) => user !== actor)) {
      throw new Error('Archive from the work queue so everyone with the conversation open can respond.');
    }
  }

  async inspectCompletion(path: string, conversationId: string) {
    const task = await this.ports.cleanup.summary(path);
    const fact = this.ports.facts.get(conversationId);
    const scopes: Array<Archive['scope']> = task ? ['conversation', 'task'] : ['conversation'];
    const options = await Promise.all(
      scopes.map(async (scope) => {
        try {
          const { reviewToken } = await this.reviewCompletion(path, conversationId, scope, fact, task);
          return { scope, reviewToken };
        } catch (error) {
          return { scope, blocked: error instanceof Error ? error.message : String(error) };
        }
      }),
    );
    return {
      conversationId,
      workspacePath: path,
      phase: fact?.phase ?? 'draft',
      since: fact?.since ?? 0,
      task: task && { id: task.id, name: task.name, remaining: task.remaining, allDone: task.allDone, taskGoalComplete: task.taskGoalComplete },
      options,
    };
  }

  private async reviewCompletion(path: string, conversationId: string, scope: Archive['scope'], fact: RotationFact | undefined, task: RotationRow['task']) {
    if (fact?.phase !== 'done') {
      throw new Error('The coding agent has not declared Done and finished its turn.');
    }
    const request: Archive = { op: 'archive', conversationId, scope, revision: fact.revision, token: task?.token };
    const ids = await this.ports.cleanup.affected(path, request);
    for (const id of ids) {
      this.assertManualArchive(id);
    }
    const reviewToken = createHash('sha256')
      .update(JSON.stringify([path, request]))
      .digest('base64url');
    return { ids, request, reviewToken };
  }

  async acceptCompletion(path: string, conversationId: string, scope: Archive['scope'], reviewToken: string, signal?: AbortSignal) {
    const task = await this.ports.cleanup.summary(path);
    const review = await this.reviewCompletion(path, conversationId, scope, this.ports.facts.get(conversationId), task);
    if (review.reviewToken !== reviewToken) {
      throw new Error('The completion or scope changed. Inspect completion again.');
    }
    signal?.throwIfAborted();
    await this.ports.cleanup.commit(path, review.request, () => {
      signal?.throwIfAborted();
      // A participant or shared countdown may have arrived during Git checks.
      for (const id of review.ids) {
        this.assertManualArchive(id);
      }
    });
    return { conversationId, scope, archivedCount: review.ids.length, taskId: task?.id };
  }

  startHandoff(by: string, conversationId: string, send: (checkSource: () => void) => Promise<void>) {
    assertArchivable(conversationId);
    const path = this.openPath(by, conversationId);
    const fact = this.ports.facts.get(conversationId);
    if (this.finishing.has(conversationId) || [...this.pending.values()].some((item) => item.state.conversationIds.includes(conversationId))) {
      throw new Error('A handoff or archive is already in progress.');
    }
    if (!fact || (fact.phase !== 'waiting' && fact.phase !== 'done') || this.ports.requiresAbort?.(conversationId)) {
      throw new Error('Wait for the conversation to become idle before handing off.');
    }
    const checkSource = () => {
      if (this.ports.facts.get(conversationId)?.revision !== fact.revision || !this.users.hasOpenConversation(by, conversationId)) {
        throw new Error('The source conversation changed during handoff.');
      }
    };
    let sent = false;
    void this.finishAndArchive(by, conversationId, path, fact.revision, async () => {
      this.changed(conversationId);
      await this.messageSent(by, conversationId);
      await this.dispatch(conversationId, [by]);
      await send(checkSource);
      sent = true;
    }).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      const message = sent ? 'Handoff sent, but the source could not be archived' : 'Handoff failed';
      this.ports.emit(by, { type: 'rotation_error', message: `${message}: ${reason}` });
    });
  }

  async archiveAfterReply(by: string, conversationId: string, path: string) {
    const fact = this.ports.facts.get(conversationId);
    if (!fact || (fact.phase !== 'waiting' && fact.phase !== 'done')) {
      throw new Error('The conversation is no longer idle.');
    }
    await this.finishAndArchive(by, conversationId, path, fact.revision);
  }

  // Keep the overview from opening the source, but never hide or archive newer work.
  private async finishAndArchive(by: string, conversationId: string, path: string, revision: string, finish?: () => Promise<void>) {
    this.finishing.set(conversationId, revision);
    try {
      if (finish) {
        await finish();
      }
      const task = await this.ports.cleanup.summary(path);
      await this.archive(by, path, { op: 'archive', conversationId, scope: 'conversation', revision, token: task?.token });
    } finally {
      if (this.finishing.get(conversationId) === revision) {
        this.finishing.delete(conversationId);
      }
      for (const user of this.interested([conversationId])) {
        this.invalidate(user);
      }
    }
  }

  private async archive(by: string, path: string, request: Archive) {
    assertArchivable(request.conversationId);
    this.summaries.delete(path);
    const conversationIds = await this.ports.cleanup.affected(path, request);
    const ids = new Set(conversationIds);
    if (!ids.has(request.conversationId) || !this.users.hasOpenConversation(by, request.conversationId)) {
      throw new Error('The conversation changed. Refresh and try again.');
    }
    for (const item of this.pending.values()) {
      if (item.state.conversationIds.some((id) => ids.has(id))) {
        throw new Error('Archive already in progress');
      }
    }
    const state = { id: randomUUID(), conversationIds, scope: request.scope, abort: request.abort, by, deadline: Date.now() + grace, held: false };
    const shared = this.ports.participants(conversationIds).some((user) => user !== by);
    const item: Pending = { state, shared, request, path, committing: false, admitted: false };
    this.pending.set(state.id, item);
    if (!shared) {
      await this.commit(item);
      return undefined;
    }
    this.arm(item);
    return state.id;
  }
  private arm(item: Pending) {
    item.timer = setTimeout(
      () => {
        void this.commit(item).catch((error: unknown) => this.announce(item, error instanceof Error ? error.message : 'Could not archive'));
      },
      Math.max(0, item.state.deadline - Date.now()),
    ).unref();
    this.announce(item);
  }
  private remove(item: Pending, reason?: string) {
    clearTimeout(item.timer);
    if (this.pending.delete(item.state.id) && item.shared) {
      this.announce(item, reason);
    }
  }
  private async control(user: string, cmd: Extract<RotationAction, { op: 'control' }>) {
    const item = this.pending.get(cmd.id);
    if (!item?.shared || item.committing || !this.ports.participants(item.state.conversationIds).includes(user)) {
      throw new Error('Archive no longer available');
    }
    clearTimeout(item.timer);
    switch (cmd.action) {
      case 'cancel':
        this.remove(item);
        return;
      case 'now':
        return this.commit(item);
      case 'hold':
        item.state = { ...item.state, held: true };
        this.announce(item);
        return;
      case 'resume':
        if (item.state.held) {
          item.state = { ...item.state, held: false, deadline: Date.now() + grace };
        }
        this.arm(item);
        return;
    }
  }
  private async commit(item: Pending) {
    item.committing = true;
    try {
      await this.ports.cleanup.commit(
        item.path,
        item.request,
        () => {
          if (!this.pending.has(item.state.id)) {
            throw new Error('Archive cancelled');
          }
          if (!item.shared && this.ports.participants(item.state.conversationIds).some((name) => name !== item.state.by)) {
            throw new Error('Another user joined. Retry to allow coordination.');
          }
          item.admitted = true;
        },
        item.state.by,
      );
      this.advance(item.state.by, item.request.conversationId, 'archive');
    } catch (error) {
      if (!(error instanceof TaskPreservationRequiredError)) {
        throw error;
      }
      this.ports.emit(item.state.by, {
        type: 'rotation_error',
        message: error.message,
        retry: { taskId: error.taskId, taskName: error.taskName, landed: error.landed, action: { ...item.request, discardToken: undefined, preserveToken: error.preserveToken } },
      });
    } finally {
      this.remove(item);
    }
  }
  dispose() {
    this.queue.dispose();
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
    }
    this.pending.clear();
  }
}
