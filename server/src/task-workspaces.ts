import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { lstat, mkdir, readFile, readdir, realpath, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import type { WorkspaceInfo, TaskArchiveDecision, TaskCheckout, TaskChoice, TaskRequest, TaskResult, TaskConversation, TaskWorkspace } from '../../shared/dist/index.js';
import { isTaskGoal, isTaskWorkspace, MAX_TASK_GOAL_LENGTH } from '../../shared/dist/index.js';
import { mapWithConcurrency } from './concurrency.js';
import { readHubMembers } from './hub-manifest.js';
import type { RemovalApproval } from './task-git.js';
import {
  addWorktree,
  archiveGitStatus,
  checkRemoval,
  fastForward,
  inspectRepo,
  preserveCommits,
  readHead,
  removeWorktree,
  resolveBranch,
  resolveCommit,
  ArchiveReviewRequiredError,
} from './task-git.js';

interface TaskEnvironment {
  discover(): Promise<Array<WorkspaceSource>>;
  closeIdle(paths: Array<string>, except?: ReadonlySet<string>): Promise<ReadonlyArray<string>>;
  sharing(path: string, hubs: ReadonlySet<string>): Array<string>;
  conversations(path: string): Promise<Array<TaskConversation>>;
  transcript(path: string, conversationId: string): Promise<NonNullable<TaskResult['transcript']>>;
  changed?(primary: string): void;
  archiveStateChanged?(path: string): void;
}

export type RetireTask = (
  conversationIds: ReadonlySet<string>,
  landed: Record<string, string>,
  archiveConversations: () => Promise<void>,
  verifyMembership: () => Promise<void>,
  decision?: TaskArchiveDecision,
  by?: string,
) => Promise<void>;

export class TaskPreservationRequiredError extends Error {
  constructor(
    readonly taskId: string,
    readonly taskName: string,
    readonly landed: Record<string, string>,
    readonly preserveToken: string,
    reason: string,
  ) {
    super(reason);
  }
}

type Start = Extract<TaskRequest, { op: 'create' }>;
type WorkspaceSource = Pick<WorkspaceInfo, 'path' | 'nature'> & Partial<Pick<WorkspaceInfo, 'missing' | 'hub' | 'members'>>;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
async function absent(path: string) {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (missing(error)) {
      return true;
    }
    throw error;
  }
}
const isOid = (ref: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref);
export const isTaskPrimary = (row: WorkspaceSource) => row.nature === 'code' && !row.missing && row.hub?.representation !== 'worktree';
function childName(name: string) {
  if (!name.trim() || name !== basename(name) || name === '.' || name === '..' || /^\.git$/i.test(name) || /[\\/\0]/.test(name)) {
    throw new Error('Invalid workspace member name');
  }
}
function normalizeGoal(input?: string | null) {
  const goal = input?.trim();
  if (goal && !isTaskGoal(goal)) {
    throw new Error(`Choose a task goal up to ${MAX_TASK_GOAL_LENGTH} characters without null characters`);
  }
  return goal || undefined;
}
function verifyRecord(t: TaskWorkspace, root: string, id: string) {
  if (
    !isTaskWorkspace(t) ||
    !/^[a-f0-9-]{36}$/.test(id) ||
    t.id !== id ||
    t.path !== join(root, id) ||
    !isAbsolute(t.primary) ||
    !Array.isArray(t.checkouts) ||
    t.checkouts[0]?.source !== t.primary ||
    t.checkouts[0].mode !== 'worktree'
  ) {
    throw new Error(`Invalid task record: ${id}`);
  }
  const names = new Set<string>();
  for (const c of t.checkouts) {
    childName(c.name);
    if (!isAbsolute(c.source) || names.has(c.name) || !['worktree', 'shared', 'agent'].includes(c.mode)) {
      throw new Error(`Invalid checkout: ${c.name}`);
    }
    names.add(c.name);
  }
}
function recordLanded(checkouts: Array<TaskCheckout>, landed: Record<string, string>) {
  for (const [name, sha] of Object.entries(landed)) {
    const checkout = checkouts.find((c) => c.name === name && c.mode === 'worktree');
    if (!checkout) {
      throw new Error(`Unknown worktree: ${name}`);
    }
    if (!isOid(sha)) {
      throw new Error('Supply the full landed commit ID');
    }
    checkout.landedCommit = sha.toLowerCase();
  }
}
async function verifyLink(path: string, source: string) {
  if (!(await lstat(path)).isSymbolicLink() || (await realpath(path)) !== source) {
    throw new Error(`Shared member changed: ${path}`);
  }
}
const checkoutPath = (task: TaskWorkspace, c: TaskCheckout) => (task.checkouts[0].name === c.name ? task.path : join(task.path, c.name));

function memberNames(t: TaskWorkspace, c: TaskCheckout) {
  return c === t.checkouts[0] ? t.checkouts.slice(1).map((member) => member.name) : [];
}

export class TaskWorkspaces {
  private readonly tasks = new Map<string, TaskWorkspace>();
  private readonly starters = new Map<string, string>();
  private readonly prepared = new Set<string>();
  private readonly byPath = new Map<string, TaskWorkspace>();
  private readonly openings = new Map<string, number>();
  private readonly busy = new Set<string>();
  private writes: Promise<void> = Promise.resolve();
  private constructor(
    private readonly root: string,
    private readonly records: string,
    private readonly env: TaskEnvironment,
  ) {}

  static async load(directory: string, env: TaskEnvironment) {
    const storage = resolve(directory);
    await mkdir(storage, { recursive: true, mode: 0o700 });
    const canonical = await realpath(storage);
    const root = join(canonical, 'worktrees'),
      records = join(canonical, 'records');
    for (const dir of [root, records]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if ((await realpath(dir)) !== dir) {
        throw new Error(`Task storage is a symbolic link: ${dir}`);
      }
    }
    const service = new TaskWorkspaces(root, records, env);
    for (const file of await readdir(records)) {
      if (!file.endsWith('.json')) {
        continue;
      }
      const t: unknown = JSON.parse(await readFile(join(records, file), 'utf8'));
      if (t && typeof t === 'object' && 'state' in t && t.state === 'ready') {
        t.state = 'active';
      }
      // Older task records use the same non-isolatable symlink mode under its former name.
      if (t && typeof t === 'object' && 'checkouts' in t && Array.isArray(t.checkouts)) {
        const checkouts: Array<unknown> = t.checkouts;
        for (const checkout of checkouts) {
          if (checkout && typeof checkout === 'object' && 'mode' in checkout && checkout.mode === 'persona') {
            checkout.mode = 'agent';
          }
        }
      }
      const prepared = typeof t === 'object' && t !== null && 'preparingArchive' in t && t.preparingArchive === true;
      if (prepared) {
        Reflect.deleteProperty(t, 'preparingArchive');
      }
      // Creator identity is private to the local archive filter, not part of TaskWorkspace.
      if (t && typeof t === 'object' && 'createdBy' in t && typeof t.createdBy === 'string') {
        service.starters.set(file.slice(0, -5), t.createdBy);
        Reflect.deleteProperty(t, 'createdBy');
      }
      if (!isTaskWorkspace(t)) {
        throw new Error(`Invalid task record: ${file}`);
      }
      verifyRecord(t, root, file.slice(0, -5));
      if (prepared) {
        service.prepared.add(t.id);
      }
      if (prepared && (await absent(t.path))) {
        await service.save({ ...t, state: 'archived' });
      } else {
        if (prepared) {
          delete t.archivedAt;
          delete t.archivedBy;
        }
        service.track(t);
      }
    }
    return service;
  }
  private track(t: TaskWorkspace) {
    this.tasks.set(t.id, t);
    this.byPath.set(t.path, t);
  }
  private async save(t: TaskWorkspace, preparingArchive = false, createdBy = this.starters.get(t.id)) {
    verifyRecord(t, this.root, t.id);
    const path = join(this.records, t.id + '.json');
    const tmp = path + '.' + randomUUID();
    await writeFile(tmp, JSON.stringify({ ...t, createdBy, ...(preparingArchive && { preparingArchive }) }), { flag: 'wx', mode: 0o600 });
    await rename(tmp, path);
    if (createdBy) {
      this.starters.set(t.id, createdBy);
    }
    if (preparingArchive) {
      this.prepared.add(t.id);
    } else {
      this.prepared.delete(t.id);
    }
    this.track(t);
  }
  startedTask(user: string, id: string) {
    return this.starters.get(id) === user;
  }
  listTasks() {
    return [...this.tasks.values()];
  }
  paths() {
    return [...this.byPath.keys()];
  }
  getByPath(path: string) {
    return this.byPath.get(path);
  }
  primaryFor(path: string) {
    const t = this.byPath.get(path);
    return t?.state === 'archived' ? undefined : t?.primary;
  }
  isArchived(path: string) {
    return this.byPath.get(path)?.state === 'archived';
  }
  isBusy(path: string) {
    return this.busy.has(path);
  }
  private managed(path: string) {
    return path === this.root || path.startsWith(this.root + sep);
  }
  beginOpen(path: string) {
    const key = resolve(path);
    if (!this.managed(key)) {
      return () => {};
    }
    if (key !== path || !this.primaryFor(key) || this.busy.has(key)) {
      throw new Error('Task is archived, unavailable or busy. Restore it before opening.');
    }
    this.openings.set(key, (this.openings.get(key) ?? 0) + 1);
    return () => {
      const n = (this.openings.get(key) ?? 1) - 1;
      if (n) {
        this.openings.set(key, n);
      } else {
        this.openings.delete(key);
      }
    };
  }
  async verify(path: string) {
    const expanded = path.startsWith('file://') ? fileURLToPath(path) : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
    const canonical = await realpath(expanded).catch((error: unknown) => {
      if (missing(error) && !this.managed(resolve(expanded))) {
        return expanded;
      }
      throw error;
    });
    if (!this.managed(canonical) && !this.managed(resolve(expanded))) {
      return;
    }
    const t = this.byPath.get(path);
    if (!t || canonical !== path || t.state === 'archived' || this.isBusy(path)) {
      throw new Error('Task workspace unavailable');
    }
    await this.validateSources(t);
    for (const c of t.checkouts) {
      if (c.mode === 'worktree') {
        await readHead(c.source, checkoutPath(t, c), c.checkoutId);
      } else {
        await verifyLink(checkoutPath(t, c), c.source);
      }
    }
  }
  decorate(rows: Array<WorkspaceInfo>) {
    const counts = new Map<string, { taskCount: number; archivedTaskCount: number }>();
    for (const t of this.tasks.values()) {
      const item = counts.get(t.primary) ?? { taskCount: 0, archivedTaskCount: 0 };
      if (t.state === 'archived') {
        item.archivedTaskCount++;
      } else {
        item.taskCount++;
      }
      counts.set(t.primary, item);
    }
    for (const row of rows) {
      if (isTaskPrimary(row)) {
        Object.assign(row, counts.get(row.path) ?? { taskCount: 0, archivedTaskCount: 0 });
      }
    }
    return rows;
  }
  private require(id: string) {
    const t = this.tasks.get(id);
    if (!t) {
      throw new Error('Unknown task');
    }
    return t;
  }
  private async primary(path: string) {
    const all = new Map<string, WorkspaceSource>((await this.env.discover()).map((r) => [r.path, r]));
    const row = all.get(path);
    if (!row || !isTaskPrimary(row) || this.managed(path) || (await realpath(path)) !== path) {
      throw new Error('Choose a known primary repository or symlink hub');
    }
    return all;
  }
  private async validateSources(task: TaskWorkspace) {
    const all = await this.primary(task.primary);
    for (const c of task.checkouts) {
      const source = all.get(c.source);
      if (!source || source.missing || this.managed(c.source) || (source.nature === 'agent') !== (c.mode === 'agent') || (await realpath(c.source)) !== c.source) {
        throw new Error(`Unavailable source for ${c.name}`);
      }
      if (c.mode === 'shared') {
        await readHead(c.source, c.source);
      }
    }
  }
  private async plan(primary: string, basedOn?: string, rootBranch?: string) {
    const all = await this.primary(primary);
    const base = basedOn ? this.require(basedOn) : undefined;
    if (base && (base.primary !== primary || base.state === 'archived' || this.busy.has(base.path))) {
      throw new Error('Starting task must be active under this primary');
    }
    const rootName = basename(primary);
    const rootRepo = await inspectRepo(primary);
    const tip = base ? await readHead(primary, base.path, base.checkouts[0].checkoutId) : undefined;
    const rootCommit = rootBranch ? await resolveBranch(primary, rootBranch) : (tip?.commit ?? (await resolveBranch(primary, rootRepo.defaultBranch)));
    const members = await readHubMembers(primary, primary, rootCommit);
    const inputs = [{ name: rootName, source: primary }, ...(members ?? [])];
    const commits = new Map([[rootName, rootCommit]]);
    const names = new Set<string>();
    const choices: Array<TaskChoice> = [];
    const hubsBySource = new Map<string, Set<string>>();
    for (const hub of all.values()) {
      for (const member of hub.members ?? []) {
        if (member.representation === 'symlink') {
          const paths = hubsBySource.get(member.path) ?? new Set<string>();
          paths.add(hub.path);
          hubsBySource.set(member.path, paths);
        }
      }
    }
    for (const { name, source } of inputs) {
      childName(name);
      if (names.has(name)) {
        throw new Error(`Duplicate checkout name: ${name}`);
      }
      names.add(name);
      const row = all.get(source);
      if (!row || row.missing || this.managed(source) || (await realpath(source)) !== source) {
        throw new Error(`Unknown member: ${name}`);
      }
      const sharing = this.env.sharing(source, hubsBySource.get(source) ?? new Set());
      if (row.nature === 'agent') {
        choices.push({ name, source, sharing, agent: true, branches: [], defaultBranch: '', inherited: '' });
        continue;
      }
      const { branches, defaultBranch } = name === rootName ? rootRepo : await inspectRepo(source);
      let inherited = defaultBranch;
      const parent = base?.checkouts.find((c) => c.source === source && c.name === name && c.mode === 'worktree');
      if (parent && base) {
        const { commit, branch } = name === rootName && tip ? tip : await readHead(source, checkoutPath(base, parent), parent.checkoutId);
        if (name !== rootName) {
          commits.set(name, commit);
        }
        inherited = branch ?? ((await resolveBranch(source, defaultBranch)) === commit ? defaultBranch : commit);
      }
      choices.push({ name, source, sharing, agent: false, branches, defaultBranch, inherited });
    }
    return { choices, commits };
  }
  async request(r: Exclude<TaskRequest, { op: 'index' | 'archives' }>, by?: string): Promise<TaskResult> {
    switch (r.op) {
      case 'list': {
        await this.primary(r.primary);
        const owned = this.listTasks().filter((t) => t.primary === r.primary && (!r.id || t.id === r.id));
        const tasks = await mapWithConcurrency(owned, 6, async (t) => ({ ...t, conversations: await this.env.conversations(t.path) }));
        return { tasks: tasks.sort((a, b) => b.createdAt - a.createdAt) };
      }
      case 'choices':
        return { choices: (await this.plan(r.primary, r.basedOn, r.rootBranch)).choices };
      case 'transcript': {
        const t = this.require(r.id);
        if (!(await this.env.conversations(t.path)).some((s) => s.id === r.conversationId)) {
          throw new Error('Conversation not found in task');
        }
        return { transcript: await this.env.transcript(t.path, r.conversationId) };
      }
      default:
        return this.write(() => this.change(r, by));
    }
  }
  // A single writer also serializes different hubs that share a Git repository.
  private write<T>(run: () => Promise<T>) {
    const next = this.writes.then(run);
    this.writes = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  /** Reserve membership before locking individual conversations. Only an explicit
   * whole-task decision retires checkouts, after the normal archive guards. */
  withConversationArchive(task: TaskWorkspace, run: (retire: RetireTask) => Promise<void>): Promise<void> {
    return this.write(async () => {
      if (this.require(task.id) !== task || task.state === 'archived') {
        throw new Error('Task changed. Review the archive options again.');
      }
      const retire: RetireTask = async (ids, landed, archiveConversations, verifyMembership, decision, by) => {
        if (this.prepared.has(task.id)) {
          await this.requireIdle(task, ids);
        }
        await this.validateSources(task);
        await this.archive(task, decision, by, landed, async () => {
          await this.requireIdle(task, ids);
          await archiveConversations();
          await this.requireIdle(task);
          await verifyMembership();
        });
      };
      try {
        await this.reserve(task, () => run(retire));
      } finally {
        if (this.isArchived(task.path)) {
          this.env.changed?.(task.primary);
        }
      }
    });
  }
  private async change(r: Exclude<TaskRequest, { op: 'index' | 'archives' | 'list' | 'choices' | 'transcript' }>, by?: string): Promise<TaskResult> {
    if (r.op === 'archive_review' || r.op === 'fast_forward') {
      const t = this.require(r.id);
      if (t.state === 'archived') {
        throw new Error('Task already archived');
      }
      await this.validateSources(t);
      if (r.op === 'fast_forward') {
        const checkout = t.checkouts.find((c) => c.name === r.name && c.mode === 'worktree');
        if (!checkout) {
          throw new Error('Unknown task worktree');
        }
        await fastForward(checkout.source, checkoutPath(t, checkout), checkout.checkoutId, memberNames(t, checkout), r);
        this.env.changed?.(t.primary);
        return {};
      }
      const next = { ...t, checkouts: t.checkouts.map((c) => ({ ...c })) };
      recordLanded(next.checkouts, r.landed ?? {});
      const { risks, token } = await this.inspectArchive(next);
      const checkouts = await mapWithConcurrency(
        next.checkouts.filter((c) => c.mode === 'worktree'),
        4,
        async (c) => {
          if (!c.finalCommit) {
            throw new Error(`Missing final commit for ${c.name}`);
          }
          return archiveGitStatus(c.source, c.name, c.finalCommit, c.landedCommit, risks.get(c));
        },
      );
      return { review: { checkouts, token } };
    }
    if (r.op === 'archive') {
      const skipped = [];
      for (const id of new Set(r.ids)) {
        try {
          const t = this.require(id);
          if (t.primary !== r.primary || t.state !== 'active') {
            throw new Error('Task is not active in this workspace');
          }
          await this.exclusive(t, () => this.archive(t, r, by, r.landed));
          this.env.archiveStateChanged?.(t.path);
        } catch (error) {
          skipped.push({ id, reason: message(error), preserveToken: error instanceof TaskPreservationRequiredError ? error.preserveToken : undefined });
        }
      }
      this.env.changed?.(r.primary);
      return { skipped };
    }
    const task = r.op === 'create' ? await this.create(r, by) : await this.update(this.require(r.id), r);
    if (r.op === 'restore') {
      this.env.archiveStateChanged?.(task.path);
    }
    this.env.changed?.(task.primary);
    return { task };
  }
  private async update(t: TaskWorkspace, r: Extract<TaskRequest, { op: 'isolate' | 'restore' | 'set_goal' }>) {
    if (r.op === 'restore') {
      if (t.state !== 'archived') {
        throw new Error('Task already active');
      }
      return this.exclusive(t, () => this.restore(t, r.replacements));
    }
    if (t.state === 'archived') {
      throw new Error('Restore this task first');
    }
    if (r.op === 'set_goal') {
      const goal = normalizeGoal(r.goal);
      if (r.expectedUpdatedAt !== t.goalUpdatedAt) {
        throw new Error('The task goal changed. Reopen the editor to review it.');
      }
      if (goal === t.goal) {
        return t;
      }
      const goalUpdatedAt = Math.max(Date.now(), (t.goalUpdatedAt ?? 0) + 1);
      const next = { ...t, goal, goalUpdatedAt };
      await this.save(next);
      return next;
    }
    return this.exclusive(t, () => this.isolate(t, r.name, r.branch));
  }
  private async reserve<T>(t: TaskWorkspace, op: () => Promise<T>) {
    if (this.openings.has(t.path)) {
      throw new Error('Conversation is opening');
    }
    this.busy.add(t.path);
    try {
      return await op();
    } finally {
      this.busy.delete(t.path);
    }
  }
  private async requireIdle(t: TaskWorkspace, except?: ReadonlySet<string>) {
    if ((await this.env.closeIdle([t.path], except)).length) {
      throw new Error('Close active conversations and observers first');
    }
  }
  private async exclusive<T>(t: TaskWorkspace, op: () => Promise<T>) {
    return this.reserve(t, async () => {
      await this.requireIdle(t);
      await this.validateSources(t);
      return op();
    });
  }
  private async create(r: Start, by?: string) {
    const name = r.name.trim();
    if (!name || name.length > 160) {
      throw new Error('Choose a task name up to 160 characters');
    }
    const goal = normalizeGoal(r.goal);
    const root = r.overrides.find((o) => o.name === basename(r.primary));
    const { choices, commits } = await this.plan(r.primary, r.basedOn, root?.mode === 'worktree' ? root.branch : undefined);
    const overrides = new Map(r.overrides.map((o) => [o.name, o]));
    if (overrides.size !== r.overrides.length) {
      throw new Error('Duplicate overrides');
    }
    const checkouts: Array<TaskCheckout> = [];
    for (const choice of choices) {
      const { name, source } = choice;
      const custom = overrides.get(name);
      overrides.delete(name);
      if (choice.agent || custom?.mode === 'shared') {
        if (!checkouts.length || (choice.agent && custom?.mode === 'worktree')) {
          throw new Error(`Invalid checkout selection for ${name}`);
        }
        checkouts.push({ name, source, mode: choice.agent ? 'agent' : 'shared' });
        continue;
      }
      const ref = custom?.branch ?? choice.inherited;
      const pinned = custom && checkouts.length ? undefined : commits.get(name);
      const commit = pinned ?? (await resolveBranch(source, ref));
      checkouts.push({ name, source, mode: 'worktree', startCommit: commit, startBranch: isOid(ref) ? undefined : ref });
    }
    if (overrides.size) {
      throw new Error('Unknown checkout override');
    }
    const id = randomUUID();
    const t: TaskWorkspace = {
      id,
      primary: r.primary,
      path: join(this.root, id),
      name,
      ...(goal && { goal }),
      createdAt: Date.now(),
      state: 'active',
      basedOn: r.basedOn,
      checkouts,
    };
    return this.materialize(t, by);
  }
  private async materialize(t: TaskWorkspace, by?: string) {
    const created: Array<TaskCheckout> = [];
    try {
      for (const c of t.checkouts) {
        const path = checkoutPath(t, c);
        if (c.mode === 'worktree') {
          if (!c.startCommit) {
            throw new Error(`Missing start commit for ${c.name}`);
          }
          c.checkoutId = await addWorktree(c.source, path, c.startCommit);
        } else {
          await symlink(c.source, path, 'dir');
        }
        created.push(c);
      }
      await this.save(t, false, by);
      return t;
    } catch (error) {
      try {
        for (const c of created.reverse()) {
          await this.remove(t, c, c.startCommit, { rollback: true });
        }
      } catch (error_) {
        throw new Error(`${message(error)}; checkout kept at ${t.path}: ${message(error_)}`, { cause: error_ });
      }
      throw error;
    }
  }
  private async remove(t: TaskWorkspace, c: TaskCheckout, commit?: string, approval?: RemovalApproval) {
    const path = checkoutPath(t, c);
    if (c.mode === 'worktree') {
      await removeWorktree(c.source, path, commit, c.landedCommit, c.checkoutId, approval);
    } else {
      await verifyLink(path, c.source);
      await unlink(path);
    }
  }
  private async isolate(t: TaskWorkspace, name: string, branch: string) {
    const member = t.checkouts.find((c) => c.name === name && c.mode === 'shared');
    if (!member) {
      throw new Error('Choose a shared repository member');
    }
    await readHead(t.primary, t.path, t.checkouts[0].checkoutId);
    const path = checkoutPath(t, member);
    const commit = await resolveBranch(member.source, branch);
    const next: TaskWorkspace = {
      ...t,
      state: 'active',
      checkouts: t.checkouts.map((c) => (c === member ? { ...c, mode: 'worktree', startCommit: commit, startBranch: branch } : c)),
    };
    const dedicated = next.checkouts[t.checkouts.indexOf(member)];
    await verifyLink(path, member.source);
    await unlink(path);
    try {
      dedicated.checkoutId = await addWorktree(member.source, path, commit);
    } catch (error) {
      if (await absent(path)) {
        await symlink(member.source, path, 'dir');
      }
      throw error;
    }
    try {
      await this.save(next);
    } catch (error) {
      await removeWorktree(member.source, path, commit, undefined, dedicated.checkoutId, { rollback: true });
      await symlink(member.source, path, 'dir');
      throw error;
    }
    return next;
  }
  private async inspectArchive(next: TaskWorkspace) {
    const risks = new Map<TaskCheckout, ArchiveReviewRequiredError>();
    for (const c of next.checkouts) {
      const path = checkoutPath(next, c);
      if (c.mode !== 'worktree') {
        await verifyLink(path, c.source);
        continue;
      }
      try {
        c.finalCommit = await checkRemoval(c.source, path, c.landedCommit, memberNames(next, c), c.checkoutId);
      } catch (error) {
        if (!(error instanceof ArchiveReviewRequiredError)) {
          throw new Error(`${c.name}: ${message(error)}`, { cause: error });
        }
        c.finalCommit = error.head;
        risks.set(c, error);
      }
    }
    const review = [...risks].map(([checkout, risk]) => [checkout.name, risk.tips, risk.unmerged]);
    const token = risks.size
      ? createHash('sha256')
          .update(JSON.stringify([next, review]))
          .digest('base64url')
      : undefined;
    return { risks, token };
  }
  private async archive(t: TaskWorkspace, decision?: TaskArchiveDecision, by?: string, landed: Record<string, string> = {}, archiveConversations?: () => Promise<void>) {
    const next: TaskWorkspace = { ...t, checkouts: t.checkouts.map((c) => ({ ...c })) };
    recordLanded(next.checkouts, landed);
    // A crash can leave a prepared archive partway through removing members.
    // Reconstruct absent members from the saved tips before repeating every guard.
    if (this.prepared.has(t.id)) {
      await readHead(t.primary, t.path, t.checkouts[0].checkoutId);
      for (const c of next.checkouts.slice(1)) {
        const path = checkoutPath(t, c);
        if (await absent(path)) {
          if (c.mode === 'worktree') {
            if (!c.finalCommit) {
              throw new Error('Missing saved tip for ' + c.name);
            }
            c.checkoutId = await addWorktree(c.source, path, c.finalCommit);
            await this.save(next, true);
          } else {
            await symlink(c.source, path, 'dir');
          }
        }
      }
    }
    const { risks, token } = await this.inspectArchive(next);
    if (token && decision?.discardToken !== token) {
      if (decision?.preserveToken !== token) {
        const reason = [...risks].map(([checkout, risk]) => `${checkout.name}: ${risk.message}`).join(' ');
        const landed = Object.fromEntries(next.checkouts.flatMap((c) => (c.landedCommit ? [[c.name, c.landedCommit]] : [])));
        throw new TaskPreservationRequiredError(next.id, next.name, landed, token, reason);
      }
      for (const [checkout, risk] of risks) {
        if (!risk.unmerged) {
          await preserveCommits(checkout.source, next.id, risk.tips);
        }
      }
    }
    await archiveConversations?.();
    // An interrupted retirement is retryable from manual task management.
    // Durably record every tip before removing even the first checkout.
    const stamped = { ...next, archivedAt: Date.now(), ...(by && { archivedBy: by }) };
    await this.save(stamped, true);
    const removed: Array<TaskCheckout> = [];
    try {
      for (const c of [...next.checkouts].reverse()) {
        const approval = risks.get(c)?.approval(next.id, decision?.discardToken === token);
        await this.remove(next, c, c.finalCommit, approval);
        removed.push(c);
      }
      await this.save({ ...stamped, state: 'archived' });
    } catch (error) {
      for (const c of removed.reverse()) {
        if (c.mode === 'worktree') {
          if (!c.finalCommit) {
            throw new Error(`Missing final commit for ${c.name}`, { cause: error });
          }
          c.checkoutId = await addWorktree(c.source, checkoutPath(next, c), c.finalCommit);
          await this.save(next, true);
        } else {
          await symlink(c.source, checkoutPath(next, c), 'dir');
        }
      }
      await this.save(next);
      throw error;
    }
  }
  private async restore(t: TaskWorkspace, replacements: Record<string, string>) {
    const refs = new Map(Object.entries(replacements));
    const checkouts: Array<TaskCheckout> = [];
    for (const c of t.checkouts) {
      if (c.mode !== 'worktree') {
        checkouts.push(c);
        continue;
      }
      const ref = refs.get(c.name) ?? c.finalCommit;
      refs.delete(c.name);
      if (!ref) {
        throw new Error(`Choose a replacement for ${c.name}`);
      }
      try {
        const commit = isOid(ref) ? await resolveCommit(c.source, ref) : await resolveBranch(c.source, ref);
        checkouts.push({ ...c, startCommit: commit, startBranch: undefined });
      } catch {
        throw new Error(`${c.name}: commit ${ref} unavailable. Choose a replacement branch or commit.`);
      }
    }
    if (refs.size) {
      throw new Error('Unknown replacement checkout');
    }
    const restored: TaskWorkspace = { ...t, state: 'active', checkouts };
    delete restored.archivedAt;
    delete restored.archivedBy;
    return this.materialize(restored);
  }
}
