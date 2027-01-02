import type { WorkspaceInfo, ConversationHarnessDescriptor, ThemeDiagnostic, ThemeSourceKind, UserSummary } from '../../../shared/dist/index.js';
import type { QueuePeers } from '../federation/queue-link.js';
import type { RotationSubscriptions } from '../rotation-subscriptions.js';
import type { Rotation } from '../rotation.js';
import type { DirectoryPort } from './directory-tools.js';
import type { SettingsPort } from './settings-tools.js';
import type { CompletionPort } from './completion-tools.js';
import type { WorkspaceListingService } from '../workspace-listing.js';
import type { PimoteConfig } from '../config.js';
import type { TaskWorkspaces } from '../task-workspaces.js';

/** Live snapshot of one open conversation, as the manager tools see it. */
export interface ManagedConversationSummary {
  conversationId: string;
  name?: string;
  workspacePath: string;
  status: 'working' | 'idle';
  needsAttention: boolean;
}

/** One on-disk conversation record for a workspace, as the manager tools see it. */
export interface DiskConversationRecord {
  id: string;
  harnessId?: string;
  harnessLabel?: string;
  /** User-defined display name, when the conversation has one. */
  name?: string;
  /** First user message; empty string when the conversation has none. */
  firstMessage: string;
  /** ISO 8601 timestamps. */
  created: string;
  modified: string;
  messageCount: number;
  /** True when the conversation is archived. */
  archived: boolean;
}

/** Per-conversation outcome of a manager archive request. */
export interface ConversationArchiveOutcome {
  conversationId: string;
  /** - `archived`: on-disk record marked archived.
   *  - `open_slot_evicted`: the conversation was live; its slot was closed and the
   *    on-disk record marked archived.
   *  - `not_found`: no live slot and no on-disk record in any workspace. */
  outcome: 'archived' | 'open_slot_evicted' | 'not_found' | 'error';
  error?: string;
}

/** Outcome of explicitly resuming one existing conversation by id. */
export interface ConversationResumeOutcome {
  conversationId: string;
  /** The conversation's effective workspace path, when the conversation exists. */
  workspacePath?: string;
  /** - `resumed`: the original record is now open (and was unarchived when needed).
   *  - `already_open`: the original conversation was already live and unarchived.
   *  - `not_found`: no live slot and no on-disk record in any known workspace. */
  outcome: 'resumed' | 'already_open' | 'not_found';
}

/**
 * Narrow conversation-manager seam for manager tools (DI port per DR-039 —
 * structural interfaces only where they serve dependency injection; the real
 * conversation manager is checked against this seam at the single construction
 * site).
 */
export interface ConversationManagerPort {
  /** All currently open conversations across every workspace. */
  getAllConversations(): Array<ManagedConversationSummary>;

  listHarnesses?(): ReadonlyArray<ConversationHarnessDescriptor>;

  /** Saved conversation records for one workspace, open and closed. An aborted read
   *  rejects promptly while any shared cache fill completes (DR-072). */
  listDiskConversations(workspacePath: string, signal?: AbortSignal): Promise<Array<DiskConversationRecord>>;

  /** Open the Agent's pinned chat or a new code conversation, dispatching any
   *  firstMessage without waiting for the background run to complete. */
  openConversation(workspacePath: string, firstMessage?: string, harnessId?: string): Promise<string>;

  /** Archive conversations on disk using the canonical archive flow; a conversation
   *  that is currently open has its live slot evicted (closed) as part of
   *  archiving. Reports a per-id outcome. */
  archiveConversations(conversationIds: Array<string>): Promise<Array<ConversationArchiveOutcome>>;

  /** Explicitly resume one existing conversation by id. An archived record's
   *  original file is opened first, then its archive flag is cleared. This
   *  never creates a new conversation and returns the original id. */
  resumeConversation(conversationId: string): Promise<ConversationResumeOutcome>;
}

/** Narrow RepoIndex seam for manager tools: discovery freshness and open hooks. Git facts reach
 *  the toolset through WorkspaceInfo rows (`repo`, hub `repos`) - no tool reads
 *  the repo view directly (DR-062). */
export interface RepoIndexPort {
  runOpenHooks(workspacePath: string): Promise<void>;
  /** Invalidate the workspace-model discovery listing so a background re-walk
   *  picks up on-disk changes. Pair with `notifyWorkspacesChanged` when clients
   *  must see the change: invalidation alone notifies nobody. */
  invalidateListing(): void;
}

/** Curation patch for one workspace entry; keyed by canonical entry path. */
export interface WorkspaceUpdatePatch {
  workspacePath: string;
  favorite?: boolean;
  archived?: boolean;
  addTags?: Array<string>;
  removeTags?: Array<string>;
}

/**
 * Workspace-registry seam for manager tools (narrow DI port per DR-039):
 * curation over all included entries, code workspaces and Agents alike, plus hub
 * materialization and membership mutations. Structural mutations invalidate
 * discovery before broadcasting; curation emits its delta through `onChange`.
 */
export interface WorkspaceRegistryPort {
  /** The optional signal is the caller's interruption hook: the caller
   *  races the listing (cold-walk discovery included) and rejects on abort
   *  while shared work completes for the next reader (DR-072). */
  list(signal?: AbortSignal): Promise<Array<WorkspaceInfo>>;
  /** Identity rows and warm status only. This path never waits on git probes. */
  listLazy?(signal?: AbortSignal): Promise<Array<WorkspaceInfo>>;
  /** Deliver requested git facts later through the workspace delta channel. */
  requestStatusRefresh?(rows: ReadonlyArray<WorkspaceInfo>): Promise<void>;
  update(patch: WorkspaceUpdatePatch): Promise<void>;
  createHub(input: { name: string; root: string; memberPaths: Array<string>; body?: string }): Promise<{ path: string }>;
  addMember(hubPath: string, memberPath: string): Promise<void>;
  removeMember(hubPath: string, memberPath: string): Promise<void>;
  /** Disband a worktree hub: remove its nested worktrees and delete the hub
   *  directory. Symlink hubs reject. Returns the removed checkout paths. */
  disbandHub(hubPath: string): Promise<{ removedWorktreePaths: Array<string> }>;
}

/** Narrow activity seam for guarded hub disband: the registry closes idle
 *  conversation slots and checks the hub subtree for remaining activity through
 *  this port — never the conversation manager directly. */
export interface HubActivityPort {
  /** Close idle, observerless conversation slots rooted at or below any requested
   *  path through the canonical close lifecycle, then return the subset of
   *  `paths` that remain busy: conversations still working or observed, and
   *  external pi processes. Fails closed when an activity source fails. */
  closeIdleConversationsAt(paths: ReadonlyArray<string>, except?: ReadonlySet<string>): Promise<ReadonlyArray<string>>;
}

/** Input for core code-workspace creation (`pimote_create_workspace`, kind `code`). */
export interface CodeWorkspaceCreateInput {
  /** Existing workspace the repository is created under (validated by the
   * caller against the scan roots before the seam is invoked). */
  root: string;
  name: string;
  /** Seeded AGENTS.md body; the stub is written even when empty. */
  body?: string;
}

/**
 * Narrow core port for manager tools: one code-workspace creation through
 * Pimote's built-in creator plus the AGENTS.md seed. This is the same core
 * operation used by the ws-handler `create_workspace` command.
 */
export interface CodeWorkspaceCreationPort {
  create(input: CodeWorkspaceCreateInput): Promise<{ workspacePath: string }>;
}

/** The compact result returned after changing one known user's theme. */
export interface ManagerThemeAssignment {
  user: string;
  selectedThemeId: string | null;
  activeThemeId: string;
  themeName: string;
  colorScheme: 'light' | 'dark';
  source: ThemeSourceKind;
}

/** A prepared theme-demo bundle before the static-host tool registers it. */
export interface ManagerThemeDemoBundle {
  folderPath: string;
  title: string;
  themeIds: Array<string>;
  diagnostics: Array<ThemeDiagnostic>;
}

/** Theme administration and draft-preview seam for manager tools. */
export interface ManagerThemePort {
  /** Persisted profiles only. A call never creates a user. */
  listKnownUsers(): Array<UserSummary>;
  /** Validate and persist a theme for an already-known user. */
  setKnownUserTheme(user: string, themeId: string | null): Promise<ManagerThemeAssignment>;
  /** Prepare a static bundle containing every valid theme in one file. */
  prepareDemo(themeFile: string, signal?: AbortSignal): Promise<ManagerThemeDemoBundle>;
}

/**
 * Everything the manager extension's pimote toolset may act through. Tools
 * act only via these ports — never raw fs, never the real server internals.
 * One deliberate exception: `pimote_create_workspace` (kinds `code` and
 * `agent`) materializes its workspace on disk (its documented tool contract
 * owns those files), then signals discovery invalidation through
 * `repos.invalidateListing()` and fans the `workspaces_changed` delta out
 * through `notifyWorkspacesChanged()`.
 */
export interface ManagerToolContext {
  serverId?: string;
  conversations: ConversationManagerPort;
  completion?: CompletionPort;
  agents?: DirectoryPort &
    SettingsPort & {
      deleteAgent(agentId: string, confirmPath: string, signal?: AbortSignal): Promise<string>;
    };
  queue?: {
    peers?: QueuePeers;
    requester?: () => string;
    monitoring?: () => boolean;
    subscriptions?: Pick<RotationSubscriptions, 'subscribe' | 'view' | 'unsubscribe' | 'readConversation' | 'answer'>;
    listUsers(): Array<{ username: string; connected: boolean }>;
    close(username: string, conversationId: string): Promise<boolean>;
    rotation: Pick<Rotation, 'workRows' | 'snapshot' | 'action' | 'archiveOpenConversation' | 'scheduleFollowUp'>;
  };
  taskIndex?: WorkspaceListingService['taskIndex'];
  taskWorkspaces?: Pick<TaskWorkspaces, 'paths' | 'primaryFor' | 'request' | 'decorate'>;
  workspaces: WorkspaceRegistryPort;
  repos: RepoIndexPort;
  creators: CodeWorkspaceCreationPort;
  themes: ManagerThemePort;
  /** Broadcast a `workspaces_changed` delta to every connected client — the same
   *  channel the ws-handler `create_workspace` flow uses. Paired with
   *  `repos.invalidateListing()` after a creation that bypasses the registry
   *  (repositories, Agents): registry-routed mutations broadcast
   *  through the registry's own onChange channel. */
  notifyWorkspacesChanged(changedPaths: Array<string>): void;
  config: PimoteConfig;
}

/** Workspace kinds `pimote_create_workspace` creates (DR-062): the four wizard
 *  shapes in one parameterized tool. */
export type CreateWorkspaceKind = 'repository' | 'agent' | 'hub';
