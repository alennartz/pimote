import type { AppInfo, LauncherSessionHit, WorkspaceInfo } from '@pimote/shared';
import type { LauncherCommand, LauncherSnapshot } from './contracts.js';
import type { LauncherMode } from './rotation-launcher.js';

interface Row {
  key: string;
  heading: string;
  title: string;
  detail?: string;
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

export function launcherResults(snapshot: LauncherSnapshot, mode: LauncherMode, apps: Array<AppInfo>): Array<LauncherHit> {
  const rows: Array<LauncherHit> = [];
  const paths: Array<WorkspaceHit> = [];
  const term = snapshot.query.term.toLowerCase();
  for (const workspace of snapshot.workspaces) {
    const pathOnly = snapshot.tasks.length > 0 && ![workspace.name, workspace.persona?.name, ...workspace.tags].some((value) => value?.toLowerCase().includes(term));
    const group = pathOnly ? paths : rows;
    group.push({
      kind: 'primary',
      workspace,
      key: `primary:${workspace.path}`,
      heading: pathOnly ? 'Matching paths · New session' : mode === 'task' ? 'Primary workspaces · Isolated checkout' : 'Primary workspaces · New session',
      title: workspace.persona?.name ?? workspace.name,
      detail: [workspace.path, mode !== 'task' && 'Original files', workspace.archived && 'Archived'].filter(Boolean).join(' · '),
    });
  }
  for (const task of snapshot.tasks) {
    rows.push({
      kind: 'task',
      task,
      key: `task:${task.id}`,
      heading: 'Task workspaces · New session',
      title: task.name,
      detail: `${task.primary.split('/').at(-1)} · ${task.ready ? 'Ready' : 'Task'}`,
    });
  }
  rows.push(...paths);
  for (const session of snapshot.sessions) {
    rows.push({
      kind: 'session',
      session,
      key: `session:${session.sessionId}`,
      heading: 'Sessions',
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
