import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CanUseTool, Options, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { ExternalHarnessOpenOptions, ExternalPermissionRequest } from '@pimote/sdk/pimote';

export type ClaudeConfig = { model?: string; maxBudgetUsd?: number; allowBash?: boolean };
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

const denied: PermissionResult = { behavior: 'deny', message: 'Permission not granted.' };
const autoAllowedPimoteTools = new Set(['mcp__pimote__pimote_docs', 'mcp__pimote__pimote_session_done']);
const actions = new Map([
  ['mcp__pimote__pimote_send_message', ['sessionId', 'message']],
  ['mcp__pimote__pimote_ask_manager', ['message']],
  ['mcp__pimote__pimote_send_file', ['path']],
  ['mcp__pimote__pimote_cancel_file_send', ['id']],
  ['mcp__pimote__pimote_static_host', ['slug', 'folder']],
  ['mcp__pimote__pimote_static_host_remove', ['slug']],
  ['mcp__pimote__pimote_app_register', ['slug', 'target', 'overwrite']],
  ['mcp__pimote__pimote_app_list', []],
  ['mcp__pimote__pimote_app_remove', ['slug']],
]);

function workspacePath(cwd: string, value: unknown): string | undefined {
  if (typeof value !== 'string' || value.startsWith('~') || value.split(sep).includes('..') || /[\p{Cc}\p{Cf}]/u.test(value)) {
    return;
  }
  const path = relative(cwd, resolve(cwd, value));
  if (!path || isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) {
    return;
  }
  return path;
}

// MCP delivery runs in Pimote, outside Claude's file-tool permission boundary.
function deliverable(cwd: string, tool: string, input: ToolInput): boolean {
  const report = tool === 'mcp__pimote__pimote_static_host';
  if (!report && tool !== 'mcp__pimote__pimote_send_file') {
    return true;
  }
  const path = workspacePath(cwd, report ? input.folder : input.path);
  if (!path) {
    return false;
  }
  const file = report ? join(cwd, path, 'index.html') : join(cwd, path);
  if (realpathSync(file) !== file) {
    return false;
  }
  const stat = statSync(file);
  return stat.isFile() && stat.nlink === 1;
}

function permissionRequest(cwd: string, tool: string, input: ToolInput, ambient: boolean): ExternalPermissionRequest | undefined {
  if (tool === 'Bash') {
    const command = input.command;
    if (typeof command !== 'string' || !command.trim() || command.length > 2048 || /[\p{Cc}\p{Cf}]/u.test(command.replaceAll('\n', ''))) {
      return;
    }
    if (input.run_in_background || input.dangerouslyDisableSandbox || input.allowed_domains) {
      return;
    }
    return { title: 'Claude: Run Bash command on this host', details: command };
  }
  if (tool === 'Edit' || tool === 'Write') {
    const path = workspacePath(cwd, input.file_path);
    if (!path) {
      return;
    }
    const change = tool === 'Write' ? input.content : input.new_string;
    if (typeof change !== 'string') {
      return;
    }
    const action = tool === 'Write' ? 'Write entire file' : input.replace_all ? 'Replace all matches' : 'Replace one match';
    return { title: `Claude: ${action}`, details: `${path}\n${Buffer.byteLength(change)} bytes of new content` };
  }
  const fields = actions.get(tool);
  if (!fields) {
    if (tool.startsWith('mcp__pimote__') && /^mcp__pimote__pimote_[a-z0-9_]{1,64}$/.test(tool)) {
      return { title: `Claude: ${tool.slice('mcp__pimote__'.length)}`, details: JSON.stringify(input, null, 2) };
    }
    if (!ambient || tool.startsWith('mcp__pimote__') || !/^[\w.:-]{1,200}$/.test(tool)) {
      return;
    }
    return { title: `Claude: ${tool}`, details: JSON.stringify(input, null, 2) };
  }
  const details: Array<string> = [];
  for (const field of fields) {
    const value = input[field];
    if (field === 'overwrite' && value === undefined) {
      continue;
    }
    if (field === 'overwrite' ? typeof value !== 'boolean' : typeof value !== 'string' || !value) {
      return;
    }
    if (field === 'target' && new URL(String(value)).origin !== String(value).replace(/\/$/, '')) {
      return;
    }
    if (field === 'message' && typeof value === 'string') {
      details.push(`message: ${JSON.stringify(value)}`);
      continue;
    }
    if (typeof value === 'string' && /[\p{Cc}\p{Cf}]/u.test(value)) {
      return;
    }
    details.push(`${field}: ${value}`);
  }
  return { title: `Claude: ${tool.slice('mcp__pimote__'.length)}`, details: details.join('\n') };
}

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

function permissionHandler(open: ExternalHarnessOpenOptions, ambient: boolean, allowBash: boolean): CanUseTool {
  const secrets = [process.env.ANTHROPIC_API_KEY, ...open.mcpServers.flatMap((server) => server.headers.map(({ value }) => value.replace(/^Bearer\s+/i, '')))];
  const sensitive = (text: string) =>
    /authorization["']?\s*:|\bbearer\s+|\bsk-ant-|:\/\/[^/\s]+@|(?:token|password|api[_-]?key|secret)["']?\s*[:=]|\p{Cf}/iu.test(text) ||
    secrets.some((secret) => secret && text.includes(secret));
  return async (tool, input, { signal, mcpServer, matchedAskRule }) => {
    try {
      signal.throwIfAborted();
      if (tool === 'Bash' && !allowBash) {
        return denied;
      }
      if (tool === 'AskUserQuestion') {
        if (sensitive(JSON.stringify(input))) {
          return denied;
        }
        return await askQuestions(open, input, signal);
      }
      if (tool.startsWith('mcp__pimote__') || mcpServer?.name === 'pimote') {
        if (mcpServer?.source !== 'dynamic' || mcpServer.name !== 'pimote' || !open.mcpServers.some(({ name }) => name === mcpServer.name)) {
          return denied;
        }
        if (autoAllowedPimoteTools.has(tool) && !matchedAskRule) {
          return { behavior: 'allow' };
        }
      }
      const request = permissionRequest(open.cwd, tool, input, ambient);
      if (!request || (request.details && (request.details.length > 4096 || sensitive(request.details))) || !deliverable(open.cwd, tool, input)) {
        return denied;
      }
      const approved = await open.requestPermission({ ...request, signal });
      return approved === true && !signal.aborted && deliverable(open.cwd, tool, input) ? { behavior: 'allow' } : denied;
    } catch {
      return denied;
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

function isolatedOptions(open: ExternalHarnessOpenOptions, allowBash: boolean): Options {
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
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_DISABLE_CRON: '1',
    CLAUDE_CODE_DISABLE_PROACTIVITY: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_LOGIN_COMMAND: '1',
    DISABLE_LOGOUT_COMMAND: '1',
  };
  if (allowBash) {
    Object.assign(env, safeBrowserEnv(open.env));
  }
  return {
    env,
    settingSources: [],
    skills: [],
    sandbox: allowBash
      ? {
          enabled: true,
          failIfUnavailable: true,
          autoAllowBashIfSandboxed: false,
          allowUnsandboxedCommands: false,
          credentials: { envVars: [{ name: 'ANTHROPIC_API_KEY', mode: 'deny' }] },
        }
      : undefined,
    settings: {
      disableAllHooks: true,
      disableBundledSkills: true,
      disableAgentView: true,
      disableRemoteControl: true,
      disableWorkflows: true,
      enableArtifact: false,
      autoMemoryEnabled: false,
      autoDreamEnabled: false,
      promptSuggestionEnabled: false,
      permissions: {
        disableBypassPermissionsMode: 'disable',
        disableAutoMode: 'disable',
        blockReadsOutsideWorkingDirectories: true,
        blockWritesOutsideWorkingDirectories: true,
        workingDirectoriesAsGiven: [open.cwd],
        ask: ['Edit', 'Write', ...(allowBash ? ['Bash'] : []), ...actions.keys()],
      },
    },
    strictMcpConfig: true,
    tools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', ...(open.askQuestion ? ['AskUserQuestion'] : []), ...(allowBash ? ['Bash'] : [])],
    disallowedTools: ['PowerShell', 'Agent', 'Skill', 'Workflow', ...(allowBash ? [] : ['Bash'])],
  };
}

export function createQueryOptions(open: ExternalHarnessOpenOptions, config: SessionConfig): Options {
  const ambient = config.mode === 'ambient';
  const allowBash = config.allowBash ?? ambient;
  // In ambient mode let the bundled CLI discover settings, plugins, skills and
  // MCP servers through its normal loaders. Only Pimote grants need extra rules.
  const profile: Options = ambient
    ? {
        settings: { permissions: { ask: [...actions.keys()] } },
        disallowedTools: allowBash ? undefined : ['Bash'],
      }
    : isolatedOptions(open, allowBash);
  const append = [workspaceInstructions(open.cwd), open.instructions?.trim()].filter(Boolean).join('\n\n') || undefined;
  return {
    ...profile,
    cwd: open.cwd,
    model: config.model,
    maxBudgetUsd: config.maxBudgetUsd,
    systemPrompt: { type: 'preset', preset: 'claude_code', append, snapshot: false },
    persistSession: true,
    includePartialMessages: true,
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
    permissionMode: 'default',
    allowDangerouslySkipPermissions: false,
    canUseTool: permissionHandler(open, ambient, allowBash),
  };
}
