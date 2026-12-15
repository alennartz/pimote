import { randomUUID } from 'node:crypto';
import { isPimoteServerMessageEnvelope } from '../../../shared/dist/index.js';
import type {
  LauncherSessionHit,
  ListReposResponseData,
  ListWorkspaceParentsResponseData,
  ListWorkspacesResponseData,
  SearchLauncherResponseData,
  SessionInfo,
  WorkspaceInfo,
} from '../../../shared/dist/index.js';
import { nameRank, sessionRank, workspaceRank } from '../workspace-search.js';
import { originOf, qualifyId, qualifyPath, unqualify } from './identity.js';
import type { Frame, Origin, Request } from './wire.js';
import { tasks } from './workspaces-tasks.js';
import { aggregate, checked, mergeWindow, prefix, windowOf } from './workspaces-window.js';

function object(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function paths(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((path) => typeof path === 'string');
}

function isListing(data: unknown): data is ListWorkspacesResponseData {
  return object(data) && Array.isArray(data.workspaces) && paths(data.roots) && typeof data.total === 'number' && typeof data.more === 'boolean';
}

function isLauncher(data: unknown): data is SearchLauncherResponseData {
  return object(data) && Array.isArray(data.workspaces) && Array.isArray(data.sessions);
}

function isSessionList(data: unknown): data is { sessions: Array<SessionInfo> } {
  return object(data) && Array.isArray(data.sessions);
}

function isRepos(data: unknown): data is ListReposResponseData {
  return object(data) && Array.isArray(data.repos);
}

function isParents(data: unknown): data is ListWorkspaceParentsResponseData {
  return object(data) && paths(data.paths);
}

function member<T extends { path: string; worktreePath?: string }>(origin: Origin, row: T): T {
  return { ...row, path: qualifyPath(origin, row.path), ...(row.worktreePath && { worktreePath: qualifyPath(origin, row.worktreePath) }) };
}

export function qualifyWorkspace(origin: Origin, row: WorkspaceInfo): WorkspaceInfo {
  if (!origin) {
    return row;
  }
  return {
    ...row,
    path: qualifyPath(origin, row.path),
    repo: row.repo && member(origin, row.repo),
    repos: row.repos?.map((repo) => member(origin, repo)),
    members: row.members?.map((item) => member(origin, item)),
    matchedSessionIds: row.matchedSessionIds?.map((id) => qualifyId(origin, id)),
  };
}

function orderKey(row: WorkspaceInfo) {
  return {
    favorite: Number(row.favorite),
    activity: row.activeSessionCount ? Number.MAX_SAFE_INTEGER : (row.lastActivity ?? 0),
    name: row.name,
    path: row.path,
  };
}

function compare(a: ReturnType<typeof orderKey>, b: ReturnType<typeof orderKey>) {
  return b.favorite - a.favorite || b.activity - a.activity || a.name.localeCompare(b.name) || a.path.localeCompare(b.path);
}

function searchQuery(command: Frame) {
  return typeof command.query === 'string' ? command.query.trim().toLowerCase() : '';
}

function searchOn(origin: Origin, command: Frame): Frame {
  const query = command.query;
  return origin && typeof query === 'string' && originOf(query.trim()) === origin ? { ...command, query: unqualify(origin, query.trim()) } : command;
}

function taskHit<T extends { id: string; primary: string }>(origin: Origin, row: T) {
  return { ...row, id: qualifyId(origin, row.id), primary: qualifyPath(origin, row.primary) };
}

function launcher(request: Request, origins: Array<Origin>, command: Frame) {
  const query = searchQuery(command);
  const limit = typeof command.limit === 'number' && Number.isFinite(command.limit) ? Math.min(25, Math.max(1, Math.trunc(command.limit))) : 10;
  const window = { start: 0, end: limit };
  const sessionScore = (row: LauncherSessionHit) => (query ? nameRank(row.name ?? '', query) || Number(row.firstMessage.toLowerCase().includes(query)) : 0);
  const taskScore = (row: { name: string; primary: string }) => (query ? Math.max(nameRank(row.name, query), nameRank(row.primary.split('/').at(-1) ?? '', query)) : 0);
  return aggregate(
    origins,
    (origin) => checked(request(origin, searchOn(origin, command)), isLauncher),
    (parts) =>
      ({
        workspaces: mergeWindow(
          parts.map(({ origin, data }) => data.workspaces.map((row) => qualifyWorkspace(origin, row))),
          (a, b) => workspaceRank(b, query) - workspaceRank(a, query) || compare(orderKey(a), orderKey(b)),
          window,
        ),
        sessions: mergeWindow(
          parts.map(({ origin, data }) =>
            data.sessions.map((row) => ({
              ...row,
              ...(row.taskId && { taskId: qualifyId(origin, row.taskId) }),
              ...(row.primary && { primary: qualifyPath(origin, row.primary) }),
            })),
          ),
          (a, b) => sessionScore(b) - sessionScore(a) || b.modified - a.modified || a.sessionId.localeCompare(b.sessionId),
          window,
        ),
        tasks: mergeWindow(
          parts.map(({ origin, data }) => (data.tasks ?? []).map((row) => ({ ...taskHit(origin, row), path: qualifyPath(origin, row.path) }))),
          (a, b) => taskScore(b) - taskScore(a),
          window,
        ),
        archivedTasks: mergeWindow(
          parts.map(({ origin, data }) => (data.archivedTasks ?? []).map((row) => taskHit(origin, row))),
          (a, b) => taskScore(b) - taskScore(a),
          window,
        ),
      }) satisfies SearchLauncherResponseData,
  );
}

function newPin() {
  return { token: randomUUID(), order: new Map<string, ReturnType<typeof orderKey>>() };
}

/** One browser connection, with its own order token and delta clock. */
export class Workspaces {
  private pin = newPin();
  private epoch = 0;
  private readonly known = new Map<Origin, Set<string>>();

  constructor(
    private readonly send: (event: Frame) => void,
    private readonly request: Request,
    private readonly origins: () => Array<Origin>,
  ) {}

  command(command: Frame): Promise<Frame> | undefined {
    switch (command.type) {
      case 'list_workspaces':
        return this.list(command);
      case 'search_launcher':
        return launcher(this.request, this.origins(), command);
      case 'list_workspace_parents':
        return aggregate(
          this.origins(),
          (origin) => checked(this.request(origin, command), isParents),
          (parts) => ({
            paths: parts.flatMap(({ origin, data }) => data.paths.map((path) => qualifyPath(origin, path))),
          }),
        );
      case 'list_repos':
        return aggregate(
          this.origins(),
          (origin) => checked(this.request(origin, command), isRepos),
          (parts) => ({
            repos: parts.flatMap(({ origin, data }) => data.repos.map((row) => member(origin, row))),
          }),
        );
      case 'list_sessions':
        return this.sessions(command);
      case 'task_workspace':
        return tasks(this.request, this.origins(), command);
      case 'create_workspace':
      case 'create_persona_workspace':
      case 'create_hub':
      case 'add_hub_member':
      case 'remove_hub_member':
      case 'disband_hub':
        return this.mutate(command);
      default:
        return undefined;
    }
  }

  private async mutate(command: Frame): Promise<Frame> {
    const key = command.type === 'create_workspace' || command.type === 'create_persona_workspace' || command.type === 'create_hub' ? 'root' : 'hubPath';
    const target = command[key];
    if (typeof target !== 'string') {
      return { success: false, error: 'A workspace path is required.' };
    }
    const origin = originOf(target);
    const native: Frame = { ...command, [key]: unqualify(origin, target) };
    const members = command.type === 'create_hub' ? command.memberPaths : command.type === 'add_hub_member' || command.type === 'remove_hub_member' ? [command.memberPath] : [];
    if (!paths(members) || members.some((path) => originOf(path) !== origin)) {
      return { success: false, error: 'Hub members must be on the same server as the hub.' };
    }
    if (command.type === 'create_hub') {
      native.memberPaths = members.map((path) => unqualify(origin, path));
    } else if (members.length) {
      native.memberPath = unqualify(origin, members[0]);
    }
    const response = await this.request(origin, native);
    if (!response.success || command.type !== 'disband_hub') {
      return response;
    }
    if (!object(response.data) || !paths(response.data.removedWorktreePaths)) {
      return { success: false, error: 'Invalid hub response' };
    }
    const { removedWorktreePaths } = response.data;
    return { ...response, data: { removedWorktreePaths: removedWorktreePaths.map((path) => qualifyPath(origin, path)) } };
  }

  private async sessions(command: Frame) {
    const origin = originOf(command.workspacePath);
    const reply = await checked(this.request(origin, command), isSessionList);
    if ('failure' in reply) {
      return reply.failure;
    }
    return { success: true, data: { sessions: reply.data.sessions.map((row) => ({ ...row, id: qualifyId(origin, row.id) })) } };
  }

  private list(command: Frame) {
    const origins = this.origins();
    for (const origin of origins) {
      if (!this.known.has(origin)) {
        this.known.set(origin, new Set());
      }
    }
    const repin = command.repin || (command.orderToken !== undefined && command.orderToken !== this.pin.token);
    if (repin) {
      this.pin = newPin();
    }
    const { pin, epoch } = this;
    const query = searchQuery(command);
    const window = windowOf({ offset: command.offset, limit: command.limit });
    const read = (origin: Origin) =>
      prefix(
        window.end,
        (offset, limit) => checked(this.request(origin, { ...searchOn(origin, command), offset, limit, orderToken: undefined, repin: offset === 0 && repin }), isListing),
        (data) => ({ rows: data.workspaces, total: data.total }),
      );
    return aggregate(origins, read, (parts) => {
      const streams = parts.map(({ origin, data }) =>
        data.rows.map((row) => {
          const workspace = qualifyWorkspace(origin, row);
          const key = pin.order.get(workspace.path) ?? orderKey(workspace);
          pin.order.set(workspace.path, key);
          const rank = row.matchedSessionIds?.length ? sessionRank : workspaceRank(row, query);
          return { workspace, key, rank };
        }),
      );
      const workspaces = mergeWindow(streams, (a, b) => b.rank - a.rank || compare(a.key, b.key), window).map(({ workspace }) => workspace);
      if (epoch === this.epoch) {
        for (const row of workspaces) {
          this.known.get(originOf(row.path))?.add(row.path);
        }
      }
      const total = parts.reduce((sum, { data }) => sum + data.first.total, 0);
      return {
        workspaces,
        roots: parts.flatMap(({ origin, data }) => data.first.roots.map((path) => qualifyPath(origin, path))),
        managerRoot: parts.find(({ origin }) => !origin)?.data.first.managerRoot ?? '',
        epoch,
        total,
        orderToken: pin.token,
        more: window.start + workspaces.length < total,
      } satisfies ListWorkspacesResponseData;
    });
  }

  event(origin: Origin, event: unknown): boolean {
    if (!isPimoteServerMessageEnvelope(event) || !('type' in event) || event.type !== 'workspaces_changed') {
      return false;
    }
    this.delta(origin, event.changed, event.removedPaths);
    return true;
  }

  private delta(origin: Origin, rows: Array<WorkspaceInfo>, removed: Array<string>) {
    const changed = rows.map((row) => qualifyWorkspace(origin, row));
    const removedPaths = removed.map((path) => qualifyPath(origin, path));
    const known = this.known.get(origin);
    for (const row of changed) {
      known?.add(row.path);
    }
    for (const path of removedPaths) {
      known?.delete(path);
    }
    this.send({ type: 'workspaces_changed', changed, removedPaths, epoch: ++this.epoch });
  }

  changed(): void {
    if (!this.known.size) {
      return;
    }
    const origins = new Set(this.origins());
    if (origins.size === this.known.size && [...origins].every((origin) => this.known.has(origin))) {
      return;
    }
    const removedPaths: Array<string> = [];
    for (const [origin, paths] of this.known) {
      if (!origins.has(origin)) {
        removedPaths.push(...paths);
        this.known.delete(origin);
      }
    }
    const added = [...origins].filter((origin) => !this.known.has(origin));
    this.pin = newPin();
    this.send({ type: 'workspaces_changed', changed: [], removedPaths, epoch: ++this.epoch });
    for (const origin of added) {
      const paths = new Set<string>();
      this.known.set(origin, paths);
      void this.announce(origin, paths);
    }
  }

  private async announce(origin: Origin, paths: Set<string>) {
    let offset = 0;
    while (this.known.get(origin) === paths) {
      const epoch = this.epoch;
      const reply = await this.request(origin, { type: 'list_workspaces', offset, limit: 200, includeArchived: true });
      if (!reply.success || !isListing(reply.data) || this.known.get(origin) !== paths) {
        return;
      }
      if (epoch !== this.epoch) {
        continue;
      }
      const { workspaces, more } = reply.data;
      this.delta(origin, workspaces, []);
      if (!more || !workspaces.length) {
        return;
      }
      offset += workspaces.length;
    }
  }
}
