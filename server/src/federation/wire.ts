/** Fields inspected while dispatching. Command-specific payloads remain
 * opaque until narrowed by the owning protocol parser. */
export interface Frame {
  type?: string;
  id?: string;
  success?: boolean;
  error?: string;
  data?: unknown;
  sessionId?: string;
  sessionIds?: Array<string>;
  savedSessionId?: string;
  childSessionId?: string;
  expectedSessionId?: string;
  oldSessionId?: string;
  rootSessionId?: string;
  sourceId?: string;
  workspacePath?: string;
  path?: unknown;
  images?: Array<string>;
  request?: unknown;
  action?: unknown;
  park?: unknown;
  federationSilent?: boolean;
  automatic?: boolean;
  order?: Array<string>;
  baseVersion?: number;
  query?: unknown;
  offset?: number;
  limit?: number;
  orderToken?: string;
  repin?: boolean;
  includeArchived?: boolean;
  root?: string;
  hubPath?: string;
  memberPaths?: Array<string>;
  memberPath?: string;
  removedWorktreePaths?: Array<string>;
  paths?: Array<string>;
  workspaces?: unknown;
  sessions?: unknown;
  repos?: unknown;
  roots?: unknown;
  total?: number;
  more?: boolean;
  index?: unknown;
  changed?: unknown;
  removedPaths?: Array<string>;
  epoch?: number;
  archives?: unknown;
  views?: unknown;
  selectedThemeId?: string | null;
  fresh?: boolean;
  managerRoot?: string;
  tasks?: unknown;
  archivedTasks?: unknown;
}
/** Empty for this server, otherwise the persistent server UUID. */
export type Origin = string;
export type Request = (origin: Origin, command: Frame) => Promise<Frame>;
