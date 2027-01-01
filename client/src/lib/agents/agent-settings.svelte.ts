import { SvelteMap } from 'svelte/reactivity';
import type { AgentSettingsSnapshot, AgentSettingsValues, ConversationMember, PimoteJsonObject, SaveAgentSettings, TeamInfo } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
import { isObject } from '#lib/wire-guards.js';
import { policySections, readPolicy } from './agent-policy.js';

function isSnapshot(value: unknown): value is AgentSettingsSnapshot {
  return (
    isObject(value) &&
    'settings' in value &&
    isObject(value.settings) &&
    'defaults' in value &&
    isObject(value.defaults) &&
    'models' in value &&
    Array.isArray(value.models) &&
    'revision' in value &&
    typeof value.revision === 'string'
  );
}

export async function agentSettings(command: { type: 'get_agent_settings'; agentId?: string } | ({ type: 'save_agent_settings' } & SaveAgentSettings)) {
  const response = await connection.send(command);
  const snapshot = response.data;
  if (!response.success || !isSnapshot(snapshot) || snapshot.agentId !== command.agentId) {
    throw new Error(response.error || 'Agent settings unavailable.');
  }
  return snapshot;
}

export function extrasText(settings: AgentSettingsValues) {
  return {
    skills: settings.skills?.join('\n') ?? '',
    extensions: settings.extensions?.join('\n') ?? '',
    mcpServers: settings.mcpServers ? JSON.stringify(settings.mcpServers, null, 2) : '',
  };
}

function textFields(snapshot: AgentSettingsSnapshot, agent?: ConversationMember) {
  return {
    name: snapshot.manager ? 'Manager' : (snapshot.settings.name ?? agent?.name ?? ''),
    description: snapshot.settings.description ?? agent?.description ?? '',
    soul: snapshot.soul ?? '',
    workspaces: snapshot.settings.workspaces?.join('\n') ?? '',
    ...extrasText(snapshot.settings),
  };
}

function paths(text: string) {
  return [
    ...new Set(
      text
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
}

function servers(text: string): PimoteJsonObject {
  try {
    const value: unknown = JSON.parse(text.trim() || '{}');
    if (isObject(value)) {
      return { ...value };
    }
  } catch {
    // Avoid displaying parser excerpts that may include credentials.
  }
  throw new Error('Enter MCP servers as a JSON object.');
}

function includesAgent(team: TeamInfo, id?: string) {
  return team.members.some((member) => member.kind === 'agent' && member.id === id);
}

export class AgentDraft {
  readonly initial: ReturnType<typeof textFields>;
  text: ReturnType<typeof textFields>;
  settings: AgentSettingsValues;
  icon = $state<File | null>();
  approve = $state(false);
  settingsDirty = $derived.by(() => {
    const initial: Readonly<Record<string, string>> = this.initial;
    return (
      this.approve ||
      Object.entries(this.text).some(([key, value]) => initial[key] !== value) ||
      policySections.some(({ fields }) => fields.some((field) => readPolicy(this.settings, field) !== readPolicy(this.snapshot.settings, field)))
    );
  });
  dirty = $derived.by(() => this.settingsDirty || this.icon !== undefined || this.teamEdits.size > 0);

  constructor(
    readonly snapshot: AgentSettingsSnapshot,
    agent?: ConversationMember,
    readonly teamEdits = new SvelteMap<string, TeamInfo>(),
  ) {
    this.initial = textFields(snapshot, agent);
    this.text = $state({ ...this.initial });
    this.settings = $state.raw(snapshot.settings);
  }

  saveInput(): SaveAgentSettings {
    const { agentId, revision } = this.snapshot;
    const settings = { ...this.settings };
    const { text, initial } = this;
    if (agentId) {
      if (!text.name.trim()) {
        throw new Error('Enter an Agent name.');
      }
      if (!this.snapshot.manager && text.name !== initial.name) {
        settings.name = text.name.trim();
      }
      if (text.description !== initial.description) {
        settings.description = text.description;
      }
      if (text.workspaces !== initial.workspaces) {
        settings.workspaces = paths(text.workspaces);
      }
    }
    let extrasChanged = false;
    for (const key of ['skills', 'extensions'] as const) {
      if (text[key] === initial[key]) {
        continue;
      }
      const values = paths(text[key]);
      if (!agentId && values.some((path) => !path.startsWith('/') && !path.startsWith('~/'))) {
        throw new Error('Shared paths must start with / or ~/.');
      }
      if (JSON.stringify(values) === JSON.stringify(settings[key] ?? [])) {
        continue;
      }
      extrasChanged = true;
      if (values.length) {
        settings[key] = values;
      } else {
        delete settings[key];
      }
    }
    if (text.mcpServers !== initial.mcpServers) {
      const values = servers(text.mcpServers);
      if (JSON.stringify(values) !== JSON.stringify(settings.mcpServers ?? {})) {
        extrasChanged = true;
        if (Object.keys(values).length) {
          settings.mcpServers = values;
        } else {
          delete settings.mcpServers;
        }
      }
    }
    const hasExtras = !!(settings.skills?.length || settings.extensions?.length || Object.keys(settings.mcpServers ?? {}).length);
    if (this.snapshot.requiresApproval && hasExtras && extrasChanged && !this.approve) {
      throw new Error('Review and approve all additions under Skills and extensions before saving.');
    }
    const approveExtras = !!agentId && hasExtras && (this.approve || extrasChanged);
    return { agentId, revision, settings, soul: agentId ? text.soul : undefined, approveExtras };
  }

  checked(team: TeamInfo) {
    const edit = this.teamEdits.get(team.id);
    return edit ? !includesAgent(edit, this.snapshot.agentId) : includesAgent(team, this.snapshot.agentId);
  }

  toggle(team: TeamInfo) {
    if (!this.teamEdits.delete(team.id)) {
      this.teamEdits.set(team.id, team);
    }
  }

  async saveTeams(drafts: ReadonlyArray<AgentDraft>) {
    if (!this.teamEdits.size) {
      return;
    }
    const agent = conversationDirectory.agents.find((member) => member.id === this.snapshot.agentId);
    if (!agent) {
      throw new Error('Agent unavailable.');
    }
    for (const team of this.teamEdits.values()) {
      const { id, revision, name, workspaces } = team;
      const members = includesAgent(team, agent.id) ? team.members.filter((member) => member.kind !== 'agent' || member.id !== agent.id) : [...team.members, agent];
      const saved = await conversationDirectory.saveTeam({ teamId: id, revision, name, workspaces, members });
      this.teamEdits.delete(id);
      // Advance only sibling edits based on the very revision we just replaced.
      for (const draft of drafts) {
        if (draft.teamEdits.get(id)?.revision === revision) {
          draft.teamEdits.set(id, saved);
        }
      }
    }
  }
}
