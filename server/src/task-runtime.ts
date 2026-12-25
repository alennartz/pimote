import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory, FileEntry } from '@earendil-works/pi-coding-agent';
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema';
import type { Schema } from '@earendil-works/pi-schema';
import type { TaskResult, TaskWorkspace } from '../../shared/dist/index.js';
import type { GoalAssessment } from './rotation-facts.js';
import { checkedBranch } from './session-change-history/transcript.js';
import { piConversationMessages } from './conversation-history.js';
import { toolObject } from './tool-parameters.js';
import { errorToolResult, jsonToolResult } from './tool-result.js';

export const DEFAULT_DONE_CRITERIA = [
  'You’re done when all the work the user asked for is complete and you have no plausible follow-ups to offer, or when the user says you’re done.',
  'If there’s no clear goal and the user is chatting, exploring ideas, or asking questions, you’re not done.',
  'If you were done and the user asks for clarification, you’re still done after answering.',
].join(' ');

export function goalVersion(task?: TaskWorkspace) {
  return task?.goal ? (task.goalUpdatedAt ?? 0) : undefined;
}

export function taskGoalInstruction(goal?: string): string | undefined {
  if (!goal) {
    return undefined;
  }
  return [
    'This goal is context shared across sessions, not an assignment to finish it in this session. Follow the user’s request, even if it covers only part of the goal.',
    goal,
  ].join('\n\n');
}

function applyTaskGoal(sections: Record<string, string>, goal?: string): void {
  const instruction = taskGoalInstruction(goal);
  if (instruction) {
    sections['task-goal'] = instruction;
  } else {
    delete sections['task-goal'];
  }
}

export function createTaskGoalExtension(getGoal: () => string | undefined): ExtensionFactory {
  return (pi) => {
    pi.on('before_agent_start', (event) => {
      applyTaskGoal(event.systemPromptOptions.sections, getGoal());
    });
  };
}

export interface SessionDoneInput {
  taskGoalComplete?: boolean;
  landed?: Array<{ name: string; commit: string }>;
}

export function sessionDoneToolSchema(assessedGoalVersion: number | undefined): Schema<SessionDoneInput> {
  const landed = opt(
    arr(
      obj({
        name: str({ minLength: 1, maxLength: 255, description: 'Checkout basename, or the primary repository name for the root.' }),
        commit: str({ pattern: '^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$', description: 'Full commit ID on the target branch.' }),
      }),
      { maxItems: 128, description: 'Resulting commits for merged checkouts, especially squash merges.' },
    ),
  );
  if (assessedGoalVersion !== undefined) {
    return toolObject({
      taskGoalComplete: opt(bool({ description: 'True if the entire task goal has been achieved, false if work remains. Omit if unsure.' })),
      landed,
    });
  }
  return toolObject({ landed });
}

export function sessionDoneToolDefinition(assessedGoalVersion: number | undefined, extra?: { criteria?: string; taskGoal?: string }) {
  const baseDescription =
    assessedGoalVersion !== undefined
      ? 'Marks this session Done when the run settles. Your assessment of the shared task goal guides archive suggestions only; nothing is archived.'
      : 'Records a declaration for this root session only; Done takes effect when the run settles. Does not archive sessions or remove workspaces.';
  const contextParts = [
    baseDescription,
    extra?.criteria ? `Completion criteria: ${extra.criteria}` : undefined,
    extra?.taskGoal ? `Shared task goal: ${extra.taskGoal}` : undefined,
  ].filter(Boolean);
  return {
    name: 'pimote_session_done',
    label: 'Declare session complete',
    exposure: 'model-only' as const,
    executionMode: 'sequential' as const,
    promptSnippet: 'Declare the current assignment complete.',
    promptGuidelines: ['When the session completion criteria are met, you must call pimote_session_done before your final response.'],
    description: contextParts.join(' '),
    parameters: sessionDoneToolSchema(assessedGoalVersion),
  };
}

export interface ParsedSessionDone {
  landed: Record<string, string>;
  assessment?: GoalAssessment;
}

export function parseSessionDoneParams(
  params: { taskGoalComplete?: boolean; landed?: ReadonlyArray<{ name: string; commit: string }> },
  assessedGoalVersion: number | undefined,
): ParsedSessionDone {
  const landed = new Map<string, string>();
  for (const { name, commit } of params.landed ?? []) {
    if (!name.trim() || landed.has(name)) {
      throw new Error('Supply a unique checkout name for each landed commit.');
    }
    landed.set(name, commit.toLowerCase());
  }
  const assessment =
    assessedGoalVersion !== undefined && typeof params.taskGoalComplete === 'boolean' ? { taskGoalComplete: params.taskGoalComplete, assessedGoalVersion } : undefined;
  return { landed: Object.fromEntries(landed), assessment };
}

export function validateLandedCheckouts(task: TaskWorkspace | undefined, landed: Readonly<Record<string, string>>): void {
  if (!task) {
    return;
  }
  for (const name of Object.keys(landed)) {
    if (!task.checkouts.some((checkout) => checkout.name === name && checkout.mode === 'worktree')) {
      throw new Error(`Unknown worktree: ${name}`);
    }
  }
}

export function createSessionDoneExtension(
  root: SessionManager,
  declare: (landed: Readonly<Record<string, string>>, assessment?: GoalAssessment) => void,
  getTask: () => TaskWorkspace | undefined,
  criteria = DEFAULT_DONE_CRITERIA,
): ExtensionFactory {
  return (pi) => {
    const registered = { version: goalVersion(getTask()) };
    registerDone(registered.version);
    pi.on('before_agent_start', (event, ctx) => {
      if (ctx.sessionManager === root) {
        const task = getTask();
        const version = goalVersion(task);
        if (version !== registered.version) {
          registerDone(version);
          registered.version = version;
        }
        const { sections } = event.systemPromptOptions;
        applyTaskGoal(sections, task?.goal);
        sections['session-completion-criteria'] = criteria;
      }
    });

    function registerDone(assessedGoalVersion: number | undefined) {
      const def = sessionDoneToolDefinition(assessedGoalVersion);
      pi.registerTool({
        ...def,
        execute: async (_id, params: SessionDoneInput, signal, _onUpdate, ctx) => {
          signal?.throwIfAborted();
          if (ctx.sessionManager !== root) {
            return errorToolResult('Only the root agent can declare session completion.');
          }
          try {
            const { landed, assessment } = parseSessionDoneParams(params, assessedGoalVersion);
            declare(landed, assessment);
            return jsonToolResult({ declared: true });
          } catch (error) {
            return errorToolResult(error instanceof Error ? error.message : String(error));
          }
        },
      });
    }
  };
}

const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const MAX_SESSION_LINES = 100_000;
const MAX_TRANSCRIPT_TEXT_BYTES = 8 * 1024 * 1024;

async function transcriptEntries(path: string): Promise<Array<FileEntry>> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size) {
      throw new Error('Invalid session file');
    }
    if (info.size > MAX_SESSION_BYTES) {
      throw new Error('Session file is too large to read as a transcript');
    }
    const entries: Array<FileEntry> = [];
    const ids = new Set<string>();
    let lines = 0;
    for await (const line of file.readLines({ end: info.size - 1, autoClose: false })) {
      if (++lines > MAX_SESSION_LINES) {
        throw new Error('Session file is too large to read as a transcript');
      }
      if (!line.trim()) {
        continue;
      }
      // A skipped malformed line can silently select an abandoned leaf.
      const [entry] = parseSessionEntries(line);
      if (!entry?.type || !entry.id || typeof entry.id !== 'string' || ids.has(entry.id) || (entries.length && entry.type === 'session')) {
        throw new Error('Invalid session entry');
      }
      ids.add(entry.id);
      entries.push(entry);
    }
    return entries;
  } finally {
    await file.close();
  }
}

export async function readTaskTranscript(path: string, cwd: string, id: string): Promise<NonNullable<TaskResult['transcript']>> {
  const entries = await transcriptEntries(path);
  const header = entries[0];
  if (header?.type !== 'session' || header.id !== id || header.cwd !== cwd) {
    throw new Error('Session does not belong to this task');
  }
  const manager = SessionManager.inMemory(undefined, undefined, entries);
  const branch = checkedBranch(manager, manager.getLeafId());
  if (!branch) {
    throw new Error('Invalid session branch');
  }
  const messages = projectChatEntries(branch, branch).flatMap((entry) => (entry.type === 'message' ? [entry.message] : []));
  return taskTranscript(messages, (message) => ('content' in message ? contentText(message.content) : ''));
}

export function taskTranscript<T extends { role: string }>(messages: ReadonlyArray<T>, textOf: (message: T) => string): NonNullable<TaskResult['transcript']> {
  const transcript: NonNullable<TaskResult['transcript']> = [];
  let bytes = 0;
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') {
      continue;
    }
    const text = textOf(m);
    if (text) {
      bytes += Buffer.byteLength(text);
      if (bytes > MAX_TRANSCRIPT_TEXT_BYTES) {
        throw new Error('Conversation is too large for a transcript');
      }
      transcript.push({ role: m.role, text });
    }
    transcript.push(message);
  }
  return transcript;
}
