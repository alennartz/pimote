export type TaskState = 'active' | 'ready' | 'archived';
export interface TaskCheckout {
  name: string;
  source: string;
  mode: 'shared' | 'worktree' | 'persona';
  checkoutId?: string;
  startCommit?: string;
  startBranch?: string;
  finalCommit?: string;
  landedCommit?: string;
}
export interface TaskWorkspace {
  id: string;
  primary: string;
  path: string;
  name: string;
  state: TaskState;
  createdAt: number;
  basedOn?: string;
  checkouts: Array<TaskCheckout>;
}
export interface TaskChoice {
  name: string;
  source: string;
  persona: boolean;
  branches: Array<string>;
  defaultBranch: string;
  inherited: string;
  sharing: Array<string>;
}
export interface TaskSession {
  id: string;
  name: string;
  updatedAt: number;
  archived: boolean;
}
export type TaskOverride = { name: string; mode: 'shared' } | { name: string; mode: 'worktree'; branch: string };
export type TaskRequest =
  | { op: 'list'; primary: string }
  | { op: 'choices'; primary: string; basedOn?: string; rootBranch?: string }
  | { op: 'create'; primary: string; name: string; basedOn?: string; overrides: Array<TaskOverride> }
  | { op: 'isolate'; id: string; name: string; branch: string }
  | { op: 'ready'; id: string; landed?: Record<string, string> }
  | { op: 'reopen'; id: string }
  | { op: 'archive'; primary: string; ids: Array<string> }
  | { op: 'restore'; id: string; replacements: Record<string, string> }
  | { op: 'transcript'; id: string; sessionId: string };
export interface TaskResult {
  tasks?: Array<TaskWorkspace & { sessions: Array<TaskSession> }>;
  choices?: Array<TaskChoice>;
  task?: TaskWorkspace;
  skipped?: Array<{ id: string; reason: string }>;
  transcript?: Array<{ role: 'user' | 'assistant'; text: string }>;
}
