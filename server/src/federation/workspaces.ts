import { randomUUID } from 'node:crypto';
import type {
  ListReposResponseData,
  ListWorkspacesCommand,
  ListWorkspacesResponseData,
  PimoteCommand,
  PimoteEvent,
  SearchLauncherCommand,
  WorkspaceInfo,
} from '../../../shared/dist/index.js';
import { launcherLimits, normalizeWindow, workspacePage } from '../workspace-search.js';
import { launcherResponse } from '../workspace-launcher.js';
import { aggregate, merge, mergeRanked } from './catalog.js';
import type { ReadCatalog } from './catalog.js';
import { originOf, qualifyId, qualifyPath, unqualify } from './identity.js';
import type { Origin, Reply, Request, Send } from './wire.js';
import { tasks } from './workspaces-tasks.js';

function paths(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((path) => typeof path === 'string');
}

function isRepos(data: unknown): data is ListReposResponseData {
  return typeof data === 'object' && data !== null && 'repos' in data && Array.isArray(data.repos);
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
    folderPath: row.folderPath?.map((label, i) => (i === 0 ? qualifyPath(origin, label) : label)),
    repo: row.repo && member(origin, row.repo),
    repos: row.repos?.map((repo) => member(origin, repo)),
    members: row.members?.map((item) => member(origin, item)),
    matchedConversationIds: row.matchedConversationIds?.map((id) => qualifyId(origin, id)),
  };
}

function searchOn(origin: Origin, query?: string) {
  return typeof query === 'string' ? unqualify(origin, query.trim()) : '';
}

function taskHit<T extends { id: string; primary: string }>(origin: Origin, row: T) {
  return { ...row, id: qualifyId(origin, row.id), primary: qualifyPath(origin, row.primary) };
}

function launcher(read: ReadCatalog, origins: Array<Origin>, command: SearchLauncherCommand) {
  const { limit, workspaceLimit } = launcherLimits(command);
  const window = { offset: 0, limit };
  const destinations = { offset: 0, limit: workspaceLimit };
  return aggregate(
    origins,
    (origin) => {
      const context = command.context
        ?.filter((row) => originOf(row.workspacePath) === origin && originOf(row.conversationId) === origin)
        .map(({ conversationId, workspacePath, phase, since }) => ({
          conversationId: unqualify(origin, conversationId),
          workspacePath: unqualify(origin, workspacePath),
          phase,
          since,
        }));
      return read(origin, { ...command, query: searchOn(origin, command.query), context });
    },
    (parts) =>
      launcherResponse({
        workspaces: mergeRanked(parts, (data) => data.workspaces, destinations, qualifyWorkspace),
        conversations: mergeRanked(
          parts,
          (data) => data.conversations,
          window,
          (origin, row) => ({
            ...row,
            conversationId: qualifyId(origin, row.conversationId),
            workspacePath: qualifyPath(origin, row.workspacePath),
            ...(row.taskId && { taskId: qualifyId(origin, row.taskId) }),
            ...(row.primary && { primary: qualifyPath(origin, row.primary) }),
          }),
        ),
        tasks: mergeRanked(
          parts,
          (data) => data.tasks,
          destinations,
          (origin, row) => ({ ...taskHit(origin, row), path: qualifyPath(origin, row.path) }),
        ),
        archivedTasks: mergeRanked(parts, (data) => data.archivedTasks, window, taskHit),
      }),
  );
}

type Mutation = Extract<PimoteCommand, { type: 'create_workspace' | 'create_agent_workspace' | 'create_hub' | 'add_hub_member' | 'remove_hub_member' | 'disband_hub' }>;

/** One browser connection, with its own order token and delta clock. */
export class Workspaces {
  private token = randomUUID();
  private epoch = 0;
  private readonly known = new Map<Origin, Set<string>>();

  constructor(
    private readonly send: Send,
    private readonly request: Request,
    private readonly origins: () => Array<Origin>,
    private readonly read: ReadCatalog,
    private readonly managerName?: (origin: Origin) => string | undefined,
  ) {}

  command(command: PimoteCommand): Promise<Reply> | undefined {
    switch (command.type) {
      case 'list_workspaces':
        return this.list(command);
      case 'search_launcher':
        return launcher(this.read, this.origins(), command);
      case 'list_workspace_parents':
        return aggregate(
          this.origins(),
          async (origin) => {
            const { data, error } = await this.request(origin, command);
            if (!data || typeof data !== 'object' || !('paths' in data) || !paths(data.paths)) {
              throw new Error(error ?? 'Invalid parent listing');
            }
            return data.paths.map((path) => qualifyPath(origin, path));
          },
          (parts) => ({ paths: parts.flatMap(({ data }) => data) }),
        );
      case 'list_repos':
        return aggregate(
          this.origins(),
          async (origin) => {
            const { data, error } = await this.request(origin, command);
            if (!isRepos(data)) {
              throw new Error(error ?? 'Invalid repository listing');
            }
            return data.repos.map((row) => member(origin, row));
          },
          (parts) => ({ repos: parts.flatMap(({ data }) => data) }),
        );
      case 'task_workspace':
        return tasks(this.request, this.origins(), command, this.read);
      case 'create_workspace':
      case 'create_agent_workspace':
      case 'create_hub':
      case 'add_hub_member':
      case 'remove_hub_member':
      case 'disband_hub':
        return this.mutate(command);
      default:
        return undefined;
    }
  }

  private mutate(command: Mutation): Promise<Reply> | undefined {
    const target = 'root' in command ? command.root : command.hubPath;
    if (typeof target !== 'string') {
      return Promise.resolve({ success: false, error: 'A workspace path is required.' });
    }
    const origin = originOf(target);
    const native = { ...command };
    const members = command.type === 'create_hub' ? command.memberPaths : 'memberPath' in command ? [command.memberPath] : [];
    if (!paths(members) || members.some((path) => originOf(path) !== origin)) {
      return Promise.resolve({ success: false, error: 'Hub members must be on the same server as the hub.' });
    }
    if (!origin) {
      return undefined;
    }
    if ('root' in native) {
      native.root = unqualify(origin, target);
    } else {
      native.hubPath = unqualify(origin, target);
    }
    if (native.type === 'create_hub') {
      native.memberPaths = members.map((path) => unqualify(origin, path));
    } else if ('memberPath' in native) {
      native.memberPath = unqualify(origin, native.memberPath);
    }
    return this.request(origin, native).then((response) => this.mutationResult(origin, response));
  }

  private mutationResult(origin: Origin, response: Reply) {
    const { data } = response;
    if (!response.success || !data || typeof data !== 'object') {
      return response;
    }
    if ('workspacePath' in data && typeof data.workspacePath === 'string') {
      return { ...response, data: { ...data, workspacePath: qualifyPath(origin, data.workspacePath) } };
    }
    if ('removedWorktreePaths' in data && paths(data.removedWorktreePaths)) {
      return { ...response, data: { ...data, removedWorktreePaths: data.removedWorktreePaths.map((path) => qualifyPath(origin, path)) } };
    }
    return response;
  }

  private list(command: ListWorkspacesCommand) {
    const origins = this.origins();
    for (const origin of origins) {
      if (!this.known.has(origin)) {
        this.known.set(origin, new Set());
      }
    }
    const repin = command.repin || (command.orderToken !== undefined && command.orderToken !== this.token);
    if (repin) {
      this.token = randomUUID();
    }
    const { token, epoch } = this;
    const window = normalizeWindow(command);
    return aggregate(
      origins,
      (origin) =>
        this.read(origin, {
          type: 'list_workspaces',
          repin,
          query: searchOn(origin, command.query),
          includeArchived: command.includeArchived,
          offset: 0,
          limit: window.offset + window.limit,
        }),
      (parts) => {
        const prefixToken = command.prefixToken;
        const checked =
          typeof prefixToken === 'string'
            ? workspacePage(
                merge(parts, (data) => data.rows, { offset: 0, limit: window.offset + window.limit }, qualifyWorkspace),
                (row) => row.path,
                window,
                prefixToken,
              )
            : undefined;
        const workspaces = checked?.rows ?? merge(parts, (data) => data.rows, window, qualifyWorkspace);
        const offset = checked?.window.offset ?? window.offset;
        if (epoch === this.epoch) {
          for (const row of workspaces) {
            this.known.get(originOf(row.path))?.add(row.path);
          }
        }
        const total = parts.reduce((sum, { data }) => sum + data.total, 0);
        return {
          workspaces,
          roots: parts.flatMap(({ origin, data }) => data.roots.map((path) => qualifyPath(origin, path))),
          managerRoot: parts.find(({ origin }) => !origin)?.data.managerRoot ?? '',
          remoteManagers: parts.flatMap(({ origin, data }) => {
            const name = origin && data.managerRoot && this.managerName?.(origin);
            return name ? [{ id: origin, name, managerRoot: qualifyPath(origin, data.managerRoot) }] : [];
          }),
          epoch,
          total,
          orderToken: token,
          more: offset + workspaces.length < total,
          ...(checked && { window: checked.window }),
        } satisfies ListWorkspacesResponseData;
      },
    );
  }

  event(origin: Origin, event: PimoteEvent): boolean {
    if (event.type !== 'workspaces_changed') {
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
    this.token = randomUUID();
    this.send({ type: 'workspaces_changed', changed: [], removedPaths, epoch: ++this.epoch, remoteManagersChanged: true });
    for (const origin of added) {
      const known = new Set<string>();
      this.known.set(origin, known);
      void this.announce(origin, known);
    }
  }

  private async announce(origin: Origin, known: Set<string>) {
    let offset = 0;
    while (this.known.get(origin) === known) {
      const epoch = this.epoch;
      const reply = await this.read(origin, { type: 'list_workspaces', offset, limit: 200, includeArchived: true }).catch(() => undefined);
      if (!reply || this.known.get(origin) !== known) {
        return;
      }
      if (epoch !== this.epoch) {
        continue;
      }
      this.delta(
        origin,
        reply.rows.map(({ row }) => row),
        [],
      );
      if (!reply.more || !reply.rows.length) {
        return;
      }
      offset += reply.rows.length;
    }
  }
}
