import { isDeepStrictEqual } from 'node:util';
import type { EffortLevel, ModelInfo, Query, SDKControlInitializeResponse, SDKMessage, SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import type { ExternalHarnessOpenOptions, ExternalHarnessSession, ExternalModelSelection, ExternalPromptCommand } from '@pimote/sdk/pimote';
import type { SessionConfig } from './options.js';

export interface ClaudeSettings extends Readonly<Pick<ExternalHarnessSession, 'models' | 'thinking' | 'promptCommands'>> {
  receive(message: SDKMessage): void;
  refresh(): Promise<void>;
}

// SDK 0.3.353 implements getSettings but omits it from Query. Only applied values
// reflect model support and policy caps; the flag settings themselves may not.
type SettingsQuery = Query & {
  getSettings?(): Promise<{ applied?: { model?: string; effort?: EffortLevel | null } }>;
};

interface SettingsState {
  model?: ModelInfo;
  thinking?: ExternalModelSelection;
  context?: { used: number; size: number };
  commands: Array<SlashCommand>;
  terminal: Array<string>;
  promptCommands: Array<ExternalPromptCommand>;
}

async function readApplied(query: SettingsQuery) {
  if (typeof query.getSettings !== 'function' || typeof query.applyFlagSettings !== 'function') {
    return undefined;
  }
  try {
    return (await query.getSettings()).applied;
  } catch {
    return undefined;
  }
}

function resolveModel(models: Array<ModelInfo>, reported: string | undefined, preferred?: string) {
  if (!reported) {
    return undefined;
  }
  const exact = models.find(({ value }) => value === reported);
  if (exact) {
    return exact;
  }
  // Default and a named alias can resolve to the same wire model.
  const matches = models.filter(({ resolvedModel }) => resolvedModel === reported);
  return matches.find(({ value }) => value === preferred) ?? matches.find(({ value }) => value !== 'default') ?? matches[0];
}

function effortSelection(model: ModelInfo | undefined, effort?: string | null): ExternalModelSelection | undefined {
  if (!model?.supportsEffort || !model.supportedEffortLevels?.length) {
    return undefined;
  }
  const available = model.supportedEffortLevels.map((id) => ({ id, name: id }));
  const current = available.find(({ id }) => id === effort);
  return current ? { current, available } : undefined;
}

export function changesConversation(command: string): boolean {
  return /^(clear|reset|new|resume|fork|branch|rewind|continue)$/i.test(command);
}

const unsupportedBuiltins = new Set([
  'add-dir',
  'agents',
  'bug',
  'chrome',
  'color',
  'compact',
  'config',
  'copy',
  'desktop',
  'diff',
  'doctor',
  'effort',
  'exit',
  'export',
  'extra-usage',
  'feedback',
  'goal',
  'help',
  'hooks',
  'ide',
  'install-github-app',
  'keybindings',
  'login',
  'logout',
  'loop',
  'mcp',
  'memory',
  'mobile',
  'model',
  'output-style',
  'permissions',
  'plugin',
  'plugins',
  'privacy-settings',
  'quit',
  'rate-limit-options',
  'remote-control',
  'rename',
  'sandbox',
  'schedule',
  'settings',
  'stats',
  'statusline',
  'tag',
  'tasks',
  'terminal-setup',
  'theme',
  'upgrade',
  'vim',
  'voice',
]);

function promptCommands(commands: Array<SlashCommand>, terminal: Array<string>, mode: SessionConfig['mode'], advertised?: Array<string>): Array<ExternalPromptCommand> {
  return commands.flatMap(({ name, description, argumentHint, builtin }) => {
    const validName = /^[\p{L}\p{N}\p{M}_.:-]+$/u.test(name) && !changesConversation(name);
    const supported = builtin ? validName && !unsupportedBuiltins.has(name.toLowerCase()) : mode === 'ambient' && validName;
    if (!supported || terminal.includes(name) || (advertised && !advertised.includes(name))) {
      return [];
    }
    return [argumentHint ? { name, description, argumentHint } : { name, description }];
  });
}

export async function createSettings(
  query: Query,
  init: SDKControlInitializeResponse,
  emit: ExternalHarnessOpenOptions['emit'],
  mode: SessionConfig['mode'],
): Promise<ClaudeSettings> {
  const available = init.models.map(({ value, displayName, supportsEffort, supportedEffortLevels }) => ({
    id: value,
    name: displayName,
    ...((supportsEffort === false || supportedEffortLevels) && { availableThinkingLevels: supportsEffort === false ? [] : supportedEffortLevels }),
  }));
  const state: SettingsState = { commands: init.commands, terminal: [], promptCommands: promptCommands(init.commands, [], mode) };

  function updateSelection(model: ModelInfo | undefined, thinking: ExternalModelSelection | undefined, notify: boolean) {
    const changed = state.model !== model || state.thinking?.current.id !== thinking?.current.id;
    state.model = model;
    state.thinking = thinking;
    if (changed && notify) {
      emit({ type: 'settings_changed' });
    }
  }

  async function readSettings(reason: 'open' | 'refresh' | 'select', preferred = state.model?.value) {
    const [summary, applied] = await Promise.all([query.getContextUsage({ detail: 'summary' }).catch(() => undefined), readApplied(query)]);
    const reported = summary?.model ?? applied?.model;
    if (reported || reason !== 'refresh') {
      const model = resolveModel(init.models, reported, preferred);
      const confirmed = resolveModel(init.models, applied?.model, preferred);
      updateSelection(model, model === confirmed ? effortSelection(model, applied?.effort) : undefined, reason === 'refresh');
    }
    if (!summary || reason === 'open') {
      return;
    }
    const { totalTokens: used, rawMaxTokens: size = summary.maxTokens } = summary;
    if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(size) || size <= 0) {
      return;
    }
    if (state.context?.used === used && state.context.size === size) {
      return;
    }
    state.context = { used, size };
    emit({ type: 'context_usage', used, size });
  }

  const models = {
    snapshot() {
      const current = available.find(({ id }) => id === state.model?.value);
      return current ? { current, available } : undefined;
    },
    async select(id: string) {
      if (!state.model || !available.some((choice) => choice.id === id)) {
        throw new Error('Claude does not offer that model.');
      }
      try {
        await query.setModel(id);
      } catch {
        throw new Error('Claude could not change models.');
      }
      await readSettings('select', id);
      if (state.model?.value !== id) {
        throw new Error('Claude did not confirm that model.');
      }
    },
  };
  const thinking = {
    snapshot: () => state.thinking,
    async select(id: string) {
      const effortLevel = state.model?.supportedEffortLevels?.find((level) => level === id);
      if (!state.thinking || !effortLevel) {
        throw new Error('Claude does not offer that effort level.');
      }
      try {
        await query.applyFlagSettings({ effortLevel });
      } catch {
        throw new Error('Claude could not change effort.');
      }
      await readSettings('select');
      if (state.thinking?.current.id !== id) {
        throw new Error('Claude did not confirm that effort level.');
      }
    },
  };

  await readSettings('open');
  return {
    get models() {
      return state.model ? models : undefined;
    },
    get thinking() {
      return state.thinking ? thinking : undefined;
    },
    get promptCommands() {
      return state.promptCommands;
    },
    receive(message) {
      if (message.type !== 'system' || (message.subtype !== 'init' && message.subtype !== 'commands_changed')) {
        return;
      }
      if (message.subtype === 'init') {
        const model = resolveModel(init.models, message.model, state.model?.value);
        const thinking = model === state.model ? state.thinking : undefined;
        updateSelection(model, thinking && message.effort !== undefined ? effortSelection(model, message.effort) : thinking, true);
        state.terminal = message.terminal_slash_commands ?? [];
      } else {
        state.commands = message.commands;
      }
      const commands = promptCommands(state.commands, state.terminal, mode, message.subtype === 'init' ? message.slash_commands : undefined);
      if (!isDeepStrictEqual(commands, state.promptCommands)) {
        state.promptCommands = commands;
        emit({ type: 'commands_changed' });
      }
    },
    refresh: () => readSettings('refresh'),
  };
}
