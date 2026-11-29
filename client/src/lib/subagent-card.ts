import type { AgentPath, PimoteSubagentPresentation, SubagentAgentOutcome, SubagentUsage } from '@pimote/shared';

/** An agent a card names: a resolved path, or the raw id when the path is not known. */
export type SubagentCardReference = Readonly<{ path: AgentPath; persona?: string }> | Readonly<{ label: string }>;

/** One agent row of a lifecycle card: its identity and the metadata a resurrection needs. */
export type SubagentLifecycleAgent = Readonly<{
  path: AgentPath;
  state?: SubagentAgentOutcome;
  sessionId?: string;
  task?: string;
  channels?: ReadonlyArray<string>;
  model?: string;
  usage?: SubagentUsage;
  output?: string;
  error?: string;
}>;

const OUTCOME_LABELS: Readonly<Record<SubagentAgentOutcome, string>> = {
  running: 'Running',
  waiting: 'Waiting',
  idle: 'Idle',
  errored: 'Errored',
  dead: 'Dead',
  stopped: 'Stopped',
  held: 'Held',
  removed: 'Removed',
};

/** Agent ids in tool parameters are local to the operating agent; `parent` names its owner. */
export function agentPathFromId(owner: AgentPath, id: string): AgentPath {
  if (id === 'parent') {
    return owner.slice(0, -1);
  }
  return [...owner, ...id.split('/').filter((part) => part.length > 0)];
}

export function outcomeLabel(outcome: SubagentAgentOutcome): string {
  return OUTCOME_LABELS[outcome];
}

export function isFailedOutcome(outcome: SubagentAgentOutcome): boolean {
  return outcome === 'errored' || outcome === 'dead';
}

export function subagentCardTitle(presentation: PimoteSubagentPresentation): string {
  const data = presentation.data;
  if (data.operation === 'delegation') {
    return 'spawn';
  }
  if (data.operation === 'completion') {
    return 'agent';
  }
  if (data.operation === 'message_received') {
    return data.parameters.expectResponse ? 'request' : 'message';
  }
  if (data.operation === 'respond') {
    return 'response';
  }
  return data.operation;
}

export function subagentCardError(presentation: PimoteSubagentPresentation): string | undefined {
  const error = presentation.data.result.error;
  return error !== undefined && error.length > 0 ? error : undefined;
}

export function subagentCardInterrupted(presentation: PimoteSubagentPresentation): boolean {
  const data = presentation.data;
  return presentation.state === 'aborted' || (data.operation === 'await' && data.result.interrupted === true);
}

export function subagentCardFailed(presentation: PimoteSubagentPresentation): boolean {
  if (presentation.state === 'error' || subagentCardError(presentation) !== undefined) {
    return true;
  }
  const data = presentation.data;
  if (data.operation === 'completion') {
    return isFailedOutcome(data.result.state);
  }
  if (data.operation === 'interrupt') {
    return data.result.failed.length > 0;
  }
  return false;
}

export function subagentCardStatus(presentation: PimoteSubagentPresentation): string {
  const data = presentation.data;
  if (presentation.state === 'active') {
    if (data.operation === 'send') {
      return `${data.result.phase}…`;
    }
    if (data.operation === 'await') {
      return 'waiting…';
    }
    if (data.operation === 'delegation') {
      return 'starting…';
    }
    return 'running…';
  }
  if (presentation.state === 'aborted') {
    return data.operation === 'await' ? 'interrupted' : 'aborted';
  }
  if (presentation.state === 'error') {
    return 'failed';
  }
  switch (data.operation) {
    case 'completion':
      return outcomeLabel(data.result.state).toLowerCase();
    case 'delegation':
      return 'started';
    case 'interrupt':
      return data.result.failed.length > 0 ? 'partially failed' : 'completed';
    case 'teardown':
      return data.result.error ? 'failed' : 'removed';
    case 'resurrect':
      if (data.result.error) {
        return 'failed';
      }
      return data.result.affectedAgents.some((agent) => agent.state === 'running') ? 'running' : 'restored';
    case 'await':
      return data.result.interrupted ? 'interrupted' : 'completed';
    case 'send':
      if (data.result.error) {
        return 'failed';
      }
      return data.result.response ? 'replied' : 'sent';
    case 'respond':
      return data.result.error ? 'failed' : 'replied';
    case 'message_received':
      return 'received';
  }
}

/** Rows of a teardown or resurrection card. A teardown without results names its requested agent. */
export function lifecycleAgents(presentation: PimoteSubagentPresentation): ReadonlyArray<SubagentLifecycleAgent> {
  const data = presentation.data;
  if (data.operation === 'resurrect') {
    return data.result.affectedAgents;
  }
  if (data.operation !== 'teardown') {
    return [];
  }
  if (data.result.affectedAgents.length > 0) {
    return data.result.affectedAgents;
  }
  const path = data.parameters.agent === undefined ? [] : agentPathFromId(presentation.path, data.parameters.agent);
  return path.length > 0 ? [{ path }] : [];
}

function nonRoot(paths: ReadonlyArray<SubagentCardReference>): Array<SubagentCardReference> {
  return paths.filter((reference) => !('path' in reference) || reference.path.length > 0);
}

export function subagentCardReferences(presentation: PimoteSubagentPresentation): Array<SubagentCardReference> {
  const data = presentation.data;
  switch (data.operation) {
    case 'delegation':
      return nonRoot(data.result.children.map(({ path, persona }) => (persona === undefined ? { path } : { path, persona })));
    case 'send': {
      const target = data.parameters.target ?? (data.parameters.to === 'parent' && presentation.path.length > 0 ? presentation.path.slice(0, -1) : undefined);
      return [target === undefined ? { label: data.parameters.to } : { path: target }];
    }
    case 'message_received':
      return [{ path: data.parameters.from }];
    case 'respond':
      return data.parameters.to === undefined ? [] : [{ path: data.parameters.to }];
    case 'await':
      if (data.result.statuses.length > 0) {
        return nonRoot(data.result.statuses.map(({ path }) => ({ path })));
      }
      return nonRoot((data.parameters.agents ?? []).map((id) => ({ path: agentPathFromId(presentation.path, id) })));
    case 'completion':
      return nonRoot([{ path: data.result.path }]);
    case 'interrupt':
      return nonRoot([...data.result.interrupted, ...data.result.pending, ...data.result.failed].map(({ path }) => ({ path })));
    case 'teardown':
    case 'resurrect':
      return nonRoot(lifecycleAgents(presentation).map(({ path }) => ({ path })));
  }
}

export function subagentCardDetail(presentation: PimoteSubagentPresentation): string {
  const data = presentation.data;
  switch (data.operation) {
    case 'delegation':
      return data.result.children[0]?.task ?? data.parameters.agents[0]?.task ?? '';
    case 'send':
    case 'message_received':
    case 'respond':
      return data.parameters.message;
    case 'completion':
      return data.result.error ?? data.result.output ?? '';
    case 'await':
      if (data.result.statuses.length === 0 && (data.parameters.agents ?? []).length === 0) {
        return 'All agents';
      }
      return '';
    case 'interrupt':
      return `${data.result.interrupted.length} interrupted · ${data.result.pending.length} pending${data.result.failed.length > 0 ? ` · ${data.result.failed.length} failed` : ''}`;
    case 'teardown':
      return '';
    case 'resurrect':
      if (data.result.affectedAgents.length === 0) {
        return '';
      }
      return data.result.affectedAgents.length === 1 ? 'session restored' : `${data.result.affectedAgents.length} sessions restored`;
  }
}
