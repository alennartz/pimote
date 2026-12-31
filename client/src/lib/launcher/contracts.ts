import type { LauncherMode } from './rotation-launcher.js';
import type { LauncherContextRow, LauncherSearchScope, LauncherConversationHit, SearchLauncherResponseData } from '@pimote/shared';

export type LauncherCategory = 'all' | 'workspaces' | 'conversations' | 'commands';
export type LauncherPrefix = '>' | '@' | '#';

export interface ParsedLauncherQuery {
  readonly raw: string;
  readonly category: LauncherCategory;
  readonly prefix: LauncherPrefix | null;
  readonly term: string;
}

export interface LauncherCommand {
  readonly id: string;
  readonly label: string;
  readonly keywords?: ReadonlyArray<string>;
  readonly shortcut?: string;
  readonly group: 'navigation' | 'conversation' | 'app';
  readonly isAvailable?: () => boolean;
  run(): void | Promise<void>;
}

export interface LauncherSearchTransport {
  search(params: {
    query: string;
    scope: LauncherSearchScope;
    limit?: number;
    context?: Array<LauncherContextRow>;
    includeArchived?: boolean;
    taskCapableOnly?: boolean;
  }): Promise<SearchLauncherResponseData>;
}

export interface LauncherSnapshot {
  readonly query: ParsedLauncherQuery;
  readonly loading: boolean;
  readonly error: string | null;
  readonly includeArchived?: boolean;
  readonly workspaceOrder?: ReadonlyArray<string>;
  readonly workspaces: SearchLauncherResponseData['workspaces'];
  readonly tasks: NonNullable<SearchLauncherResponseData['tasks']>;
  readonly archivedTasks: NonNullable<SearchLauncherResponseData['archivedTasks']>;
  readonly conversations: ReadonlyArray<LauncherConversationHit>;
  readonly commands: ReadonlyArray<LauncherCommand>;
}

export interface CreateLauncherSearchOptions {
  readonly transport: LauncherSearchTransport;
  readonly getContext?: () => Array<LauncherContextRow>;
  readonly getCommands: () => ReadonlyArray<LauncherCommand>;
  readonly debounceMs?: number;
  readonly limit?: number;
  readonly onChange?: (snapshot: LauncherSnapshot) => void;
}

export interface LauncherSearchController {
  readonly snapshot: LauncherSnapshot;
  open(initialQuery?: string, mode?: LauncherMode, includeArchived?: boolean): void;
  setQuery(raw: string): void;
  reset(): void;
  dispose(): void;
}

export interface GlobalLauncherActions {
  startConversationInWorkspace(workspacePath: string): void | Promise<void>;
  openConversation(hit: LauncherConversationHit): void | Promise<void>;
}

export interface GlobalLauncherProps {
  transport?: LauncherSearchTransport;
  getCommands?: () => ReadonlyArray<LauncherCommand>;
  actions?: GlobalLauncherActions;
  debounceMs?: number;
}
