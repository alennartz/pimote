import type { AppInfo, LauncherConversationHit, WorkspaceInfo } from '@pimote/shared';
import { getHarnessLabel } from '../conversation-harness.js';
import { matches, subtitle } from '../agents/directory.js';
import type { DirectoryEntry } from '../agents/directory.js';
import type { LauncherCommand, LauncherSnapshot } from './contracts.js';
import type { LauncherMode } from './rotation-launcher.js';

interface Row {
  key: string;
  heading: string;
  title: string;
  detail?: string;
  hint?: string;
}

interface ManagerDestination {
  id: string;
  label: string;
  managerRoot: string;
}

export type WorkspaceHit = Row &
  ({ kind: 'primary'; workspace: WorkspaceInfo } | { kind: 'task'; task: LauncherSnapshot['tasks'][number] } | { kind: 'manager'; manager: ManagerDestination });
export type LauncherHit =
  | WorkspaceHit
  | (Row &
      (
        | { kind: 'directory'; entry: DirectoryEntry }
        | { kind: 'conversation'; conversation: LauncherConversationHit }
        | { kind: 'command'; command: LauncherCommand }
        | { kind: 'app'; app: AppInfo }
        | { kind: 'archived'; task: LauncherSnapshot['archivedTasks'][number] }
      ));

function workspaceRows(snapshot: LauncherSnapshot, mode: LauncherMode): Array<WorkspaceHit> {
  const heading = mode === 'task' ? 'Primary workspaces · Isolated checkout' : mode === 'primary' ? 'Primary workspaces · New conversation' : 'Workspaces · New conversation';
  const destinations = new Map<string, WorkspaceHit>();
  for (const workspace of snapshot.workspaces) {
    if (workspace.nature === 'agent') {
      continue;
    }
    destinations.set(workspace.path, {
      kind: 'primary',
      workspace,
      key: `primary:${workspace.path}`,
      heading,
      title: workspace.name,
      detail: [workspace.path, workspace.archived && 'Archived'].filter(Boolean).join(' · '),
    });
  }
  for (const task of snapshot.tasks) {
    destinations.set(task.path, {
      kind: 'task',
      task,
      key: `task:${task.id}`,
      heading,
      title: task.name,
      detail: `${task.primary.split('/').at(-1)} · ${task.ready ? 'Ready' : 'Task'}`,
    });
  }
  const order = snapshot.workspaceOrder ?? destinations.keys();
  const rows: Array<WorkspaceHit> = [];
  for (const path of order) {
    const hit = destinations.get(path);
    if (hit) {
      rows.push(hit);
    }
  }
  return rows;
}

function managerRows(snapshot: LauncherSnapshot, managers: ReadonlyArray<ManagerDestination>): Array<WorkspaceHit> {
  const commandsOnly = snapshot.query.category === 'commands';
  const term = snapshot.query.term.toLowerCase();
  const rows: Array<WorkspaceHit> = [];
  for (const manager of managers) {
    const { managerRoot, label, id } = manager;
    // Ask Manager is a separate command for the local Manager.
    if (commandsOnly && !id) {
      continue;
    }
    const title = commandsOnly ? `Ask ${label}` : label;
    const matched = snapshot.workspaces.some((workspace) => workspace.path === managerRoot);
    if (!matched && ![title, managerRoot].some((text) => text.toLowerCase().includes(term))) {
      continue;
    }
    rows.push({
      kind: 'manager',
      manager,
      key: `manager:${managerRoot}`,
      heading: 'Manager',
      title,
      detail: id && title.endsWith(id) ? undefined : id || managerRoot,
    });
  }
  return rows;
}

const phases = { current: 'Current', waiting: 'Waiting', done: 'Done', draft: 'Draft', working: 'Working', active: 'Active', parked: 'Parked' };

export function launcherResults(
  snapshot: LauncherSnapshot,
  mode: LauncherMode,
  apps: Array<AppInfo>,
  managers: ReadonlyArray<ManagerDestination>,
  directory: ReadonlyArray<DirectoryEntry>,
): Array<LauncherHit> {
  const suggestions = mode === 'global' && !snapshot.query.raw.trim() && !snapshot.includeArchived;
  const labels = new Map(managers.map(({ managerRoot, label }) => [managerRoot, label]));
  const rows: Array<LauncherHit> = workspaceRows(snapshot, mode).filter((hit) => hit.kind !== 'primary' || !labels.has(hit.workspace.path));
  const commandsOnly = snapshot.query.category === 'commands';
  const paths = new Set(directory.map((entry) => entry.workspacePath));
  if (!commandsOnly && mode !== 'task' && snapshot.query.category !== 'conversations') {
    rows.push(
      ...managerRows(
        snapshot,
        managers.filter((manager) => !paths.has(manager.managerRoot)),
      ),
    );
  }
  if ((mode === 'global' || mode === 'pick') && (snapshot.query.category === 'all' || snapshot.query.category === 'conversations')) {
    for (const entry of directory) {
      if (!matches(entry, snapshot.query.term)) {
        continue;
      }
      rows.push({ kind: 'directory', entry, key: 'directory:' + entry.id, title: entry.name, heading: 'Agents & teams', detail: subtitle(entry) });
    }
  }
  for (const conversation of suggestions ? snapshot.conversations.slice(0, 3) : snapshot.conversations) {
    if (paths.has(conversation.workspacePath) || conversation.workspace?.nature === 'agent') {
      continue;
    }
    const workspaceName = labels.get(conversation.workspacePath) ?? conversation.workspaceName;
    const detail = `${workspaceName} · ${getHarnessLabel(conversation)}`;
    rows.push({
      kind: 'conversation',
      conversation,
      key: `conversation:${conversation.conversationId}`,
      heading: snapshot.includeArchived ? 'Conversations' : 'Conversations · Resume',
      hint: conversation.phase && phases[conversation.phase],
      title: conversation.name?.trim() || conversation.firstMessage.trim() || conversation.conversationId,
      detail: conversation.taskArchived ? `${detail} · Archived task · Show in Workspaces` : conversation.archived ? `${detail} · Archived · Unarchive & resume` : detail,
    });
  }
  for (const command of snapshot.commands) {
    rows.push({ kind: 'command', command, key: `command:${command.id}`, heading: 'Commands', title: command.label });
  }
  if (commandsOnly) {
    rows.push(...managerRows(snapshot, managers));
  }
  for (const app of apps) {
    rows.push({ kind: 'app', app, key: `app:${app.slug}`, heading: 'Apps', title: app.title, detail: app.slug });
  }
  for (const task of snapshot.archivedTasks) {
    rows.push({
      kind: 'archived',
      task,
      key: `archived:${task.id}`,
      heading: 'Archived tasks',
      title: task.name,
      detail: `${task.primary.split('/').at(-1)} · Show in Workspaces`,
    });
  }
  return rows;
}
