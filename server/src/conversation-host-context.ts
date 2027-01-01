import { dirname } from 'node:path';
import { getAgentDir, loadProjectContextFiles } from '@earendil-works/pi-coding-agent';
import type { TaskWorkspace } from '../../shared/dist/index.js';
import { browserCapability, browserEnv, browserNamespace, browserSessionName } from './browser/runtime.js';
import { AGENT_BROWSER_SECTION } from './browser/shell.js';
import { outputGuidance, pimoteDocsSection } from './pimote-docs/index.js';
import { DEFAULT_DONE_CRITERIA } from './config.js';
import { goalVersion, taskGoalInstruction } from './task-runtime.js';

export interface ExternalHostContextOptions {
  getTask?: (cwd: string) => TaskWorkspace | undefined;
  primaryFor?: (cwd: string) => string | undefined;
  doneEnabled?: () => boolean;
  doneCriteria?: () => string | undefined;
  checkBrowserCapability?: () => Promise<{ status: 'available' | 'missing' | 'incompatible' }>;
}

export interface ConversationHostContext {
  env?: Record<string, string>;
  instructions?: string;
  completion?: { criteria: string; taskGoal?: string; assessedGoalVersion?: number };
}

function formatSection(name: string, body: string): string {
  return `<${name}>\n${body}\n</${name}>`;
}

function inheritedTaskInstructions(primary: string): string | undefined {
  try {
    const files = loadProjectContextFiles({ cwd: dirname(primary), agentDir: getAgentDir() });
    if (!files.length) {
      return undefined;
    }
    return files.map(({ path, content }) => `## ${path}\n${content}`).join('\n\n');
  } catch {
    return undefined;
  }
}

export async function buildExternalHostContext(conversationId: string, cwd: string, options: ExternalHostContextOptions = {}): Promise<ConversationHostContext> {
  const sections: Array<string> = [formatSection('output', outputGuidance), formatSection('pimote-docs', pimoteDocsSection())];
  let env: Record<string, string> | undefined;

  const browserStatus = await (options.checkBrowserCapability ?? (() => browserCapability()))();
  if (browserStatus.status === 'available') {
    const raw = browserEnv(browserNamespace(conversationId), {});
    env = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value !== undefined) {
        env[key] = value;
      }
    }
    env.AGENT_BROWSER_SESSION = browserSessionName([]);
    sections.push(formatSection('agent-browser', AGENT_BROWSER_SECTION));
  }

  const task = options.getTask?.(cwd);
  const goal = taskGoalInstruction(task?.goal);
  if (goal) {
    sections.push(formatSection('task-goal', goal));
  }

  let completion: ConversationHostContext['completion'];
  if (options.doneEnabled?.()) {
    const criteria = options.doneCriteria?.()?.trim() || DEFAULT_DONE_CRITERIA;
    completion = { criteria, taskGoal: task?.goal, assessedGoalVersion: goalVersion(task) };
    sections.push(formatSection('conversation-completion-criteria', criteria));
  }

  const primary = options.primaryFor?.(cwd);
  if (primary) {
    const inherited = inheritedTaskInstructions(primary);
    if (inherited) {
      sections.push(formatSection('inherited-workspace-instructions', inherited));
    }
  }

  return {
    env,
    completion,
    instructions: sections.join('\n\n'),
  };
}
