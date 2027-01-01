import { createHash } from 'node:crypto';
import { lstat, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { agentPolicyDefaults } from '../../../shared/dist/index.js';
import type { AgentSettingsModel, AgentSettingsSnapshot, AgentSettingsValues, SaveAgentSettings } from '../../../shared/dist/index.js';
import type { ConfigRuntime } from '../config-runtime.js';
import { readEditableFile, writeEditableFile } from '../file-edit.js';
import { chatReference, reference } from '../model-reference.js';
import { parseLocalAgentConfig, readAgentConfig, writeAgentConfig } from './config.js';
import type { AgentConfig } from './config.js';
import { trustDigest } from './extensions.js';
import { agentConversationId } from './id.js';
import { iconRevision } from '../icon.js';
import { checkMcp } from './mcp.js';

async function catalog(runtime: ModelRuntime, settings: AgentSettingsValues): Promise<Array<AgentSettingsModel>> {
  const available = await runtime.getAllAvailable(undefined, { signal: AbortSignal.timeout(5000) }).catch(() => runtime.getAvailableSnapshot());
  const choices = new Map<string, AgentSettingsModel>();
  const { model, memoryModel, dreamModel, decision } = { ...agentPolicyDefaults, ...settings };
  const classifier = reference(decision);
  // Keep pricing visible for saved selections even when credentials have expired.
  const selected = [model, memoryModel, dreamModel].map((id) => {
    if (id === 'memoryModel') {
      return undefined;
    }
    const ref = chatReference(runtime, id);
    return runtime.getModel(ref.provider, ref.modelId);
  });
  for (const entry of [...available, ...selected, runtime.getModelOfType('classifier', classifier.provider, classifier.modelId)]) {
    if (!entry || entry.type === 'image') {
      continue;
    }
    const { id, name, provider, contextWindow, cost } = entry;
    const kind = entry.type ?? 'chat';
    const thinkingLevels = entry.type === 'classifier' ? [] : getSupportedThinkingLevels(entry);
    choices.set(`${kind}:${provider}/${id}`, { provider, id, name, kind, thinkingLevels, contextWindow, cost });
  }
  return [...choices.values()];
}

function editable({ embedding: _, trustedExtras: __, ...settings }: AgentConfig): AgentSettingsValues {
  return settings;
}

interface DraftOptions {
  includePortrait?: boolean;
  signal?: AbortSignal;
}

export class AgentSettingsConflictError extends Error {
  constructor() {
    super('Agent settings have changed. Read the latest settings and review your changes.');
  }
}

async function readScope(global: AgentConfig, folder: string | undefined, options: DraftOptions) {
  let soul: string | undefined;
  let settings: AgentSettingsValues;
  let iconSvg: string | undefined;
  if (folder) {
    const path = join(folder, 'SOUL.md');
    if (!(await lstat(path)).isFile()) {
      throw new Error('Expected a regular SOUL.md file.');
    }
    soul = (await readEditableFile(path)).content;
    ({ iconSvg, ...settings } = await readAgentConfig(folder));
  } else {
    settings = editable(global);
  }
  const digest = folder && trustDigest(settings);
  const requiresApproval = !!digest && global.trustedExtras?.[folder] !== digest;
  // The profile editor saves portraits separately from its settings draft.
  const portraitRevision = options.includePortrait && iconSvg !== undefined ? iconRevision(iconSvg) : undefined;
  const revision = createHash('sha256')
    .update(JSON.stringify([folder, settings, soul, requiresApproval, portraitRevision]))
    .digest('hex');
  return { settings, soul, revision, requiresApproval, iconSvg, portraitRevision };
}

function validateEdit(input: SaveAgentSettings, global: AgentConfig) {
  const settings = parseLocalAgentConfig(input.settings);
  if (settings.iconSvg !== undefined) {
    throw new Error('Change the icon from the Agent profile.');
  }
  if (input.agentId === undefined) {
    if (settings.name !== undefined || settings.description !== undefined || settings.workspaces !== undefined || input.soul !== undefined || input.approveExtras) {
      throw new Error('Agent profiles can only be edited on individual Agents.');
    }
    for (const path of [...(settings.skills ?? []), ...(settings.extensions ?? [])]) {
      if (!isAbsolute(path) && !path.startsWith('~/')) {
        throw new Error('Shared skill and extension paths must be absolute or start with ~/.');
      }
    }
  }
  for (const [name, server] of Object.entries(settings.mcpServers ?? {})) {
    if (input.agentId && Object.hasOwn(global.mcpServers ?? {}, name)) {
      throw new Error(`Duplicate MCP server: ${name}`);
    }
    checkMcp(name, server);
  }
  return settings;
}

async function save(runtime: ConfigRuntime, input: SaveAgentSettings, folder: string | undefined, options: DraftOptions) {
  await runtime.updateAgents(async (global, write) => {
    const previous = await readScope(global, folder, options);
    options.signal?.throwIfAborted();
    if (previous.revision !== input.revision) {
      throw new AgentSettingsConflictError();
    }
    const settings = validateEdit(input, global);
    if (!folder) {
      return write({ ...settings, embedding: global.embedding, trustedExtras: global.trustedExtras });
    }
    const digest = trustDigest(settings);
    const extrasChanged = trustDigest(previous.settings) !== digest;
    if (extrasChanged && digest && input.approveExtras !== true) {
      throw new Error('Review the Agent’s skills, extensions and MCP servers before saving.');
    }
    // Commit trust last. If a later file fails, restore only files that still contain our own edit.
    const soulPath = join(folder, 'SOUL.md');
    const settingsPath = join(folder, '.pimote', 'agent.json');
    const rollback = new AsyncDisposableStack();
    try {
      if (input.soul !== undefined && input.soul !== previous.soul) {
        if (typeof input.soul !== 'string') {
          throw new Error('Invalid SOUL.md content.');
        }
        await writeEditableFile(soulPath, input.soul);
        rollback.defer(async () => {
          if ((await readEditableFile(soulPath)).content === input.soul && previous.soul !== undefined) {
            await writeEditableFile(soulPath, previous.soul);
          }
        });
      }
      if (JSON.stringify(previous.settings) !== JSON.stringify(settings)) {
        const original = await readEditableFile(settingsPath);
        const config = { ...settings, iconSvg: previous.iconSvg };
        await writeAgentConfig(folder, config);
        rollback.defer(async () => {
          if (JSON.stringify(await readAgentConfig(folder)) === JSON.stringify(config)) {
            if (original.exists) {
              await writeEditableFile(settingsPath, original.content);
            } else {
              await rm(settingsPath, { force: true });
            }
          }
        });
      }
      if (extrasChanged || input.approveExtras === true) {
        const trustedExtras = { ...global.trustedExtras };
        if (digest) {
          trustedExtras[folder] = digest;
        } else {
          delete trustedExtras[folder];
        }
        await write({ ...global, trustedExtras });
      }
    } catch (error) {
      await rollback.disposeAsync();
      throw error;
    }
  });
}

type SettingsCommand = { type: 'get_agent_settings'; agentId?: string } | ({ type: 'save_agent_settings' } & SaveAgentSettings);

export async function agentSettingsDraft(runtime: ConfigRuntime, command: SettingsCommand, path?: string, options: DraftOptions = {}) {
  const { agentId } = command;
  const folder = path && (await realpath(path));
  if (agentId !== undefined && (!folder || agentConversationId(folder) !== agentId)) {
    throw new Error('Agent not found.');
  }
  if (command.type === 'save_agent_settings') {
    await save(runtime, command, folder, options);
  }
  const config = runtime.snapshot();
  const global = config.agents ?? {};
  const defaults = editable(global);
  const { iconSvg: _, ...scope } = await readScope(global, folder, options);
  return {
    ...scope,
    agentId,
    manager: folder === config.managerRoot,
    defaults,
    embedding: global.embedding && { model: global.embedding.model, dimensions: global.embedding.dimensions },
    braveAvailable: !!process.env.BRAVE_API_KEY?.trim(),
  };
}

export async function agentSettings(runtime: ConfigRuntime, models: ModelRuntime, command: SettingsCommand, path?: string): Promise<AgentSettingsSnapshot> {
  const { portraitRevision: _, ...draft } = await agentSettingsDraft(runtime, command, path);
  return { ...draft, models: await catalog(models, { ...draft.defaults, ...draft.settings }) };
}
