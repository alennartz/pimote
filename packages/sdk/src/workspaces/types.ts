export type WorkspaceNature = 'code' | 'agent';

/** Optional display metadata from an Agent home's .pimote/agent.json. */
export interface AgentInfo {
  name?: string;
  description?: string;
}

/** A source can list an existing Agent home; SOUL.md is required on disk. */
export interface AgentSourceEntry {
  kind: 'agent';
  path: string;
  tags?: Array<string>;
}

/** Repository identity and Git status shared by workspace sources and the wire protocol. */
export interface RepoInfo {
  path: string;
  name: string;
  branch: string | null;
  dirty: boolean;
  /** Commits ahead of upstream; 0 when unknown. */
  ahead: number;
  behind: number;
  /** For an isolated hub member, the checkout whose Git facts these are.
   *  The canonical `path` stays the source repository. */
  worktreePath?: string;
  /** Epoch ms of last conversation activity in this repo, when known. */
  lastActivity?: number;
  /** True when the repo path no longer exists on disk (deleted member, broken symlink). */
  missing?: boolean;
  /** Effective tags (user + source-contributed). Absent when untagged. */
  tags?: Array<string>;
}

/** A repository workspace contributed to the discovery index. */
export interface RepoSourceEntry extends RepoInfo {
  kind: 'repo';
}

/**
 * A primary hub. Pimote materializes a missing hub on first open.
 * The absolute paths in `memberPaths` can also refer to workspaces
 * that do not exist yet.
 */
export interface HubSourceEntry {
  kind: 'hub';
  path: string;
  name: string;
  memberPaths: Array<string>;
  /** Source-contributed tags; shown to the user but not user-removable. */
  tags?: Array<string>;
}

/** A navigation directory, not a workspace. It can be absent until a child opens. */
export interface FolderSourceEntry {
  kind: 'folder';
  /** Absolute directory path. */
  path: string;
  /** Direct children, each with a path immediately below this directory. */
  children: Array<SourceEntry>;
}

export type SourceEntry = RepoSourceEntry | AgentSourceEntry | HubSourceEntry | FolderSourceEntry;

/**
 * A Pimote extension contributes repositories, Agents and hubs, optionally nested
 * under folders, alongside workspaces discovered under scan roots.
 */
export interface WorkspaceSource {
  readonly id: string;
  /** Discover entries; called on cache miss. Must not mutate anything. */
  list(): Promise<Array<SourceEntry>>;
  /**
   * Awaited when a primary workspace opens or Manager touches it without starting
   * a conversation, even if the workspace already exists.
   * Check the path before provisioning a missing repository: every source
   * receives the call. Pimote materializes promised hubs before calling hooks.
   * A thrown error aborts the open and shows its message to the user.
   */
  onWorkspaceOpen?(workspacePath: string): Promise<void>;
}
