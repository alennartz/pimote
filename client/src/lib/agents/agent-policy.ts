import { agentPolicyDefaults } from '@pimote/shared';
import type { AgentPolicySettings, AgentSettingsModel, AgentSettingsValues } from '@pimote/shared';

type Group = 'context' | 'subagents' | 'memory' | 'recall';
type Leaf = { [K in Group]: { group: K; key: keyof NonNullable<AgentPolicySettings[K]> } }[Group];
export type PolicyField = (Leaf | { group?: never; key: Exclude<keyof AgentPolicySettings, Group> }) & {
  title: string;
  hint: string;
  unit?: string;
  scale?: number;
  min?: number;
  max?: number;
  automatic?: 'firstTier' | 'auto';
};
export type PolicyValue = boolean | number | string;

export type PolicyLevel = 'basic' | 'advanced';

export const policySections: Array<{ title: string; level: PolicyLevel; fields: Array<PolicyField> }> = [
  {
    title: 'Behavior',
    level: 'basic',
    fields: [
      { key: 'model', title: 'Chat model', hint: 'A model you choose in the direct chat overrides this one for that chat only.' },
      { group: 'memory', key: 'enabled', title: 'Long-term memory', hint: 'Remember information across chats. Turning this off keeps chat history and commitments.' },
      { group: 'subagents', key: 'enabled', title: 'Allow subagents', hint: 'The Agent can delegate work from its direct chat.' },
      { key: 'web', title: 'Web tools', hint: 'Search uses Brave. Reading a page by URL doesn’t need a search key.' },
    ],
  },
  {
    title: 'Subagent limits',
    level: 'advanced',
    fields: [
      { group: 'subagents', key: 'maxDepth', title: 'Maximum depth', hint: '1 lets the Agent start subagents. 2 lets those subagents start their own.' },
      { group: 'subagents', key: 'maxConcurrent', title: 'Maximum width', hint: 'How many subagents can work at once, across all levels combined.' },
    ],
  },
  {
    title: 'Background models',
    level: 'advanced',
    fields: [
      { key: 'memoryModel', title: 'Memory model', hint: 'Decides what to remember from conversations.' },
      { key: 'dreamModel', title: 'Dream', hint: 'Reviews saved memories and combines related information.' },
      { key: 'decision', title: 'Classifier', hint: 'Spots changes of topic and picks relevant memories and reminders.' },
    ],
  },
  {
    title: 'Working context',
    level: 'advanced',
    fields: [
      { group: 'context', key: 'limit', title: 'Input token budget', hint: 'First price tier or custom token limit', unit: 'tokens', automatic: 'firstTier' },
      { group: 'context', key: 'strict', title: 'Stay within budget', hint: 'Leave older messages out of the next request if needed. You can still read them in the chat.' },
      { group: 'context', key: 'verbatimExchanges', title: 'Keep in full', hint: 'How many recent question-and-answer pairs to keep word for word.', unit: 'pairs' },
      { group: 'context', key: 'compactedExchanges', title: 'Keep as summaries', hint: 'How many older pairs to include as summaries.', unit: 'pairs', min: 0 },
    ],
  },
  {
    title: 'Memory',
    level: 'advanced',
    fields: [
      {
        group: 'memory',
        key: 'idleFlushMs',
        title: 'Save after a pause',
        hint: 'Save the discussion when the topic changes or the chat has been quiet this long.',
        unit: 'min',
        scale: 60_000,
        min: 0,
      },
      { group: 'memory', key: 'dreamEnabled', title: 'Dream while idle', hint: 'Use quiet periods to organize saved memories.' },
      { group: 'memory', key: 'dreamIdleMinutes', title: 'Wait before dreaming', hint: 'Time since the last memory update.', unit: 'min' },
    ],
  },
  {
    title: 'Memory recall',
    level: 'advanced',
    fields: [
      {
        group: 'recall',
        key: 'timeoutMs',
        title: 'Search time limit',
        hint: 'How long to look for relevant memories and commitments in the background.',
        unit: 'sec',
        scale: 1000,
        max: 2_147_483_647,
      },
      {
        group: 'recall',
        key: 'maxDepth',
        title: 'Memory links to follow',
        hint: 'Each step finds memories linked to the previous results. Set to 0 for direct matches only.',
        unit: 'steps',
        min: 0,
      },
      {
        group: 'recall',
        key: 'maxHints',
        title: 'Maximum reminders',
        hint: 'For example, 2 allows up to two memories and two open commitments per message.',
        unit: 'reminders',
        automatic: 'auto',
      },
    ],
  },
];

export function readPolicy(settings: AgentPolicySettings, field: PolicyField): PolicyValue | undefined {
  if (!field.group) {
    return settings[field.key];
  }
  const group: Partial<Record<string, PolicyValue>> | undefined = settings[field.group];
  return group?.[field.key];
}

export function editPolicy(settings: AgentSettingsValues, field: PolicyField, value?: PolicyValue): AgentSettingsValues {
  const next = { ...settings };
  if (field.group) {
    const group = { ...next[field.group], [field.key]: value };
    if (value === undefined) {
      Reflect.deleteProperty(group, field.key);
    }
    if (Object.keys(group).length) {
      next[field.group] = group;
    } else {
      delete next[field.group];
    }
  } else if (value === undefined) {
    delete next[field.key];
  } else {
    return { ...next, [field.key]: value };
  }
  return next;
}

const fields = policySections.flatMap((section) => section.fields);

export function policyError(settings: AgentSettingsValues): string {
  for (const field of fields) {
    const value = readPolicy(settings, field);
    if (typeof value !== 'number') {
      continue;
    }
    if (field.key === 'dreamIdleMinutes') {
      if (!Number.isFinite(value) || value <= 0) {
        return `${field.title}: enter a time greater than zero.`;
      }
    } else if (!Number.isSafeInteger(value) || value < (field.min ?? 1) || value > (field.max ?? Number.MAX_SAFE_INTEGER)) {
      if (field.key === 'timeoutMs') {
        return `${field.title}: enter 0.001 to 2,147,483.647 seconds.`;
      }
      if (field.scale) {
        return `${field.title}: enter zero or more minutes.`;
      }
      return `${field.title}: enter a whole number of ${field.min ?? 1} or more.`;
    }
  }
  return '';
}

export function visiblePolicy(settings: AgentSettingsValues, defaults: AgentSettingsValues | undefined, search: string, overridesOnly: boolean) {
  const term = search.trim().toLowerCase();
  const memory = { ...agentPolicyDefaults.memory, ...defaults?.memory, ...settings.memory };
  const delegate = settings.subagents?.enabled ?? defaults?.subagents?.enabled ?? agentPolicyDefaults.subagents.enabled;
  return policySections.map(({ title, level, fields }) => ({
    title,
    level,
    fields: fields.filter((field) => {
      if (overridesOnly && readPolicy(settings, field) === undefined) {
        return false;
      }
      if (term) {
        return `${title} ${field.group ?? ''}.${field.key} ${field.title} ${field.hint}`.toLowerCase().includes(term);
      }
      if (overridesOnly) {
        return true;
      }
      if (field.group === 'subagents') {
        return field.key === 'enabled' || delegate;
      }
      if (field.group === 'memory') {
        return field.key === 'enabled' || (memory.enabled && (field.key !== 'dreamIdleMinutes' || memory.dreamEnabled));
      }
      if (field.key === 'memoryModel' || field.key === 'dreamModel' || field.key === 'maxDepth') {
        return memory.enabled;
      }
      return true;
    }),
  }));
}

export function modelRef(model: AgentSettingsModel) {
  return `${model.provider}/${model.id}`;
}

export function chatPricing(models: Array<AgentSettingsModel>, ref: string) {
  const chats = models.filter((model) => model.kind === 'chat');
  const base = ref.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, '');
  const model = chats.find((entry) => modelRef(entry) === ref) ?? chats.find((entry) => modelRef(entry) === base);
  if (!model) {
    return;
  }
  const { cost, contextWindow } = model;
  const next = cost.tiers
    ?.filter(
      (tier) =>
        tier.inputTokensAbove < contextWindow && (tier.input > cost.input || tier.output > cost.output || tier.cacheRead > cost.cacheRead || tier.cacheWrite > cost.cacheWrite),
    )
    .sort((a, b) => a.inputTokensAbove - b.inputTokensAbove)[0];
  return { name: model.name, contextWindow, cost, next, firstTier: next?.inputTokensAbove ?? contextWindow };
}
