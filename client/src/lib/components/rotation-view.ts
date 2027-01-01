import CircleCheck from '@lucide/svelte/icons/circle-check';
import Clock from '@lucide/svelte/icons/clock';
import FilePen from '@lucide/svelte/icons/file-pen';
import LoaderCircle from '@lucide/svelte/icons/loader-circle';
import MessagesSquare from '@lucide/svelte/icons/messages-square';
import MessageCircleQuestionMark from '@lucide/svelte/icons/message-circle-question-mark';
import { readable } from 'svelte/store';
import { isTeamConversationId } from '@pimote/shared';
import type { RotationAction, RotationPhase, RotationRow } from '@pimote/shared';
import { getHarnessLabel } from '#lib/conversation-harness.js';
import { getConversationDisplayName, shortConversationId } from '#lib/conversation-summary.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import type { PerConversationState } from '#lib/stores/conversation-registry.svelte.js';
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
  conversation: PerConversationState;
  agentChat: boolean;
  archived: boolean;
  row?: RotationRow;
  archives: Array<{ label: string; menuOnly?: boolean; action: Extract<RotationAction, { op: 'archive' }> }>;
}

export function completionActionId(conversationId: string) {
  return `completion-action-${conversationId}`;
}

export function doneRevision(conversation: PerConversationState | null) {
  if (!conversation || conversation.archived || conversation.isStreaming || conversation.isCompacting) {
    return undefined;
  }
  const row = rotation.snapshot.rows.find((row) => row.conversationId === conversation.conversationId);
  return row?.phase === 'done' && row.revision !== conversation.submittedDoneRevision ? row.revision : undefined;
}

export async function compactConversation(conversation: PerConversationState, customInstructions?: string) {
  const { conversationId } = conversation;
  const revision = doneRevision(conversation);
  if (revision) {
    conversation.submittedDoneRevision = revision;
  }
  try {
    const response = await conversationRegistry.sendSurfaceCommand(conversationId, { type: 'compact', customInstructions });
    if (!response.success) {
      throw new Error(response.error ?? 'Could not compact conversation.');
    }
  } catch (error) {
    const current = conversationRegistry.getConversationState(conversationId);
    if (revision && current?.submittedDoneRevision === revision) {
      delete current.submittedDoneRevision;
    }
    throw error;
  }
}

export function toggleParking(row: RotationRow, anchor?: MenuAnchor): Panel | null {
  if (!row.park) {
    return { kind: 'park', id: row.conversationId, anchor };
  }
  void rotation.act({ op: 'park', conversationId: row.conversationId, park: null });
  return null;
}

function needsAbort(row: RotationRow, conversation: PerConversationState) {
  return (
    row.requiresAbort ||
    row.phase === 'working' ||
    conversation.isStreaming ||
    conversation.isCompacting ||
    !!conversation.chat?.kickoff ||
    Object.values(conversation.bashExecutions).some((execution) => execution.status === 'running') ||
    !!conversationRegistry.getSubagentRoot(row.conversationId)?.nodes.some((child) => child.state === 'running' || child.state === 'waiting' || child.held)
  );
}

export function archiveChoices(row: RotationRow, conversation: PerConversationState): Entry['archives'] {
  if (conversation.archived || row.archived || conversation.durable || row.durable) {
    return [];
  }
  const { conversationId, revision, task } = row;
  const base = { op: 'archive' as const, conversationId, revision, ...(task && { token: task.token }) };
  if (needsAbort(row, conversation)) {
    return [{ label: 'Abort and archive', action: { ...base, scope: 'conversation', abort: true } }];
  }
  const choices: Entry['archives'] = [{ label: 'Archive conversation', action: { ...base, scope: 'conversation' } }];
  if (row.phase === 'done' && task?.allDone) {
    choices.push({
      label: task.remaining === 1 ? 'Archive entire task' : `Archive entire task (${task.remaining} conversations)`,
      action: { ...base, scope: 'task' },
      menuOnly: task.taskGoalComplete === false,
    });
  }
  return choices;
}

/** Snapshot order is FIFO, independent of the registry's profile order. A
 * locally opening conversation stays reachable but isn't actionable until synced. */
export function rotationView() {
  const { rows, archives, tasks } = rotation.snapshot;
  const pending = new Set(archives.flatMap((archive) => archive.conversationIds));
  const conversations = new Map(conversationRegistry.activeConversations.map((conversation) => [conversation.conversationId, conversation]));
  const taskNames = new Map(tasks.map((task) => [task.id, task.name]));
  const groups: Record<Group, Array<Entry>> = { waiting: [], done: [], working: [], active: [], parked: [], draft: [] };
  const entries = new Map<string, Entry>();
  function add(conversation: PerConversationState, row?: RotationRow) {
    const id = conversation.conversationId;
    const archived = !!(conversation.archived || row?.archived);
    const park = archived ? undefined : row?.park;
    const team = isTeamConversationId(id);
    const workspace = connection.managerLabel(conversation.workspacePath) ?? conversation.workspaceName;
    const teamName = team ? conversationDirectory.teams.find((item) => item.id === id || item.workspacePath === conversation.workspacePath)?.name : undefined;
    let subtitle = team ? 'Team' : (row?.task?.name ?? workspace);
    if (park?.kind === 'manual') {
      subtitle = 'Until I unpark';
    }
    if (park?.kind === 'until') {
      subtitle = `Until ${new Date(park.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`;
    }
    if (park && ('conversationIds' in park || 'taskIds' in park)) {
      const conversationIds = 'conversationIds' in park ? park.conversationIds : [];
      const taskIds = 'taskIds' in park ? park.taskIds : [];
      const names = conversationIds.map((conversationId) => {
        const target = conversations.get(conversationId);
        return target ? (getConversationDisplayName(target) ?? target.workspaceName) : `Closed conversation ${shortConversationId(conversationId)}`;
      });
      subtitle = `Until archived: ${[...names, ...taskIds.map((taskId) => taskNames.get(taskId))].filter(Boolean).join(', ')}`;
    }
    const entry: Entry = {
      id,
      conversation,
      archived,
      agentChat: !!(conversation.durable || row?.durable) && !conversation.team,
      name: row?.followUp ?? teamName ?? row?.teamName ?? getConversationDisplayName(conversation) ?? (team ? 'Team' : workspace),
      subtitle: team || conversation.durable || row?.durable ? subtitle : `${subtitle} · ${getHarnessLabel(conversation)}`,
      row: archived ? undefined : row,
      archives: row && !pending.has(id) ? archiveChoices(row, conversation) : [],
    };
    groups[archived ? 'active' : park ? 'parked' : (row?.phase ?? (team ? 'active' : 'draft'))].push(entry);
    entries.set(id, entry);
  }
  for (const row of rows) {
    const conversation = conversations.get(row.conversationId);
    if (conversation) {
      add(conversation, row);
    }
  }
  for (const [id, conversation] of conversations) {
    if (!entries.has(id)) {
      add(conversation);
    }
  }
  return { entries, groups, highestAtTop: rotation.snapshot.queuePriorityPosition === 'top', current: entries.get(conversationRegistry.viewedConversationId ?? '') };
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
