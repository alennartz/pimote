import type { TaskCheckout, TaskChoice, TaskRequest, TaskResult, TaskSession, TaskWorkspace } from './task-workspaces.js';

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

const optionalText: Check = (value) => value === undefined || text(value);
const string: Check = (value) => typeof value === 'string';
const boolean: Check = (value) => typeof value === 'boolean';

function override(value: unknown): boolean {
  return matches(value, { name: text, mode: (mode) => mode === 'shared' }) || matches(value, { name: text, mode: (mode) => mode === 'worktree', branch: text });
}

function refs(value: unknown, requireCommit: boolean): boolean {
  return record(value) && Object.entries(value).every(([name, ref]) => text(name) && text(ref) && (!requireCommit || /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(ref)));
}

function isTaskRequest(value: unknown): value is TaskRequest {
  if (!record(value) || !('op' in value)) {
    return false;
  }
  const { op, ...params } = value;
  switch (op) {
    case 'list':
      return matches(params, { primary: text });
    case 'choices':
      return matches(params, { primary: text, basedOn: optionalText, rootBranch: optionalText });
    case 'create':
      return matches(params, { primary: text, name: text, basedOn: optionalText, overrides: listOf(override) });
    case 'isolate':
      return matches(params, { id: text, name: text, branch: text });
    case 'ready':
      return matches(params, { id: text, landed: (map) => map === undefined || refs(map, true) });
    case 'reopen':
      return matches(params, { id: text });
    case 'archive':
      return matches(params, { primary: text, ids: listOf(text) });
    case 'restore':
      return matches(params, { id: text, replacements: (map) => refs(map, false) });
    case 'transcript':
      return matches(params, { id: text, sessionId: text });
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
  mode: (mode) => mode === 'worktree' || mode === 'shared' || mode === 'persona',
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
  state: (state) => state === 'active' || state === 'ready' || state === 'archived',
  createdAt: Number.isFinite,
  basedOn: optionalText,
  checkouts: listOf((item) => matches(item, checkout)),
};

export function isTaskWorkspace(value: unknown): value is TaskWorkspace {
  return matches(value, workspace);
}

const session: Fields<TaskSession> = { id: text, name: string, updatedAt: Number.isFinite, archived: boolean };
const listedTask = { ...workspace, sessions: listOf((item) => matches(item, session)) };
const choice: Fields<TaskChoice> = { name: text, source: text, persona: boolean, branches: listOf(text), defaultBranch: string, inherited: string, sharing: listOf(string) };

export function isTaskResult(op: TaskRequest['op'], value: unknown): value is TaskResult {
  switch (op) {
    case 'list':
      return matches(value, { tasks: listOf((item) => matches(item, listedTask)) });
    case 'choices':
      return matches(value, { choices: listOf((item) => matches(item, choice)) });
    case 'archive':
      return matches(value, { skipped: listOf((item) => matches(item, { id: text, reason: string })) });
    case 'transcript':
      return matches(value, { transcript: listOf((item) => matches(item, { role: (role) => role === 'user' || role === 'assistant', text: string })) });
    default:
      return matches(value, { task: isTaskWorkspace });
  }
}
