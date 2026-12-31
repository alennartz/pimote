import type { ExtensionFactory, SessionManager } from '@earendil-works/pi-coding-agent';
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema';
import type { Static } from '@earendil-works/pi-schema';
import type { TaskWorkspace } from '../../shared/dist/index.js';
import type { GoalAssessment } from './rotation-facts.js';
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
    'This goal is context shared across Conversations, not an assignment to finish it in this Conversation. Follow the user’s request, even if it covers only part of the goal.',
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

export type ConversationDoneInput = Static<ReturnType<typeof conversationDoneToolSchema>>;

export function conversationDoneToolSchema(assessedGoalVersion: number | undefined) {
  const landed = opt(
    arr(
      obj({
        name: str({ minLength: 1, maxLength: 255, description: 'Checkout basename, or the primary repository name for the root.' }),
        commit: str({ pattern: '^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$', description: 'Full commit ID on the target branch.' }),
      }),
      { maxItems: 128, description: 'Resulting commits for merged checkouts, especially squash merges.' },
    ),
  );
  return toolObject({
    ...(assessedGoalVersion !== undefined && {
      taskGoalComplete: opt(bool({ description: 'True if the entire task goal has been achieved, false if work remains. Omit if unsure.' })),
    }),
    landed,
  });
}

export function conversationDoneToolDefinition(assessedGoalVersion: number | undefined, extra?: { criteria?: string; taskGoal?: string }) {
  const baseDescription =
    assessedGoalVersion !== undefined
      ? 'Marks this Conversation Done when the run settles. Your assessment of the shared task goal guides archive suggestions only; nothing is archived.'
      : 'Records a declaration for this root Conversation only; Done takes effect when the run settles. Does not archive Conversations or remove workspaces.';
  const contextParts = [
    baseDescription,
    extra?.criteria ? `Completion criteria: ${extra.criteria}` : undefined,
    extra?.taskGoal ? `Shared task goal: ${extra.taskGoal}` : undefined,
  ].filter(Boolean);
  return {
    name: 'pimote_conversation_done',
    label: 'Declare Conversation complete',
    exposure: 'model-only' as const,
    executionMode: 'sequential' as const,
    promptSnippet: 'Declare the current assignment complete.',
    promptGuidelines: ['When the Conversation completion criteria are met, you must call pimote_conversation_done before your final response.'],
    description: contextParts.join(' '),
    parameters: conversationDoneToolSchema(assessedGoalVersion),
  };
}

export interface ParsedConversationDone {
  landed: Record<string, string>;
  assessment?: GoalAssessment;
}

export function parseConversationDoneParams(params: ConversationDoneInput, assessedGoalVersion: number | undefined): ParsedConversationDone {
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

export function createConversationDoneExtension(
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
        sections['conversation-completion-criteria'] = criteria;
      }
    });

    function registerDone(assessedGoalVersion: number | undefined) {
      const def = conversationDoneToolDefinition(assessedGoalVersion);
      pi.registerTool({
        ...def,
        execute: async (_id, params, signal, _onUpdate, ctx) => {
          signal?.throwIfAborted();
          if (ctx.sessionManager !== root) {
            return errorToolResult('Only the root agent can declare conversation completion.');
          }
          try {
            const { landed, assessment } = parseConversationDoneParams(params, assessedGoalVersion);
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

export { readTaskTranscript, taskTranscript } from './conversation-history.js';
