import type { AppInfo, LauncherSessionHit, WorkspaceInfo } from '@pimote/shared';
import type { LauncherCommand, LauncherSnapshot } from './contracts.js';
import type { LauncherMode } from './rotation-launcher.js';

interface Row {
  key: string;
  heading: string;
  title: string;
  detail?: string;
  hint?: string;
}

export type WorkspaceHit = Row & ({ kind: 'primary'; workspace: WorkspaceInfo } | { kind: 'task'; task: LauncherSnapshot['tasks'][number] });
export type LauncherHit =
  | WorkspaceHit
  | (Row &
      (
        | { kind: 'session'; session: LauncherSessionHit }
        | { kind: 'command'; command: LauncherCommand }
        | { kind: 'app'; app: AppInfo }
        | { kind: 'archived'; task: LauncherSnapshot['archivedTasks'][number] }
      ));

function workspaceRows(snapshot: LauncherSnapshot, mode: LauncherMode): Array<WorkspaceHit> {
  const heading = mode === 'task' ? 'Primary workspaces · Isolated checkout' : mode === 'primary' ? 'Primary workspaces · New session' : 'Workspaces · New session';
  const destinations = new Map<string, WorkspaceHit>();
  function label(path: string, count?: number) {
    if (path === snapshot.currentPath) {
      return 'Current';
    }
    return count ? `${count} ${count === 1 ? 'session' : 'sessions'}` : undefined;
  }
  for (const workspace of snapshot.workspaces) {
    destinations.set(workspace.path, {
      kind: 'primary',
      workspace,
      key: `primary:${workspace.path}`,
      heading,
      hint: label(workspace.path, workspace.unarchivedSessionCount),
      title: workspace.persona?.name ?? workspace.name,
      detail: [workspace.path, workspace.archived && 'Archived'].filter(Boolean).join(' · '),
    });
  }
  for (const task of snapshot.tasks) {
    destinations.set(task.path, {
      kind: 'task',
      task,
      key: `task:${task.id}`,
      heading,
      hint: label(task.path, task.unarchivedSessionCount),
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

const phases = { current: 'Current', waiting: 'Waiting', done: 'Done', draft: 'Draft', working: 'Working', parked: 'Parked' };

export function launcherResults(snapshot: LauncherSnapshot, mode: LauncherMode, apps: Array<AppInfo>): Array<LauncherHit> {
  const suggestions = mode === 'global' && !snapshot.query.raw.trim() && !snapshot.includeArchived;
  const workspaces = workspaceRows(snapshot, mode);
  const rows: Array<LauncherHit> = suggestions ? workspaces.slice(0, 4) : workspaces;
  for (const session of suggestions ? snapshot.sessions.slice(0, 3) : snapshot.sessions) {
    rows.push({
      kind: 'session',
      session,
      key: `session:${session.sessionId}`,
      heading: snapshot.includeArchived ? 'Sessions' : 'Sessions · Resume',
      hint: session.phase && phases[session.phase],
      title: session.name?.trim() || session.firstMessage.trim() || session.sessionId,
      detail: session.taskArchived
        ? `${session.workspaceName} · Archived task · Show on Home`
        : session.archived
          ? `${session.workspaceName} · Archived · Unarchive & resume`
          : session.workspaceName,
    });
  }
  for (const command of snapshot.commands) {
    rows.push({ kind: 'command', command, key: `command:${command.id}`, heading: 'Commands', title: command.label });
  }
  for (const app of apps) {
    rows.push({ kind: 'app', app, key: `app:${app.slug}`, heading: 'Apps', title: app.title, detail: app.slug });
  }
  for (const task of snapshot.archivedTasks) {
    rows.push({ kind: 'archived', task, key: `archived:${task.id}`, heading: 'Archived tasks', title: task.name, detail: `${task.primary.split('/').at(-1)} · Show on Home` });
  }
  return rows;
}
