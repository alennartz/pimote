import type { LauncherSearchScope, SearchLauncherCommand, SearchLauncherResponseData } from '@pimote/shared';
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
    sessions: [],
    commands: [],
  };
}

export function createWsLauncherTransport(): LauncherSearchTransport {
  return {
    async search(params) {
      const command: SearchLauncherCommand = { type: 'search_launcher', query: params.query, scope: params.scope, limit: params.limit };
      if (params.includeArchived !== undefined) {
        command.includeArchived = params.includeArchived;
      }
      const response = await connection.send(command);
      if (!response.success || !response.data) {
        throw new Error(response.error ?? 'Search failed');
      }
      const data = response.data as Partial<SearchLauncherResponseData>;
      if (!Array.isArray(data.workspaces) || !Array.isArray(data.sessions)) {
        throw new Error('Malformed search response');
      }
      return { workspaces: data.workspaces, sessions: data.sessions, tasks: Array.isArray(data.tasks) ? data.tasks : [] };
    },
  };
}

export function createLauncherSearch(options: CreateLauncherSearchOptions): LauncherSearchController {
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const limit = options.limit ?? DEFAULT_LIMIT;
  let snapshot: LauncherSnapshot = emptySnapshot();
  let generation = 0;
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
      const data = await options.transport.search({
        query: parsed.term,
        scope,
        limit,
      });
      if (disposed || gen !== generation) {
        return;
      }
      emit({
        ...snapshot,
        loading: false,
        error: null,
        workspaces: scope === 'sessions' ? [] : data.workspaces,
        tasks: scope === 'sessions' ? [] : (data.tasks ?? []),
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
    const parsed = parseLauncherQuery(raw);
    const commands = parsed.category === 'all' || parsed.category === 'commands' ? filterLauncherCommands(options.getCommands(), parsed.term) : [];

    if (parsed.category === 'commands') {
      emit({
        query: parsed,
        loading: false,
        error: null,
        workspaces: [],
        tasks: [],
        sessions: [],
        commands,
      });
      return;
    }

    emit({
      query: parsed,
      loading: true,
      error: null,
      workspaces: parsed.category === 'sessions' ? [] : snapshot.workspaces,
      tasks: parsed.category === 'sessions' ? [] : snapshot.tasks,
      sessions: parsed.category === 'workspaces' ? [] : snapshot.sessions,
      commands,
    });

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
    open(initialQuery = '') {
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
