import type { ConversationInfo } from './protocol.js';
export const MAX_TASK_GOAL_LENGTH = 8000;

export type TaskState = 'active' | 'archived';
export interface TaskCheckout {
  name: string;
  source: string;
  mode: 'shared' | 'worktree' | 'agent';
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
  goal?: string;
  goalUpdatedAt?: number;
  state: TaskState;
  createdAt: number;
  archivedAt?: number;
  archivedBy?: string;
  basedOn?: string;
  checkouts: Array<TaskCheckout>;
}
export interface TaskChoice {
  name: string;
  source: string;
  agent: boolean;
  branches: Array<string>;
  defaultBranch: string;
  inherited: string;
  sharing: Array<string>;
}
export interface TaskConversation extends Pick<ConversationInfo, 'harnessId' | 'harnessLabel' | 'features'> {
  id: string;
  name: string;
  updatedAt: number;
  archived: boolean;
  openUsers?: Array<string>;
  messageCount?: number;
  firstMessage?: string;
  cwd?: string;
}

export interface TaskIndexRow extends TaskWorkspace {
  basedOnName?: string;
  lastActivity: number;
  openConversationCount: number;
  openUsers: Array<string>;
  /** Present when the search also matched conversation text. */
  matchedConversationIds?: Array<string>;
  matchedConversations?: Array<TaskConversation>;
}

export interface TaskIndex {
  rows: Array<TaskIndexRow>;
  /** Counts before tab selection. */
  counts: Record<TaskState, number>;
  total: number;
  /** Matching primary choices, independent of page and primary selection. */
  primaries: Array<{ path: string; name: string }>;
}

export interface TaskIndexRequest {
  op: 'index';
  tab: TaskState | 'all';
  primary?: string;
  query?: string;
  offset?: number;
  limit?: number;
  includeArchived?: boolean;
}

export interface ArchiveIndexRequest {
  op: 'archives';
  scope: 'mine' | 'all';
  query?: string;
  offset?: number;
  limit?: number;
}

export interface ArchiveConversation extends TaskConversation {
  cwd: string;
  archivedAt: number;
}

export type ArchiveRow = { primary: string; primaryName: string; archivedAt: number } & (
  { kind: 'task'; task: TaskWorkspace; conversations: Array<ArchiveConversation> } | { kind: 'conversation'; conversation: ArchiveConversation; task?: TaskWorkspace }
);

export interface ArchiveIndex {
  rows: Array<ArchiveRow>;
  total: number;
}

export type TaskOverride = { name: string; mode: 'shared' } | { name: string; mode: 'worktree'; branch: string };
export interface TaskGitStatus {
  name: string;
  head: string;
  subject: string;
  primary: string;
  branch?: string;
  ahead: number;
  behind: number;
  blocked?: string;
  containedBy?: string;
  unmergedInto?: string;
  squash?: string;
  unverifiedSquash?: string;
  abandoned: Array<string>;
}
export interface TaskArchiveReview {
  checkouts: Array<TaskGitStatus>;
  token?: string;
}
export interface TaskArchiveDecision {
  preserveToken?: string;
  discardToken?: string;
}

export type TaskRequest =
  | TaskIndexRequest
  | ArchiveIndexRequest
  | { op: 'list'; primary: string; id?: string }
  | { op: 'choices'; primary: string; basedOn?: string; rootBranch?: string }
  | { op: 'create'; primary: string; name: string; goal?: string; basedOn?: string; overrides: Array<TaskOverride> }
  | { op: 'set_goal'; id: string; goal: string | null; expectedUpdatedAt?: number }
  | { op: 'isolate'; id: string; name: string; branch: string }
  | { op: 'archive_review'; id: string; landed?: Record<string, string> }
  | { op: 'fast_forward'; id: string; name: string; branch: string; from: string; to: string }
  | ({ op: 'archive'; primary: string; ids: Array<string>; landed?: Record<string, string> } & TaskArchiveDecision)
  | { op: 'restore'; id: string; replacements: Record<string, string> }
  | { op: 'transcript'; id: string; conversationId: string };
export interface TaskResult {
  index?: TaskIndex;
  archives?: ArchiveIndex;
  review?: TaskArchiveReview;
  tasks?: Array<TaskWorkspace & { conversations: Array<TaskConversation> }>;
  choices?: Array<TaskChoice>;
  task?: TaskWorkspace;
  skipped?: Array<{ id: string; reason: string; preserveToken?: string }>;
  transcript?: Array<{ role: 'user' | 'assistant'; text: string }>;
}
