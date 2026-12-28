import { collection } from '@zag-js/tree-view';
import type { SessionInfo, TaskIndexRow, TaskSession, TaskState, WorkspaceInfo } from '@pimote/shared';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { userIdentity } from '#lib/stores/user-identity.svelte.js';
import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';

export interface TreeTasks {
  rows: Array<TaskIndexRow>;
  tab: 'all' | TaskState;
  sessions: (task: TaskIndexRow) => Array<TaskSession> | undefined;
}

type Folder = { kind: 'folder'; count: number };
type Entry =
  | Folder
  | { kind: 'primary'; workspace: WorkspaceInfo; tasks: Array<TaskIndexRow>; contextOnly: boolean }
  | { kind: 'task'; task: TaskIndexRow; loaded: boolean }
  | { kind: 'session'; session: SessionInfo; path: string }
  | { kind: 'task-session'; session: TaskSession; task: TaskIndexRow };
export type HomeNode = Entry & { value: string; label: string; children: Array<HomeNode> };

function group(session: SessionInfo | TaskSession) {
  if (session.archived) {
    return 3;
  }
  if (sessionRegistry.isActiveSession(session.id) || session.openUsers?.includes(userIdentity.connectionName)) {
    return 0;
  }
  return session.openUsers?.length ? 1 : 2;
}
function modified(session: SessionInfo | TaskSession) {
  return 'updatedAt' in session ? session.updatedAt : Date.parse(session.modified);
}
function conversations<T extends SessionInfo | TaskSession>(sessions: Array<T>, includeArchived = false) {
  return sessions.filter((s) => !s.archived || includeArchived || workspaceStore.showArchived).sort((a, b) => group(a) - group(b) || modified(b) - modified(a));
}

export function foldersOf(workspace: WorkspaceInfo) {
  const path = workspace.folderPath ?? [];
  return path.map((label, i) => ({ label, key: 'folder:' + JSON.stringify(path.slice(0, i + 1)) }));
}

export function workspaceTree(matches: Array<WorkspaceInfo>, tasks: TreeTasks | undefined, searching: boolean, choices: ReadonlyMap<string, boolean>, expandAll?: boolean) {
  const rootNode: HomeNode = { kind: 'folder', value: 'root', label: 'Workspaces', children: [], count: 0 };
  const folders = new Map<string, HomeNode & Folder>();
  const owners = Map.groupBy(tasks?.rows ?? [], (t) => t.primary);
  const filtered = !!tasks && tasks.tab !== 'all';
  const expandedValue: Array<string> = [];
  const entries = new Map(matches.map((w) => [w.path, w]));
  const directHits = new Set(entries.keys());
  // A task or one of its sessions can match without its primary matching.
  if (searching) {
    for (const workspace of workspaceStore.workspaces) {
      if (!workspace.persona?.durable && owners.has(workspace.path) && !(workspaceStore.hideMissing && workspace.missing)) {
        entries.set(workspace.path, workspace);
      }
    }
  }
  const expand = (value: string, initial: boolean) => {
    const open = choices.get(value) ?? expandAll ?? initial;
    if (open) {
      expandedValue.push(value);
    }
    return open;
  };
  for (const workspace of entries.values()) {
    const { path } = workspace;
    const owned = owners.get(path) ?? [];
    if (filtered && !owned.length) {
      continue;
    }
    const contextOnly = filtered || !directHits.has(path);
    let parent = rootNode;
    for (const { key, label } of foldersOf(workspace)) {
      let folder = folders.get(key);
      if (!folder) {
        folder = { kind: 'folder', value: key, label, children: [], count: 0 };
        folders.set(key, folder);
        parent.children.push(folder);
        expand(key, true);
      }
      folder.count += owned.length;
      parent = folder;
    }
    const children: Array<HomeNode> = [];
    parent.children.push({ kind: 'primary', value: path, label: workspace.persona?.name ?? workspace.name, workspace, children, tasks: owned, contextOnly });
    if (workspace.missing) {
      continue;
    }
    const previews = searching && !contextOnly ? workspaceStore.matchingSessions(path) : [];
    const open = expand(path, filtered || (searching && (!!previews.length || !!owned.length)));
    for (const task of owned) {
      const value = 'task:' + task.id;
      const expanded = expand(value, searching && !!task.matchedSessions?.length);
      const history = expanded ? tasks?.sessions(task) : undefined;
      children.push({
        kind: 'task',
        value,
        label: task.name,
        task,
        loaded: !!history,
        children: conversations(history ?? [], task.state === 'archived').map((session) => ({
          kind: 'task-session',
          task,
          session,
          value: 'session:' + session.id,
          label: session.name || session.firstMessage || session.id,
          children: [],
        })),
      });
    }
    if (open && !contextOnly) {
      const sessions = searching && !expandAll && !choices.has(path) ? previews : workspaceStore.visibleSessions(path);
      for (const session of conversations(sessions)) {
        children.push({ kind: 'session', path, session, value: 'session:' + session.id, label: session.name || session.firstMessage || session.id, children: [] });
      }
    }
  }
  if (!searching) {
    for (const branch of [rootNode, ...folders.values()]) {
      branch.children.sort((a, b) => {
        if (a.kind !== 'folder') {
          return b.kind === 'folder' ? 1 : 0;
        }
        return b.kind === 'folder' ? a.label.localeCompare(b.label) : -1;
      });
    }
  }
  return {
    collection: collection<HomeNode>({
      rootNode,
      nodeToChildrenCount: (n) => (n.kind === 'task' || (n.kind === 'primary' && !n.workspace.missing) ? n.children.length : undefined),
    }),
    expandedValue,
  };
}
