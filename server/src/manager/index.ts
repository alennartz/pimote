export type {
  ManagerToolContext,
  SessionManagerPort,
  WorkspaceRegistryPort,
  WorkspaceUpdatePatch,
  RepoIndexPort,
  CodeWorkspaceCreationPort,
  CodeWorkspaceCreateInput,
  ManagerThemeAssignment,
  ManagerThemeDemoBundle,
  ManagerThemePort,
  ManagedSessionSummary,
  DiskSessionRecord,
  SessionArchiveOutcome,
  SessionResumeOutcome,
  CreateWorkspaceKind,
} from './types.js';
export { createInterpreterExtension, createManagerExtension, createManagerChildExtension, interpreterToolNames } from './extension.js';
export { createManagerThemePort } from './theme-port.js';
export type { ManagerThemePortOptions, ManagerThemePreferencesPort, ManagerThemeProfilesPort } from './theme-port.js';
export { loadManagerExtension } from './attachment.js';
export type { ManagerAttachmentSession } from './attachment.js';
export { seedManagerRoot } from './seed.js';
