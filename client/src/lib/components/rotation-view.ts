import CircleCheck from '@lucide/svelte/icons/circle-check';
import Clock from '@lucide/svelte/icons/clock';
import FilePen from '@lucide/svelte/icons/file-pen';
import LoaderCircle from '@lucide/svelte/icons/loader-circle';
import MessagesSquare from '@lucide/svelte/icons/messages-square';
import MessageCircleQuestionMark from '@lucide/svelte/icons/message-circle-question-mark';
import { readable } from 'svelte/store';
import type { CompactCommand, HandoffCommand, RotationAction, RotationPhase, RotationRow } from '@pimote/shared';
import { getHarnessLabel } from '#lib/session-harness.js';
import { getSessionDisplayName, shortSessionId } from '#lib/session-summary.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { conversations } from '#lib/stores/conversations.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import type { PerSessionState } from '#lib/stores/session-registry.svelte.js';
import { rotation } from '#lib/stores/rotation.svelte.js';

import type { MenuAnchor } from './rotation-gesture.js';

export const queuePhases = ['done', 'waiting', 'draft'] as const;
export type Group = RotationPhase | 'parked';
export const groupColor: Record<Group, string> = {
  active: 'text-status-active',
  waiting: 'text-status-reconnecting',
  done: 'text-status-connected',
  working: 'text-status-active',
  parked: 'text-muted-foreground',
  draft: 'text-muted-foreground',
};
export const groupStatus = {
  active: { title: 'Active', icon: MessagesSquare, color: groupColor.active },
  waiting: { title: 'Waiting', icon: MessageCircleQuestionMark, color: groupColor.waiting },
  done: { title: 'Done', icon: CircleCheck, color: groupColor.done },
  working: { title: 'Working', icon: LoaderCircle, color: groupColor.working },
  parked: { title: 'Parked', icon: Clock, color: groupColor.parked },
  draft: { title: 'Drafts', icon: FilePen, color: groupColor.draft },
};

export type Panel = { kind: 'queue' | 'parked' } | { kind: 'park' | 'actions'; id: string; anchor?: MenuAnchor };
export interface Entry {
  id: string;
  name: string;
  subtitle: string;
  session: PerSessionState;
  row?: RotationRow;
  archives: Array<{ label: string; menuOnly?: boolean; action: Extract<RotationAction, { op: 'archive' }> }>;
}

export function doneRevision(session: PerSessionState | null) {
  if (!session || session.isStreaming || session.isCompacting) {
    return undefined;
  }
  const row = rotation.snapshot.rows.find((row) => row.sessionId === session.sessionId);
  return row?.phase === 'done' && row.revision !== session.submittedDoneRevision ? row.revision : undefined;
}

export async function dispatchSessionWork(sessionId: string, command: CompactCommand | Omit<HandoffCommand, 'sessionId'>) {
  const session = sessionRegistry.getSessionState(sessionId);
  if (!session) {
    throw new Error('Session view is closed.');
  }
  const revision = doneRevision(session);
  if (revision) {
    session.submittedDoneRevision = revision;
  }
  try {
    const response = command.type === 'handoff' ? await connection.send({ ...command, sessionId }) : await sessionRegistry.sendSurfaceCommand(sessionId, command);
    if (!response.success) {
      throw new Error(response.error ?? (command.type === 'handoff' ? 'Could not hand off conversation.' : 'Could not compact session.'));
    }
  } catch (error) {
    const current = sessionRegistry.getSessionState(sessionId);
    if (revision && current?.submittedDoneRevision === revision) {
      delete current.submittedDoneRevision;
    }
    throw error;
  }
}

export function toggleParking(row: RotationRow, anchor?: MenuAnchor): Panel | null {
  if (!row.park) {
    return { kind: 'park', id: row.sessionId, anchor };
  }
  void rotation.act({ op: 'park', sessionId: row.sessionId, park: null });
  return null;
}

function needsAbort(row: RotationRow, session: PerSessionState) {
  return (
    row.requiresAbort ||
    row.phase === 'working' ||
    session.isStreaming ||
    session.isCompacting ||
    !!session.chat?.kickoff ||
    Object.values(session.bashExecutions).some((execution) => execution.status === 'running') ||
    !!sessionRegistry.getSubagentRoot(row.sessionId)?.nodes.some((child) => child.state === 'running' || child.state === 'waiting' || child.held)
  );
}

export function archiveChoices(row: RotationRow, session: PerSessionState): Entry['archives'] {
  if (session.durable || row.durable) {
    return [];
  }
  const { sessionId, revision, task } = row;
  const base = { op: 'archive' as const, sessionId, revision, ...(task && { token: task.token }) };
  if (needsAbort(row, session)) {
    return [{ label: 'Abort and archive', action: { ...base, scope: 'session', abort: true } }];
  }
  const choices: Entry['archives'] = [{ label: 'Archive session', action: { ...base, scope: 'session' } }];
  if (row.phase === 'done' && task?.allDone) {
    choices.push({
      label: task.remaining === 1 ? 'Archive entire task' : `Archive entire task (${task.remaining} sessions)`,
      action: { ...base, scope: 'task' },
      menuOnly: task.taskGoalComplete === false,
    });
  }
  return choices;
}

/** Snapshot order is FIFO, independent of the registry's profile order. A
 * locally opening session stays reachable but isn't actionable until synced. */
export function rotationView() {
  const { rows, archives, tasks } = rotation.snapshot;
  const pending = new Set(archives.flatMap((archive) => archive.sessionIds));
  const sessions = new Map(sessionRegistry.activeSessions.map((session) => [session.sessionId, session]));
  const taskNames = new Map(tasks.map((task) => [task.id, task.name]));
  const groups: Record<Group, Array<Entry>> = { waiting: [], done: [], working: [], active: [], parked: [], draft: [] };
  const entries = new Map<string, Entry>();
  function add(session: PerSessionState, row?: RotationRow) {
    const id = session.sessionId;
    const park = row?.park;
    const team = isTeamSessionId(id);
    const workspace = connection.managerLabel(session.workspacePath) ?? session.workspaceName;
    const teamName = team ? conversations.teams.find((item) => item.id === id || item.workspacePath === session.workspacePath)?.name : undefined;
    let subtitle = team ? 'Team' : (row?.task?.name ?? workspace);
    if (park?.kind === 'manual') {
      subtitle = 'Until I unpark';
    }
    if (park?.kind === 'until') {
      subtitle = `Until ${new Date(park.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`;
    }
    if (park && ('sessionIds' in park || 'taskIds' in park)) {
      const sessionIds = 'sessionIds' in park ? park.sessionIds : [];
      const taskIds = 'taskIds' in park ? park.taskIds : [];
      const names = sessionIds.map((sessionId) => {
        const target = sessions.get(sessionId);
        return target ? (getSessionDisplayName(target) ?? target.workspaceName) : `Closed session ${shortSessionId(sessionId)}`;
      });
      subtitle = `Until archived: ${[...names, ...taskIds.map((taskId) => taskNames.get(taskId))].filter(Boolean).join(', ')}`;
    }
    const entry: Entry = {
      id,
      session,
      name: row?.followUp ?? getSessionDisplayName(session) ?? workspace,
      subtitle: `${subtitle} · ${getHarnessLabel(session)}`,
      row,
      archives: row && !pending.has(id) ? archiveChoices(row, session) : [],
    };
    groups[park ? 'parked' : (row?.phase ?? (team ? 'active' : 'draft'))].push(entry);
    entries.set(id, entry);
  }
  for (const row of rows) {
    const session = sessions.get(row.sessionId);
    if (session) {
      add(session, row);
    }
  }
  for (const [id, session] of sessions) {
    if (!entries.has(id)) {
      add(session);
    }
  }
  return { entries, groups, highestAtTop: rotation.snapshot.queuePriorityPosition === 'top', current: entries.get(sessionRegistry.viewedSessionId ?? '') };
}

export type View = ReturnType<typeof rotationView>;

export const rotationClock = readable(Date.now(), (set) => {
  set(Date.now());
  const timer = setInterval(() => set(Date.now()), 15_000);
  return () => clearInterval(timer);
});

export function elapsed(since: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  if (minutes < 60) {
    return `${minutes}m`;
  }
  if (minutes < 1440) {
    return `${Math.floor(minutes / 60)}h`;
  }
  return `${Math.floor(minutes / 1440)}d`;
}
