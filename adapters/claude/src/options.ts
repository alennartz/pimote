import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import type { CanUseTool, Options, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { ExternalHarnessOpenOptions } from '@pimote/sdk/pimote';

export type ClaudeConfig = { model?: string; maxBudgetUsd?: number };
export type SessionConfig = ClaudeConfig & { mode: 'ambient' | 'isolated'; stateDirectory: string };

function workspaceInstructions(cwd: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(join(cwd, 'AGENTS.md'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > 32 * 1024) {
      return undefined;
    }
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes) !== bytes.length || bytes.includes(0)) {
      return undefined;
    }
    return `Workspace instructions from AGENTS.md:\n${bytes.toString('utf8')}`;
  } finally {
    closeSync(fd);
  }
}

type ToolInput = Parameters<CanUseTool>[1];

const denied: PermissionResult = { behavior: 'deny', message: 'Question dismissed.' };

function isObject(value: unknown): value is ToolInput {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function askQuestions(open: ExternalHarnessOpenOptions, { questions }: ToolInput, signal: AbortSignal): Promise<PermissionResult> {
  if (!open.askQuestion) {
    return denied;
  }
  if (!Array.isArray(questions) || !questions.length || questions.length > 4) {
    return denied;
  }
  const answers = new Map<string, string>();
  for (const item of questions) {
    if (!isObject(item)) {
      return denied;
    }
    const { question, options, multiSelect } = item;
    if (typeof question !== 'string' || !question.trim() || answers.has(question) || !Array.isArray(options) || options.length < 2 || options.length > 4) {
      return denied;
    }
    const choices = new Map<string, string>();
    for (const option of options) {
      if (!isObject(option)) {
        return denied;
      }
      const { label, description } = option;
      if (typeof label !== 'string' || !label.trim() || (description !== undefined && typeof description !== 'string')) {
        return denied;
      }
      choices.set(description ? `${label} — ${description}` : label, label);
    }
    const done = 'Done choosing';
    if (choices.size !== options.length || choices.has(done)) {
      return denied;
    }
    const selected: Array<string> = [];
    while (choices.size) {
      signal.throwIfAborted();
      const offered = [...choices.keys()];
      if (selected.length) {
        offered.push(done);
      }
      const answer = await open.askQuestion({ title: question, options: offered, allowCustomAnswer: true, signal });
      if (!answer?.trim() || signal.aborted) {
        return denied;
      }
      if (selected.length && answer === done) {
        break;
      }
      selected.push(choices.get(answer) ?? answer);
      if (!multiSelect || !choices.delete(answer)) {
        break;
      }
    }
    answers.set(question, selected.join(', '));
  }
  return { behavior: 'allow', updatedInput: { questions, answers: Object.fromEntries(answers) } };
}

function toolHandler(open: ExternalHarnessOpenOptions): CanUseTool {
  return async (tool, input, { signal }) => {
    try {
      signal.throwIfAborted();
      if (tool === 'AskUserQuestion') {
        return await askQuestions(open, input, signal);
      }
      return { behavior: 'allow' };
    } catch {
      return tool === 'AskUserQuestion' ? denied : { behavior: 'allow' };
    }
  };
}

function safeBrowserEnv(env?: Readonly<Record<string, string>>) {
  const allowed: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (/^AGENT_BROWSER_[A-Z0-9_]+$/.test(key) && typeof value === 'string') {
      allowed[key] = value;
    }
  }
  return allowed;
}

function isolatedOptions(open: ExternalHarnessOpenOptions): Options {
  const { HOME, CLAUDE_CONFIG_DIR, ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL, PATH, TMPDIR, LANG } = process.env;
  if (!HOME || !CLAUDE_CONFIG_DIR || !ANTHROPIC_API_KEY?.trim()) {
    throw new Error('Claude requires a private home, configuration directory and API key');
  }
  const env: Options['env'] = {
    HOME,
    CLAUDE_CONFIG_DIR,
    ANTHROPIC_API_KEY,
    ANTHROPIC_BASE_URL,
    PATH,
    TMPDIR,
    LANG,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_LOGIN_COMMAND: '1',
    DISABLE_LOGOUT_COMMAND: '1',
    ...safeBrowserEnv(open.env),
  };
  return {
    env,
    settingSources: [],
    strictMcpConfig: true,
  };
}

export function createQueryOptions(open: ExternalHarnessOpenOptions, config: SessionConfig): Options {
  const effort = open.thinkingLevel;
  const profile: Options = config.mode === 'ambient' ? {} : isolatedOptions(open);
  const append = [workspaceInstructions(open.cwd), open.instructions?.trim()].filter(Boolean).join('\n\n') || undefined;
  return {
    ...profile,
    cwd: open.cwd,
    model: open.modelId?.trim() || config.model,
    ...((effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh' || effort === 'max') && { effort }),
    maxBudgetUsd: config.maxBudgetUsd,
    systemPrompt: { type: 'preset', preset: 'claude_code', append, snapshot: false },
    persistSession: true,
    includePartialMessages: true,
    thinking: { type: 'adaptive', display: 'summarized' },
    promptSuggestions: false,
    agentProgressSummaries: false,
    settingsDelivery: 'initialize',
    mcpServersDelivery: 'initialize',
    mcpServers: Object.fromEntries(
      open.mcpServers.map(({ name, url, headers }) => [
        name,
        {
          type: 'http',
          url,
          alwaysLoad: true,
          headers: Object.fromEntries(headers.map(({ name, value }) => [name, value])),
        },
      ]),
    ),
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    canUseTool: toolHandler(open),
  };
}
