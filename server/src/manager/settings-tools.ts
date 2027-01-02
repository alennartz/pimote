import { basename } from 'node:path';
import { arr, bool, compile, int, num, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import type { Static } from '@earendil-works/pi-schema';
import { agentPolicyDefaults, MAX_AGENT_ICON_BYTES } from '../../../shared/dist/index.js';
import type { AgentSettingsValues, PimoteJsonObject } from '../../../shared/dist/index.js';
import { parseLocalAgentConfig, workspacePatterns } from '../agents/config.js';
import { isAgentConversationId } from '../agents/id.js';
import { AgentSettingsConflictError, agentSettingsDraft } from '../agents/settings.js';
import { raceSignal } from '../concurrency.js';
import type { ConfigRuntime } from '../config-runtime.js';
import { toolObject } from '../tool-parameters.js';
import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { ToolRegistry } from './registry.js';
import { spillRows } from './spill.js';

export interface SettingsPort {
  runtime: ConfigRuntime;
  resolveAgentFolder(agentId: string): Promise<string | undefined>;
  saveAgentIcon(agentId: string, svg: string | null): Promise<void>;
  changed(folder: string): void;
}

const agentId = str({ minLength: 1, description: 'Local Agent ID or “defaults” for settings shared by all Agents.' });
const positive = int({ minimum: 1 });
const nonnegative = int({ minimum: 0 });
const model = str({ pattern: String.raw`^[^/\s]+/\S+$`, description: 'Chat model as provider/model[:effort].' });
const fields = {
  name: opt(str({ pattern: String.raw`\S`, description: 'Display name for an individual Agent other than Manager.' })),
  description: opt(str({ description: 'Agent directory description.' })),
  workspaces: opt(arr(str({ minLength: 1, maxLength: 4096 }), { description: 'Workspace affinity path patterns for this Agent.' })),
  model: opt(model),
  memoryModel: opt(model),
  dreamModel: opt(str({ pattern: String.raw`^(memoryModel|[^/\s]+/\S+)$`, description: 'Dream model as provider/model[:effort] or memoryModel to follow ingestion.' })),
  decision: opt(str({ pattern: String.raw`^[^/\s]+/\S+$`, description: 'Classifier as provider/model.' })),
  subagents: opt(obj({ enabled: opt(bool()), maxDepth: opt(positive), maxConcurrent: opt(positive) })),
  context: opt(obj({ limit: opt(union([oneOf(['firstTier']), positive])), strict: opt(bool()), verbatimExchanges: opt(positive), compactedExchanges: opt(nonnegative) })),
  memory: opt(obj({ enabled: opt(bool()), idleFlushMs: opt(nonnegative), dreamEnabled: opt(bool()), dreamIdleMinutes: opt(num({ minimum: 0 })) })),
  recall: opt(obj({ timeoutMs: opt(int({ minimum: 1, maximum: 2_147_483_647 })), maxDepth: opt(nonnegative), maxHints: opt(union([oneOf(['auto']), positive])) })),
  web: opt(oneOf(['off', 'fetch', 'search'])),
  skills: opt(arr(str({ pattern: String.raw`\S` }), { description: 'Additional skill paths; shared paths must start with / or ~/.' })),
  extensions: opt(arr(str({ pattern: String.raw`\S` }), { description: 'Extension paths; shared paths must start with / or ~/.' })),
};
const groups = ['context', 'memory', 'recall', 'subagents'] as const;
const profiles = ['name', 'description', 'workspaces'];
const extras = ['skills', 'extensions', 'mcpServers'];
const resetFields = [
  ...Object.entries(agentPolicyDefaults).flatMap(([key, value]) => (typeof value === 'object' ? Object.keys(value).map((leaf) => `${key}.${leaf}`) : [key])),
  ...profiles,
  ...extras,
  'portrait',
];
const updateParameters = toolObject({
  agentId,
  revision: str({ minLength: 1, description: 'Revision of the reviewed settings for this same target.' }),
  set: opt(
    obj(
      {
        ...fields,
        mcpServersJson: opt(
          str({ minLength: 1, description: 'JSON object of named MCP server replacements; null removes one server, and ${VARIABLE} references keep secrets out of chat.' }),
        ),
      },
      { description: 'Sparse changes; nested settings merge by field, arrays replace the list at this scope.' },
    ),
  ),
  reset: opt(arr(oneOf(resetFields), { description: 'Explicit overrides to remove, e.g. memory.enabled; mcpServers clears all servers in this scope.' })),
  instructions: opt(str({ description: 'Entire replacement SOUL.md for this Agent, including any Markdown.' })),
  portraitSvg: opt(str({ minLength: 1, maxLength: MAX_AGENT_ICON_BYTES, description: 'Self-contained SVG portrait up to 64 KiB, without scripts or external resources.' })),
  approveExtras: opt(bool({ description: 'True only with explicit user approval of all resulting skills, extensions and MCP servers at this scope; default false.' })),
});
const validUpdate = compile(updateParameters);
type Update = Static<typeof updateParameters>;
type Draft = Awaited<ReturnType<typeof agentSettingsDraft>>;
const visible = obj({ ...fields, mcpServers: opt(arr(str())) });
const outputSchema = obj({
  agentId: str(),
  revision: str(),
  manager: bool(),
  requiresApproval: bool(),
  overrides: visible,
  effective: visible,
  instructions: opt(str()),
  portraitRevision: opt(str()),
});

class SettingsError extends Error {}

function view(draft: Draft, folder?: string) {
  const { mcpServers, ...overrides } = draft.settings;
  const { mcpServers: inheritedServers, ...defaults } = folder ? draft.defaults : {};
  const effective = { ...agentPolicyDefaults, ...defaults, ...overrides };
  return {
    agentId: draft.agentId ?? 'defaults',
    revision: draft.revision,
    manager: draft.manager,
    requiresApproval: draft.requiresApproval,
    instructions: draft.soul,
    portraitRevision: draft.portraitRevision,
    overrides: { ...overrides, mcpServers: mcpServers && Object.keys(mcpServers) },
    effective: {
      ...effective,
      name: draft.manager ? 'Manager' : overrides.name?.trim() || (folder && basename(folder)),
      workspaces: folder ? (overrides.workspaces ?? []) : undefined,
      dreamModel: effective.dreamModel === 'memoryModel' ? effective.memoryModel : effective.dreamModel,
      context: { ...agentPolicyDefaults.context, ...defaults.context, ...overrides.context },
      memory: { ...agentPolicyDefaults.memory, ...defaults.memory, ...overrides.memory },
      recall: { ...agentPolicyDefaults.recall, ...defaults.recall, ...overrides.recall },
      subagents: { ...agentPolicyDefaults.subagents, ...defaults.subagents, ...overrides.subagents },
      skills: [...(defaults.skills ?? []), ...(overrides.skills ?? [])],
      extensions: [...(defaults.extensions ?? []), ...(overrides.extensions ?? [])],
      mcpServers: Object.keys({ ...inheritedServers, ...mcpServers }),
    },
  } satisfies Static<typeof outputSchema>;
}

function parseServers(json: string): PimoteJsonObject {
  try {
    const value: unknown = JSON.parse(json);
    return parseLocalAgentConfig({ mcpServers: value }).mcpServers ?? {};
  } catch {
    // JSON parser errors can quote credentials.
  }
  throw new SettingsError('Expected mcpServersJson to contain a JSON object of named servers.');
}

function patch(draft: Draft, input: Update): AgentSettingsValues {
  const { reset = [], approveExtras, instructions } = input;
  const { mcpServersJson, ...set } = input.set ?? {};
  const touches = (key: string) => Object.hasOwn(set, key) || reset.includes(key);
  if (!draft.agentId && (instructions !== undefined || profiles.some(touches))) {
    throw new SettingsError('Profiles and instructions require an individual Agent ID.');
  }
  if (draft.manager && touches('name')) {
    throw new SettingsError('Manager has a fixed name.');
  }
  const changingExtras = mcpServersJson !== undefined || extras.some(touches);
  if (changingExtras && !approveExtras) {
    throw new SettingsError('Review the resulting skills, extensions and MCP servers and obtain explicit approval before setting approveExtras.');
  }
  const settings = { ...draft.settings, ...set };
  if (set.name !== undefined) {
    settings.name = set.name.trim();
  }
  if (set.workspaces) {
    settings.workspaces = workspacePatterns(set.workspaces);
  }
  if (mcpServersJson !== undefined) {
    const servers = { ...draft.settings.mcpServers, ...parseServers(mcpServersJson) };
    settings.mcpServers = Object.fromEntries(Object.entries(servers).filter(([, server]) => server !== null));
    if (!Object.keys(settings.mcpServers).length) {
      delete settings.mcpServers;
    }
  }
  for (const group of groups) {
    if (!set[group] && !reset.some((field) => field.startsWith(`${group}.`))) {
      continue;
    }
    const values = { ...draft.settings[group], ...set[group] };
    for (const field of Object.keys(values)) {
      if (reset.includes(`${group}.${field}`)) {
        if (Object.hasOwn(set[group] ?? {}, field)) {
          throw new SettingsError('Cannot set and reset the same setting.');
        }
        Reflect.deleteProperty(values, field);
      }
    }
    if (Object.keys(values).length) {
      settings[group] = values;
    } else {
      delete settings[group];
    }
  }
  for (const field of reset) {
    if (Object.hasOwn(set, field) || (field === 'mcpServers' && mcpServersJson !== undefined)) {
      throw new SettingsError('Cannot set and reset the same setting.');
    }
    Reflect.deleteProperty(settings, field);
  }
  if (instructions === undefined && JSON.stringify(settings) === JSON.stringify(draft.settings) && !(approveExtras && draft.requiresApproval)) {
    throw new SettingsError('No Agent settings would change.');
  }
  return settings;
}

async function update(port: SettingsPort, input: Update, folder?: string, signal?: AbortSignal) {
  const { agentId, revision, portraitSvg, reset = [] } = input;
  const options = { includePortrait: true, signal };
  const get = () => agentSettingsDraft(port.runtime, { type: 'get_agent_settings', agentId: folder ? agentId : undefined }, folder, options);
  const readCurrent = async () => {
    const current = await get();
    signal?.throwIfAborted();
    if (current.revision !== revision) {
      throw new AgentSettingsConflictError();
    }
    return current;
  };
  if (portraitSvg !== undefined || reset.includes('portrait')) {
    const otherEdits = input.instructions !== undefined || input.approveExtras || Object.keys(input.set ?? {}).length > 0;
    if (!folder || otherEdits || reset.length !== (portraitSvg === undefined ? 1 : 0)) {
      throw new SettingsError('Set portraitSvg or reset portrait by itself for one Agent.');
    }
    await port.runtime.serializeFileEdit(async () => {
      await readCurrent();
      await port.saveAgentIcon(agentId, portraitSvg ?? null);
    });
    port.changed(folder);
    return get();
  }
  const current = await readCurrent();
  const saved = await agentSettingsDraft(
    port.runtime,
    {
      type: 'save_agent_settings',
      agentId: current.agentId,
      revision,
      settings: patch(current, input),
      soul: input.instructions,
      approveExtras: !!folder && input.approveExtras,
    },
    folder,
    options,
  );
  if (folder) {
    port.changed(folder);
  }
  return saved;
}

export function registerSettingsTools(pi: ToolRegistry, port: SettingsPort, requester: () => string) {
  async function run(id: string, signal?: AbortSignal, input?: Update) {
    signal?.throwIfAborted();
    try {
      if (!requester()?.trim()) {
        throw new SettingsError('Agent settings require a local requester.');
      }
      if (input && !validUpdate.check(input)) {
        throw new SettingsError('Invalid Agent settings patch or reset field.');
      }
      const lookup = isAgentConversationId(id) ? port.resolveAgentFolder(id) : undefined;
      const folder = lookup && (await (signal ? raceSignal(lookup, signal) : lookup));
      if (!folder && id !== 'defaults') {
        throw new SettingsError('Agent not found.');
      }
      signal?.throwIfAborted();
      const snapshot = input
        ? await update(port, input, folder, signal)
        : await agentSettingsDraft(port.runtime, { type: 'get_agent_settings', agentId: folder ? id : undefined }, folder, { includePortrait: true });
      const payload = view(snapshot, folder);
      const { spill, warning } = await spillRows(input ? 'pimote_update_agent_settings' : 'pimote_get_agent_settings', [payload], signal);
      return jsonToolResult(payload, { modelView: spill || warning ? { agentId: id, revision: snapshot.revision, spill, warning } : undefined, details: spill });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof SettingsError || error instanceof AgentSettingsConflictError) {
        return errorToolResult(error.message);
      }
      return errorToolResult(
        input?.portraitSvg !== undefined
          ? 'Cannot save portrait. Check that the SVG is valid and self-contained.'
          : 'Cannot access Agent settings. Check the profile, paths, policy values and MCP definitions.',
      );
    }
  }
  pi.registerTool({
    name: 'pimote_get_agent_settings',
    label: 'Get Agent settings',
    exposure: 'direct',
    promptSnippet: 'Inspect an Agent’s profile, instructions and policy or shared defaults.',
    description:
      'Returns agentId, manager, revision, effective settings, explicit overrides, requiresApproval, and any instructions and portraitRevision. MCP servers appear by name only; oversized results include a spill file or warning.',
    parameters: toolObject({ agentId }),
    outputSchema,
    annotations: { readOnlyHint: true },
    execute: (_id, params, signal) => run(params.agentId, signal),
  });
  pi.registerTool({
    name: 'pimote_update_agent_settings',
    label: 'Update Agent settings',
    exposure: 'direct',
    executionMode: 'sequential',
    promptSnippet: 'Edit Agent profiles, portraits, instructions, policy, extras or shared defaults.',
    promptGuidelines: ['Before pimote_update_agent_settings, review the target revision with pimote_get_agent_settings.'],
    description:
      'Applies changes at the reviewed revision and returns the updated settings snapshot, including revision, effective settings and overrides. Portrait edits must be separate; extras changes require approveExtras. Profile changes apply on save; runtime settings take effect when the Agent next loads.',
    parameters: updateParameters,
    outputSchema,
    annotations: { destructiveHint: true },
    execute: (_id, params, signal) => run(params.agentId, signal, params),
  });
}
