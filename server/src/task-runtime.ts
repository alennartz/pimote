import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory, FileEntry } from '@earendil-works/pi-coding-agent';
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema';
import type { TaskResult, TaskWorkspace } from '../../shared/dist/index.js';
import type { GoalAssessment } from './rotation-facts.js';
import { checkedBranch } from './session-change-history/transcript.js';
import { piConversationMessages } from './conversation-history.js';
import { toolObject } from './tool-parameters.js';
import { errorToolResult, jsonToolResult } from './tool-result.js';

const DEFAULT_DONE_CRITERIA = [
  'You’re done when all the work the user asked for is complete and you have no plausible follow-ups to offer, or when the user says you’re done.',
  'If there’s no clear goal and the user is chatting, exploring ideas, or asking questions, you’re not done.',
  'If you were done and the user asks for clarification, you’re still done after answering.',
].join(' ');

function goalVersion(task?: TaskWorkspace) {
  return task?.goal ? (task.goalUpdatedAt ?? 0) : undefined;
}

function applyTaskGoal(sections: Record<string, string>, goal?: string): void {
  if (goal) {
    sections['task-goal'] = [
      'This goal is context shared across sessions, not an assignment to finish it in this session. Follow the user’s request, even if it covers only part of the goal.',
      goal,
    ].join('\n\n');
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
      pi.registerTool({
        name: 'pimote_session_done',
        label: 'Declare session complete',
        exposure: 'model-only',
        executionMode: 'sequential',
        promptSnippet: 'Declare the current assignment complete.',
        promptGuidelines: ['When the session completion criteria are met, you must call pimote_session_done before your final response.'],
        description:
          assessedGoalVersion !== undefined
            ? 'Marks this session Done when the run settles. Your assessment of the shared task goal guides archive suggestions only; nothing is archived.'
            : 'Records a declaration for this root session only; Done takes effect when the run settles. Does not archive sessions or remove workspaces.',
        parameters: toolObject({
          ...(assessedGoalVersion !== undefined && {
            taskGoalComplete: opt(bool({ description: 'True if the entire task goal has been achieved, false if work remains. Omit if unsure.' })),
          }),
          landed: opt(
            arr(
              obj({
                name: str({ minLength: 1, maxLength: 255, description: 'Checkout basename, or the primary repository name for the root.' }),
                commit: str({ pattern: '^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$', description: 'Full commit ID on the target branch.' }),
              }),
              { maxItems: 128, description: 'Resulting commits for merged checkouts, especially squash merges.' },
            ),
          ),
        }),
        execute: async (_id, params, signal, _onUpdate, ctx) => {
          signal?.throwIfAborted();
          if (ctx.sessionManager !== root) {
            return errorToolResult('Only the root agent can declare session completion.');
          }
          const landed = new Map<string, string>();
          for (const { name, commit } of params.landed ?? []) {
            if (!name.trim() || landed.has(name)) {
              return errorToolResult('Supply a unique checkout name for each landed commit.');
            }
            landed.set(name, commit.toLowerCase());
          }
          try {
            const assessment =
              assessedGoalVersion !== undefined && typeof params.taskGoalComplete === 'boolean' ? { taskGoalComplete: params.taskGoalComplete, assessedGoalVersion } : undefined;
            declare(Object.fromEntries(landed), assessment);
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
