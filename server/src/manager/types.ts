import type { WorkspaceInfo, HubMemberRepresentation, ThemeDiagnostic, ThemeSourceKind, UserSummary } from '../../../shared/dist/index.js';
import type { QueuePeers } from '../federation/queue-link.js';
import type { RotationSubscriptions } from '../rotation-subscriptions.js';
import type { Rotation } from '../rotation.js';
import type { CompletionPort } from './completion-tools.js';
import type { WorkspaceListingService } from '../workspace-listing.js';
import type { PimoteConfig } from '../config.js';
import type { TaskWorkspaces } from '../task-workspaces.js';

/** Live snapshot of one open session, as the manager tools see it. */
export interface ManagedSessionSummary {
  sessionId: string;
  name?: string;
  workspacePath: string;
  status: 'working' | 'idle';
  needsAttention: boolean;
}

/** One on-disk session record for a workspace, as the manager tools see it. */
export interface DiskSessionRecord {
  id: string;
  /** User-defined display name, when the session has one. */
  name?: string;
  /** First user message; empty string when the session has none. */
  firstMessage: string;
  /** ISO 8601 timestamps. */
  created: string;
  modified: string;
  messageCount: number;
  /** True when flagged archived in the session metadata store. */
  archived: boolean;
}

/** Per-session outcome of a manager archive request. */
export interface SessionArchiveOutcome {
  sessionId: string;
  /** - `archived`: on-disk record marked archived.
   *  - `open_slot_evicted`: the session was live; its slot was closed and the
   *    on-disk record marked archived.
   *  - `not_found`: no live slot and no on-disk record in any workspace. */
  outcome: 'archived' | 'open_slot_evicted' | 'not_found' | 'error';
  error?: string;
}

/** Outcome of explicitly resuming one existing session by id. */
export interface SessionResumeOutcome {
  sessionId: string;
  /** The session's effective workspace path, when the session exists. */
  workspacePath?: string;
  /** - `resumed`: the original record is now open (and was unarchived when needed).
   *  - `already_open`: the original session was already live and unarchived.
   *  - `not_found`: no live slot and no on-disk record in any known workspace. */
  outcome: 'resumed' | 'already_open' | 'not_found';
}

/**
 * Narrow session-manager seam for manager tools (DI port per DR-039 —
 * structural interfaces only where they serve dependency injection; the real
 * session manager is checked against this seam at the single construction
 * site).
 */
export interface SessionManagerPort {
  /** All currently open sessions across every workspace. */
  getAllSessions(): Array<ManagedSessionSummary>;

  /** On-disk session records for one workspace (pi SessionManager.list
   *  for that cwd — open and closed sessions alike). The optional signal is
   *  the caller's interruption hook: an aborted read rejects promptly while
   *  any shared cache fill completes for the next reader (DR-072). */
  listDiskSessions(workspacePath: string, signal?: AbortSignal): Promise<Array<DiskSessionRecord>>;

  /** Start a new session in the workspace — the same path the open_session WS
   *  command uses. A firstMessage, when given, is sent to the new session
   *  immediately (the agent run continues in the background); resolves to the
   *  new session id. */
  openSession(workspacePath: string, firstMessage?: string): Promise<string>;

  /** Archive sessions on disk using the canonical archive flow; a session
   *  that is currently open has its live slot evicted (closed) as part of
   *  archiving. Reports a per-id outcome. */
  archiveSessions(sessionIds: Array<string>): Promise<Array<SessionArchiveOutcome>>;

  /** Explicitly resume one existing session by id. An archived record's
   *  original file is opened first, then its archive flag is cleared. This
   *  never creates a new session and returns the original id. */
  resumeSession(sessionId: string): Promise<SessionResumeOutcome>;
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
 * curation over all included entries, code and persona alike, plus hub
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
  /** `memberRepresentation` selects the code-member layout: symlinks by
   *  default, or nested detached worktrees. Persona members always symlink. */
  createHub(input: {
    name: string;
    root: string;
    memberPaths: Array<string>;
    memberRepresentation?: HubMemberRepresentation;
    body?: string;
    description?: string;
    personaText?: string;
  }): Promise<{ path: string }>;
  addMember(hubPath: string, memberPath: string): Promise<void>;
  removeMember(hubPath: string, memberPath: string): Promise<void>;
  /** Disband a worktree hub: remove its nested worktrees and delete the hub
   *  directory. Symlink hubs reject. Returns the removed checkout paths. */
  disbandHub(hubPath: string): Promise<{ removedWorktreePaths: Array<string> }>;
}

/** Narrow activity seam for guarded hub disband: the registry closes idle
 *  session slots and checks the hub subtree for remaining activity through
 *  this port — never the session manager directly. */
export interface HubActivityPort {
  /** Close idle, observerless session slots rooted at or below any requested
   *  path through the canonical close lifecycle, then return the subset of
   *  `paths` that remain busy: sessions still working or observed, and
   *  external pi processes. Fails closed when an activity source fails. */
  closeIdleSessionsAt(paths: ReadonlyArray<string>): Promise<ReadonlyArray<string>>;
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
 * `persona`) materializes its workspace on disk (its documented tool contract
 * owns those files), then signals discovery invalidation through
 * `repos.invalidateListing()` and fans the `workspaces_changed` delta out
 * through `notifyWorkspacesChanged()`.
 */
export interface ManagerToolContext {
  serverId?: string;
  sessions: SessionManagerPort;
  completion?: CompletionPort;
  queue?: {
    peers?: QueuePeers;
    subscriptions?: Pick<RotationSubscriptions, 'subscribe' | 'refreshInterpreter' | 'unsubscribe' | 'readSession' | 'answer'>;
    listUsers(): Array<{ username: string; connected: boolean }>;
    close(username: string, sessionId: string): Promise<boolean>;
    rotation: Pick<Rotation, 'workRows' | 'snapshot' | 'action' | 'archiveOpenSession' | 'scheduleFollowUp'>;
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
   *  (repositories, plain personas): registry-routed mutations broadcast
   *  through the registry's own onChange channel. */
  notifyWorkspacesChanged(changedPaths: Array<string>): void;
  config: PimoteConfig;
}

/** Workspace kinds `pimote_create_workspace` creates (DR-062): the four wizard
 *  shapes in one parameterized tool. */
export type CreateWorkspaceKind = 'repository' | 'persona' | 'hub' | 'team';
