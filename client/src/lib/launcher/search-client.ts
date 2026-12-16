import type { LauncherSearchScope, SearchLauncherCommand, SearchLauncherResponseData } from '@pimote/shared';
import type { LauncherMode } from './rotation-launcher.js';
import { connection } from '../stores/connection.svelte.js';
import type { CreateLauncherSearchOptions, LauncherSearchController, LauncherSearchTransport, LauncherSnapshot, ParsedLauncherQuery } from './contracts.js';
import { filterLauncherCommands, parseLauncherQuery } from './query.js';

const DEFAULT_DEBOUNCE_MS = 120;
const DEFAULT_LIMIT = 10;

function emptySnapshot(): LauncherSnapshot {
  return {
    query: parseLauncherQuery(''),
    loading: false,
    error: null,
    workspaces: [],
    tasks: [],
    archivedTasks: [],
    sessions: [],
    commands: [],
  };
}

export function createWsLauncherTransport(): LauncherSearchTransport {
  return {
    async search(params) {
      const command: SearchLauncherCommand = { type: 'search_launcher', ...params };
      const response = await connection.send(command);
      if (!response.success || !response.data) {
        throw new Error(response.error ?? 'Search failed');
      }
      const data = response.data as Partial<SearchLauncherResponseData>;
      if (!Array.isArray(data.workspaces) || !Array.isArray(data.sessions)) {
        throw new Error('Malformed search response');
      }
      return {
        workspaceOrder: Array.isArray(data.workspaceOrder) ? data.workspaceOrder : undefined,
        workspaces: data.workspaces,
        sessions: data.sessions,
        tasks: Array.isArray(data.tasks) ? data.tasks : [],
        archivedTasks: Array.isArray(data.archivedTasks) ? data.archivedTasks : [],
      };
    },
  };
}

export function createLauncherSearch(options: CreateLauncherSearchOptions): LauncherSearchController {
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  let snapshot: LauncherSnapshot = emptySnapshot();
  let generation = 0;
  let mode: LauncherMode = 'global';
  let includeArchived = false;
  let context: SearchLauncherCommand['context'];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  function emit(next: LauncherSnapshot): void {
    snapshot = next;
    options.onChange?.(snapshot);
  }

  function cancelTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  async function runRemote(parsed: ParsedLauncherQuery, gen: number): Promise<void> {
    const scope: LauncherSearchScope = parsed.category === 'workspaces' || parsed.category === 'sessions' ? parsed.category : 'all';
    try {
      const browseWorkspaces = mode === 'global' && !parsed.term && scope !== 'sessions';
      const limit = options.limit ?? (browseWorkspaces ? undefined : DEFAULT_LIMIT);
      const data = await options.transport.search({
        query: parsed.term,
        scope,
        ...(limit !== undefined && { limit }),
        ...(!parsed.term && context && { context }),
        ...(mode === 'task' && { taskCapableOnly: true }),
        ...(includeArchived && { includeArchived: true }),
      });
      if (disposed || gen !== generation) {
        return;
      }
      emit({
        ...snapshot,
        loading: false,
        error: null,
        currentPath: context?.find((row) => row.phase === 'current')?.workspacePath,
        includeArchived,
        workspaceOrder: data.workspaceOrder,
        workspaces: scope === 'sessions' ? [] : mode === 'task' ? data.workspaces.filter((w) => !w.archived && w.taskCount !== undefined) : data.workspaces,
        tasks: scope === 'sessions' || mode === 'task' || mode === 'primary' ? [] : (data.tasks ?? []),
        archivedTasks: includeArchived && scope === 'all' ? (data.archivedTasks ?? []) : [],
        sessions: scope === 'workspaces' ? [] : data.sessions,
      });
    } catch (error) {
      if (disposed || gen !== generation) {
        return;
      }
      const message = error instanceof Error && error.message ? error.message : 'Search failed';
      emit({
        ...snapshot,
        loading: false,
        error: message,
      });
    }
  }

  function updateQuery(raw: string, immediate: boolean): void {
    if (disposed) {
      return;
    }
    cancelTimer();
    const gen = ++generation;
    const parsed = parseLauncherQuery(mode === 'global' ? raw : '#' + raw);
    const commands = parsed.category === 'all' || parsed.category === 'commands' ? filterLauncherCommands(options.getCommands(), parsed.term) : [];

    // Never let a keystroke activate a result from the previous search.
    emit({ ...emptySnapshot(), query: parsed, commands, loading: parsed.category !== 'commands' });
    if (parsed.category === 'commands') {
      return;
    }

    if (immediate || debounceMs <= 0) {
      void runRemote(parsed, gen);
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      void runRemote(parsed, gen);
    }, debounceMs);
  }

  return {
    get snapshot() {
      return snapshot;
    },
    open(initialQuery = '', nextMode = 'global', archived = false) {
      context = options.getContext?.();
      mode = nextMode;
      includeArchived = archived;
      updateQuery(initialQuery, true);
    },
    setQuery(raw: string) {
      updateQuery(raw, false);
    },
    reset() {
      if (disposed) {
        return;
      }
      cancelTimer();
      generation += 1;
      emit(emptySnapshot());
    },
    dispose() {
      disposed = true;
      cancelTimer();
      generation += 1;
    },
  };
}
