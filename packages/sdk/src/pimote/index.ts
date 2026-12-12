import type { WorkspaceSource } from '../workspaces/types.js';

/**
 * A server-global Pimote extension.
 *
 * The host creates a fresh context for each runtime. Extensions must keep all
 * registrations behind that context because the host invalidates it on reload.
 */
export type PimoteExtension = (context: PimoteExtensionContext) => void | Promise<void>;

/**
 * Context exposed to server-global Pimote extensions.
 *
 * This is intentionally separate from pi's session-scoped ExtensionAPI. Pimote
 * extensions contribute workspace discovery, global settings files, and read-only
 * theme files and can subscribe to session archive notifications.
 */
export interface PimoteExtensionContext {
  readonly workspaces: {
    registerSource(source: WorkspaceSource): void;
  };
  readonly settings: {
    registerFile(path: string): void;
  };
  readonly themes: {
    /** Register a versioned JSON theme file relative to the extension entry. */
    registerFile(path: string): void;
  };
  readonly sessions: {
    /** Extra extension paths Pimote would pass to Pi for a session opened in this directory. */
    additionalExtensionPaths(cwd: string): Promise<ReadonlyArray<string>>;
  };
  on(event: 'shutdown', handler: PimoteShutdownHandler): () => void;
  /** Subscribe to completed archives of saved sessions. The host does not await the handler. */
  on(event: 'session_archived', handler: PimoteSessionArchivedHandler): () => void;
}

export type PimoteShutdownHandler = () => void | Promise<void>;
export type PimoteSessionArchivedHandler = (transcriptPath: string) => void | Promise<void>;
