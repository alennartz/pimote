export type {
  ManagerToolContext,
  ConversationManagerPort,
  WorkspaceRegistryPort,
  WorkspaceUpdatePatch,
  RepoIndexPort,
  CodeWorkspaceCreationPort,
  CodeWorkspaceCreateInput,
  ManagerThemeAssignment,
  ManagerThemeDemoBundle,
  ManagerThemePort,
  ManagedConversationSummary,
  DiskConversationRecord,
  ConversationArchiveOutcome,
  ConversationResumeOutcome,
  CreateWorkspaceKind,
} from './types.js';
export { createInterpreterExtension, createManagerExtension, createManagerChildExtension, interpreterToolNames } from './extension.js';
export { createManagerThemePort } from './theme-port.js';
export type { ManagerThemePortOptions, ManagerThemePreferencesPort, ManagerThemeProfilesPort } from './theme-port.js';
export { loadManagerExtension } from './attachment.js';
export type { ManagerAttachmentConversation } from './attachment.js';
export { seedManagerRoot } from './seed.js';
