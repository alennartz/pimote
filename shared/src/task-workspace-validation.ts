import { MAX_TASK_GOAL_LENGTH } from './task-workspaces.js';
import type {
  ArchiveConversation,
  ArchiveIndex,
  TaskCheckout,
  TaskChoice,
  TaskGitStatus,
  TaskIndex,
  TaskIndexRow,
  TaskRequest,
  TaskResult,
  TaskConversation,
  TaskWorkspace,
} from './task-workspaces.js';

type Check = (value: unknown) => boolean;
type Fields<T> = { [Key in keyof T]-?: Check };

function record(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matches(value: unknown, fields: Record<string, Check>): boolean {
  return (
    record(value) &&
    Object.entries(value).every(([key, item]) => Object.hasOwn(fields, key) && fields[key](item)) &&
    Object.entries(fields).every(([key, check]) => Object.hasOwn(value, key) || check(undefined))
  );
}

function listOf(check: Check): Check {
  return (value) => Array.isArray(value) && value.every(check);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

export function isTaskGoal(value: unknown): value is string {
  return text(value) && value.length <= MAX_TASK_GOAL_LENGTH;
}

const optionalText: Check = (value) => value === undefined || text(value);
const string: Check = (value) => typeof value === 'string';
const boolean: Check = (value) => typeof value === 'boolean';
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
const taskState: Check = (value) => value === 'active' || value === 'archived';

function override(value: unknown): boolean {
  return matches(value, { name: text, mode: (mode) => mode === 'shared' }) || matches(value, { name: text, mode: (mode) => mode === 'worktree', branch: text });
}

const commit = (value: unknown) => text(value) && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value);

function refs(value: unknown, requireCommit: boolean): boolean {
  return record(value) && Object.entries(value).every(([name, ref]) => text(name) && text(ref) && (!requireCommit || commit(ref)));
}

function isTaskRequest(value: unknown): value is TaskRequest {
  if (!record(value) || !('op' in value)) {
    return false;
  }
  const { op, ...params } = value;
  switch (op) {
    case 'archives':
      return matches(params, {
        scope: (scope) => scope === 'mine' || scope === 'all',
        query: optional(string),
        offset: optional(count),
        limit: optional((limit) => count(limit) && limit > 0),
      });
    case 'index':
      return matches(params, {
        tab: (tab) => taskState(tab) || tab === 'all',
        primary: optionalText,
        query: optional(string),
        offset: optional(count),
        limit: optional((limit) => count(limit) && limit > 0),
        includeArchived: optional(boolean),
      });
    case 'list':
      return matches(params, { primary: text, id: optionalText });
    case 'choices':
      return matches(params, { primary: text, basedOn: optionalText, rootBranch: optionalText });
    case 'create':
      return matches(params, { primary: text, name: text, goal: optional(isTaskGoal), basedOn: optionalText, overrides: listOf(override) });
    case 'set_goal':
      return matches(params, { id: text, goal: (goal) => goal === null || isTaskGoal(goal), expectedUpdatedAt: optional(count) });
    case 'isolate':
      return matches(params, { id: text, name: text, branch: text });
    case 'fast_forward':
      return matches(params, { id: text, name: text, branch: text, from: commit, to: commit });
    case 'archive_review':
      return matches(params, { id: text, landed: (map) => map === undefined || refs(map, true) });
    case 'archive': {
      const archive = { primary: text, ids: listOf(text), landed: optional((map) => refs(map, true)) };
      return matches(params, { ...archive, preserveToken: optionalText }) || matches(params, { ...archive, discardToken: text });
    }
    case 'restore':
      return matches(params, { id: text, replacements: (map) => refs(map, false) });
    case 'transcript':
      return matches(params, { id: text, conversationId: text });
    default:
      return false;
  }
}

export function isTaskWorkspaceCommand(value: unknown): boolean {
  return matches(value, { type: (type) => type === 'task_workspace', id: optionalText, request: isTaskRequest });
}

const checkout: Fields<TaskCheckout> = {
  name: text,
  source: text,
  mode: (mode) => mode === 'worktree' || mode === 'shared' || mode === 'agent',
  checkoutId: optionalText,
  startBranch: optionalText,
  startCommit: optionalText,
  finalCommit: optionalText,
  landedCommit: optionalText,
};

const workspace: Fields<TaskWorkspace> = {
  id: text,
  primary: text,
  path: text,
  name: text,
  goal: optional(isTaskGoal),
  goalUpdatedAt: optional(count),
  state: taskState,
  createdAt: Number.isFinite,
  archivedAt: optional(count),
  archivedBy: optionalText,
  basedOn: optionalText,
  checkouts: listOf((item) => matches(item, checkout)),
};

export function isTaskWorkspace(value: unknown): value is TaskWorkspace {
  return matches(value, workspace);
}

const conversation: Fields<TaskConversation> = {
  id: text,
  name: string,
  updatedAt: Number.isFinite,
  archived: boolean,
  openUsers: optional(listOf(string)),
  messageCount: optional(count),
  firstMessage: optional(string),
  cwd: optionalText,
  harnessId: optionalText,
  harnessLabel: optionalText,
  features: optional(listOf(text)),
};
const archivedConversation: Fields<ArchiveConversation> = { ...conversation, cwd: text, archivedAt: count };
const isArchivedConversation = (item: unknown) => matches(item, archivedConversation);
const archiveContext = { primary: text, primaryName: string, archivedAt: count };
const archives: Fields<ArchiveIndex> = {
  rows: listOf(
    (row) =>
      matches(row, { ...archiveContext, kind: (kind) => kind === 'task', task: isTaskWorkspace, conversations: listOf(isArchivedConversation) }) ||
      matches(row, { ...archiveContext, kind: (kind) => kind === 'conversation', task: optional(isTaskWorkspace), conversation: isArchivedConversation }),
  ),
  total: count,
};

const conversations = listOf((item) => matches(item, conversation));
const listedTask = { ...workspace, conversations };
const indexRow: Fields<TaskIndexRow> = {
  ...workspace,
  basedOnName: optionalText,
  lastActivity: Number.isFinite,
  openConversationCount: count,
  openUsers: listOf(string),
  matchedConversationIds: optional(listOf(text)),
  matchedConversations: optional(conversations),
};
const index: Fields<TaskIndex> = {
  rows: listOf((row) => matches(row, indexRow)),
  counts: (counts) => matches(counts, { active: count, archived: count }),
  total: count,
  primaries: listOf((primary) => matches(primary, { path: text, name: text })),
};
const choice: Fields<TaskChoice> = { name: text, source: text, agent: boolean, branches: listOf(text), defaultBranch: string, inherited: string, sharing: listOf(string) };

const gitStatus: Fields<TaskGitStatus> = {
  name: text,
  head: commit,
  subject: string,
  primary: commit,
  branch: optionalText,
  ahead: count,
  behind: count,
  blocked: optionalText,
  containedBy: optionalText,
  unmergedInto: optionalText,
  squash: optional(commit),
  unverifiedSquash: optional(commit),
  abandoned: listOf(commit),
};

export function isTaskResult(op: TaskRequest['op'], value: unknown): value is TaskResult {
  switch (op) {
    case 'archives':
      return matches(value, { archives: (item) => matches(item, archives) });
    case 'index':
      return matches(value, { index: (item) => matches(item, index) });
    case 'list':
      return matches(value, { tasks: listOf((item) => matches(item, listedTask)) });
    case 'choices':
      return matches(value, { choices: listOf((item) => matches(item, choice)) });
    case 'archive_review':
      return matches(value, { review: (review) => matches(review, { checkouts: listOf((item) => matches(item, gitStatus)), token: optionalText }) });
    case 'fast_forward':
      return matches(value, {});
    case 'archive':
      return matches(value, { skipped: listOf((item) => matches(item, { id: text, reason: string, preserveToken: optionalText })) });
    case 'transcript':
      return matches(value, { transcript: listOf((item) => matches(item, { role: (role) => role === 'user' || role === 'assistant', text: string })) });
    default:
      return matches(value, { task: isTaskWorkspace });
  }
}
