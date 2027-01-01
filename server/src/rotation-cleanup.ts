import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { RotationAction, RotationRow, TaskWorkspace } from '../../shared/dist/index.js';
import type { RotationFacts, WorkFact } from './rotation-facts.js';
import { abortForArchive, readableTranscriptPath } from './conversation-archive.js';
import { runSlotLifecycle } from './conversation-manager.js';
import type { createExternalConversationManagement } from './external-conversation-management.js';
import type { ManagedSlot, PimoteConversationManager } from './conversation-manager.js';
import type { FileConversationMetadataStore } from './conversation-metadata.js';
import type { ConversationRecords } from './conversation-records.js';
import type { RetireTask, TaskWorkspaces } from './task-workspaces.js';

type Archive = Extract<RotationAction, { op: 'archive' }>;

interface Dependencies {
  tasks: TaskWorkspaces;
  external?: Pick<
    ReturnType<typeof createExternalConversationManagement>,
    'getSummary' | 'listDiskConversations' | 'requiresAbort' | 'archiveForRotation' | 'rollbackArchiveForRotation' | 'notifyArchived'
  >;
  records: Pick<ConversationRecords, 'listConversationRecords' | 'resolveConversationPath'>;
  metadata: Pick<FileConversationMetadataStore, 'isArchived' | 'setArchivedMany'>;
  facts: Pick<RotationFacts, 'get' | 'landed'>;
  manager: Pick<PimoteConversationManager, 'getConversation' | 'getAllConversations' | 'withConversationOperation' | 'canArchive' | 'closeConversation'>;
  closed: (id: string, slot: ManagedSlot) => void;
  recover: (id: string, slot: ManagedSlot) => Promise<void>;
  archived: (id: string, workspacePath: string, transcriptPath?: string) => Promise<void>;
}

interface Member {
  id: string;
  file?: string;
  archived: boolean;
  fact?: WorkFact;
}

function isPi(member: Member): member is Member & { file: string } {
  return member.file !== undefined;
}

const stale = () => new Error('The conversation or task has changed. Review the archive options again.');

/** An archived conversation may be the one that finished the goal. Later conversations
 * can revise that assessment explicitly, or leave it alone. */
function goalComplete(members: Array<Member>, updatedAt = 0) {
  let latest: WorkFact | undefined;
  for (const { fact } of members) {
    if (fact?.phase !== 'done' || fact.taskGoalComplete === undefined) {
      continue;
    }
    // Before live edits, conversations had to close before the goal could change.
    const current = fact.assessedGoalVersion === undefined ? fact.since > updatedAt : fact.assessedGoalVersion === updatedAt;
    if (current && (!latest || fact.since > latest.since)) {
      latest = fact;
    }
  }
  return latest?.taskGoalComplete ?? false;
}

function describeTask(task: TaskWorkspace, members: Array<Member>): NonNullable<RotationRow['task']> {
  const remaining = members.filter((member) => !member.archived);
  const membership = members.map(({ id, file, archived, fact }) => [id, file, archived, fact?.revision]);
  return {
    id: task.id,
    name: task.name,
    remaining: remaining.length,
    taskGoalComplete: task.goal ? goalComplete(members, task.goalUpdatedAt) : undefined,
    allDone: remaining.length > 0 && remaining.every((member) => member.fact?.phase === 'done'),
    token: createHash('sha256')
      .update(JSON.stringify([task, membership]))
      .digest('base64url'),
  };
}

/** A conversation-only agreement may have archived the declaration that supplied
 * a squash commit. Keep the newest evidence per checkout; Git verifies it. */
function landedCommits(members: Array<Member>, facts: Dependencies['facts']) {
  const done = members.filter((member) => member.fact?.phase === 'done').sort((a, b) => (a.fact?.since ?? 0) - (b.fact?.since ?? 0));
  return Object.fromEntries(done.flatMap(({ id }) => Object.entries(facts.landed(id) ?? {})));
}

export class RotationCleanup {
  constructor(private readonly deps: Dependencies) {}

  async summary(workspacePath: string): Promise<RotationRow['task']> {
    const task = this.deps.tasks.getByPath(workspacePath);
    if (!task) {
      return undefined;
    }
    return describeTask(task, await this.taskMembers(task));
  }

  async affected(workspacePath: string, action: Archive): Promise<Array<string>> {
    const { selected } = await this.decision(workspacePath, action);
    return selected.map(({ id }) => id);
  }

  async commit(workspacePath: string, action: Archive, admit?: () => void, by?: string): Promise<void> {
    const { task, members, selected } = await this.decision(workspacePath, action);
    const piSelected = selected.filter(isPi);
    const externalSelected = selected.filter((member) => !isPi(member));
    const external = this.deps.external;
    if (action.scope === 'conversation' && externalSelected.length > 0) {
      if (!external) {
        throw stale();
      }
      const run = async () => {
        await this.decision(workspacePath, action);
        await external.archiveForRotation(
          action.conversationId,
          workspacePath,
          action.abort,
          () => {
            this.requireArchivable(selected, action);
            admit?.();
          },
          by,
        );
      };
      await (task ? this.deps.tasks.withConversationArchive(task, run) : run());
      // Unlinking can start a scheduled follow-up in this checkout.
      return external.notifyArchived(action.conversationId, workspacePath);
    }
    if (externalSelected.length > 0 && !external) {
      throw stale();
    }
    const ids = new Set(selected.map(({ id }) => id));
    const files = piSelected.map(({ file }) => file);
    const { tasks, facts, metadata, closed, archived, recover } = this.deps;
    const stopped = new Map<string, ManagedSlot>();
    const run = (retire?: RetireTask) =>
      this.withConversations(members.filter(isPi), ids, stopped, async (close) => {
        let recorded = false;
        const archivedExternal: Array<string> = [];
        const archiveConversations = async () => {
          // Re-read the disk membership and all work revisions under admission,
          // after potentially slow Git and external activity checks.
          const confirmed = await this.decision(workspacePath, action);
          const confirmedPi = confirmed.selected.filter(isPi);
          const confirmedExternal = confirmed.selected.filter((member) => !isPi(member));
          if (
            confirmedPi.length !== files.length ||
            confirmedPi.some(({ file }, i) => file !== files[i]) ||
            confirmedExternal.length !== externalSelected.length ||
            confirmedExternal.some(({ id }, i) => id !== externalSelected[i].id)
          ) {
            throw stale();
          }
          admit?.();
          if (files.length) {
            await metadata.setArchivedMany(files, true, by);
            recorded = true;
          }
          this.requireArchivable(selected, action);
          if (action.abort) {
            await abortForArchive(this.deps.manager.getConversation(action.conversationId));
          }
          await close();
          if (piSelected.some(({ id }) => this.deps.manager.getConversation(id))) {
            throw stale();
          }
          if (external) {
            for (const member of externalSelected) {
              await external.archiveForRotation(member.id, workspacePath, undefined, () => {}, by);
              archivedExternal.push(member.id);
            }
          }
        };
        try {
          if (action.scope === 'task') {
            if (!task || !retire || this.deps.manager.getAllConversations().some((slot) => slot.workspacePath === workspacePath && !ids.has(slot.slotState.id))) {
              throw stale();
            }
            await retire(
              ids,
              landedCommits(members, facts),
              archiveConversations,
              async () => {
                const current = await this.taskMembers(task, ids);
                if (describeTask(task, current).token !== action.token) {
                  throw stale();
                }
              },
              action,
              by,
            );
          } else {
            await archiveConversations();
          }
        } catch (error) {
          if (recorded && files.length) {
            await metadata.setArchivedMany(files, false);
          }
          for (const extId of archivedExternal) {
            await this.deps.external?.rollbackArchiveForRotation(extId, workspacePath).catch(() => undefined);
          }
          throw error;
        }
        for (const [id, slot] of stopped) {
          closed(id, slot);
        }
        await Promise.all([
          ...piSelected.map(async ({ id, file }) => archived(id, workspacePath, await readableTranscriptPath(file))),
          ...(external ? externalSelected.map(({ id }) => external.notifyArchived(id, workspacePath)) : []),
        ]);
      });
    try {
      await (task ? tasks.withConversationArchive(task, run) : run());
    } catch (error) {
      // Reattach only after the task reservation and per-conversation locks have
      // unwound. A post-commit notification failure must not reopen an archive.
      const failures: Array<unknown> = [];
      for (const { id, file } of piSelected) {
        const slot = stopped.get(id);
        if (slot && !metadata.isArchived(file)) {
          try {
            await recover(id, slot);
          } catch (recoveryError) {
            failures.push(recoveryError);
          }
        }
      }
      if (failures.length) {
        throw new AggregateError([error, ...failures], 'Archive failed and a conversation could not be reconnected.', { cause: error });
      }
      throw error;
    }
  }

  private async decision(path: string, action: Archive) {
    const { tasks } = this.deps;
    const task = tasks.getByPath(path);
    const members = task ? await this.taskMembers(task) : [await this.primaryMember(path, action.conversationId)];
    const remaining = members.filter((member) => !member.archived);
    const current = remaining.find(({ id }) => id === action.conversationId);
    const summary = task && describeTask(task, members);
    if (!current || (current.fact?.revision ?? '') !== action.revision || summary?.token !== action.token) {
      throw stale();
    }
    if (action.scope === 'task' && !summary?.allDone) {
      throw new Error('Every remaining conversation must be Done to archive the task.');
    }
    const selected = action.scope === 'task' ? remaining : [current];
    this.requireArchivable(selected, action);
    return { task, members, selected };
  }

  private requireArchivable(selected: Array<Member>, action: Archive) {
    const { manager, facts } = this.deps;
    for (const member of selected) {
      const slot = manager.getConversation(member.id);
      if (facts.get(member.id)?.revision !== member.fact?.revision) {
        throw stale();
      }
      const requiresAbort = !isPi(member) && this.deps.external?.requiresAbort(member.id);
      if (action.abort && (action.scope !== 'conversation' || (!slot && !requiresAbort))) {
        throw stale();
      }
      if (!action.abort && (member.fact?.phase === 'working' || requiresAbort || (slot && !manager.canArchive(slot)))) {
        throw new Error('Conversation is still active. Try again once it is idle.');
      }
    }
  }

  private async primaryMember(path: string, id: string) {
    const { manager, records } = this.deps;
    const external = this.deps.external?.getSummary(id);
    if (external) {
      if (external.cwd !== path) {
        throw stale();
      }
      return { id, archived: !!external.archived, fact: this.deps.facts.get(id) };
    }
    const file = manager.getConversation(id)?.session.sessionFile ?? (await records.resolveConversationPath(path, id));
    if (!file) {
      throw stale();
    }
    return this.member(path, id, file);
  }

  private async taskMembers(task: TaskWorkspace, committing?: ReadonlySet<string>): Promise<Array<Member>> {
    if (task.state === 'archived') {
      throw stale();
    }
    const { records, manager } = this.deps;
    const rows = await records.listConversationRecords(task.path, { failOnError: true, fresh: !!committing });
    const files = new Map(rows.map(({ id, path }) => [id, path]));
    if (files.size !== rows.length) {
      throw stale();
    }
    // Even untouched task conversations have a durable header. A live slot absent
    // from the listing means membership could not be proved, not an empty task.
    for (const slot of manager.getAllConversations()) {
      if (slot.workspacePath === task.path && !files.has(slot.slotState.id)) {
        throw stale();
      }
    }
    const members = Array.from(files, ([id, file]) => this.member(task.path, id, file, committing?.has(id)));
    for (const { id, archived } of this.deps.external?.listDiskConversations(task.path) ?? []) {
      if (files.has(id)) {
        throw stale();
      }
      const isArchived = !committing?.has(id) && archived === true;
      if (committing?.has(id) && archived !== true) {
        throw stale();
      }
      members.push({ id, archived: isArchived, fact: this.deps.facts.get(id) });
    }
    return members.sort(({ id: a }, { id: b }) => (a < b ? -1 : a > b ? 1 : 0));
  }

  private member(path: string, id: string, file: string, committing = false): Member {
    const { metadata, manager, facts } = this.deps;
    const slot = manager.getConversation(id);
    // Compare with the agreed set, excluding only this transaction's flags.
    if (committing && !metadata.isArchived(file)) {
      throw stale();
    }
    const archived = !committing && metadata.isArchived(file);
    if (slot && (slot.workspacePath !== path || slot.session.sessionFile !== file || archived)) {
      throw stale();
    }
    return { id, file, archived, fact: facts.get(id) };
  }

  /** Lock in stable id order, including archived siblings that could be
   * unarchived. Admit every live close before the first metadata write. */
  private withConversations(
    members: Array<Member & { file: string }>,
    selected: ReadonlySet<string>,
    stopped: Map<string, ManagedSlot>,
    run: (close: () => Promise<void>) => Promise<void>,
  ) {
    const { manager } = this.deps;
    const closes: Array<() => Promise<void>> = [];
    const lock = (index: number): Promise<void> => {
      if (index === members.length) {
        return run(async () => {
          for (const finish of closes) {
            await finish();
          }
        });
      }
      const { id, file, archived } = members[index];
      return manager.withConversationOperation(id, async () => {
        const slot = manager.getConversation(id);
        if (this.deps.metadata.isArchived(file) !== archived || (slot && (archived || slot.session.sessionFile !== file))) {
          throw stale();
        }
        if (!slot || !selected.has(id)) {
          return lock(index + 1);
        }
        return runSlotLifecycle(slot, 'close', async () => {
          // Each close must re-enter its own lifecycle owner, not the last slot's.
          closes.push(
            AsyncLocalStorage.bind(async () => {
              try {
                await manager.closeConversation(id);
              } finally {
                if (manager.getConversation(id) !== slot) {
                  stopped.set(id, slot);
                }
              }
            }),
          );
          return lock(index + 1);
        });
      });
    };
    return lock(0);
  }
}
