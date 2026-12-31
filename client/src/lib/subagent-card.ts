import type { AgentPath, PimoteSubagentPresentation, SubagentAgentOutcome, SubagentUsage } from '@pimote/shared';

/** An agent a card names: a resolved path, or the raw id when the path is not known. */
export type SubagentCardReference = Readonly<{ path: AgentPath; persona?: string }> | Readonly<{ label: string }>;

/** One agent row of a lifecycle card: its identity and the metadata a resurrection needs. */
export type SubagentLifecycleAgent = Readonly<{
  path: AgentPath;
  state?: SubagentAgentOutcome;
  conversationId?: string;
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

export function boardMemberPath(owner: AgentPath, board: 'local' | 'downstream', member: string): AgentPath {
  const parent = board === 'local' ? owner.slice(0, -1) : owner;
  return member === 'parent' ? parent : [...parent, member];
}

export function outcomeLabel(outcome: SubagentAgentOutcome): string {
  return OUTCOME_LABELS[outcome];
}

export function isFailedOutcome(outcome: SubagentAgentOutcome): boolean {
  return outcome === 'errored' || outcome === 'dead';
}

export function hasSubagentRenderer({ data }: PimoteSubagentPresentation): boolean {
  return !['send', 'respond', 'message_received'].includes(data.operation);
}

export function boardPostLabel({ data, state }: PimoteSubagentPresentation): string {
  if (data.operation !== 'board_post') {
    return '';
  }
  const board = `${data.parameters.board ?? 'subagent'} board`;
  if (state === 'active') {
    return `Posting to ${board}…`;
  }
  if (state === 'aborted') {
    return `Post to ${board} interrupted`;
  }
  if (state === 'error' || data.result.error) {
    return `Failed to post to ${board}`;
  }
  return `Posted to ${board}${data.result.sequence ? ` · #${data.result.sequence}` : ''}`;
}

export function subagentRowTitle(presentation: PimoteSubagentPresentation, agentCount: number): string {
  const { data, state } = presentation;
  const active = state === 'active';
  switch (data.operation) {
    case 'delegation': {
      const count = data.result.children.length || data.parameters.agents.length;
      const number = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][count] ?? count;
      if (!count || subagentCardFailed(presentation) || subagentCardInterrupted(presentation)) {
        return 'Delegate tasks';
      }
      return `${active ? 'Delegating' : 'Delegated'} to ${number} ${count === 1 ? 'subagent' : 'subagents'}`;
    }
    case 'completion':
      return 'Reported back';
    case 'board_read':
      return active ? 'Reading subagent board' : 'Read subagent board';
    case 'board_wait':
      return active ? 'Waiting for subagent board updates' : 'Waited for subagent board updates';
    case 'await':
      return `${active ? 'Waiting' : 'Waited'} for${agentCount === 0 ? ' subagents' : agentCount === 1 ? '' : ` ${agentCount} subagents`}`;
    case 'interrupt':
      return 'Interrupt subagents';
    case 'teardown':
      return 'Remove subagents';
    case 'resurrect':
      return 'Restore subagents';
    default:
      return subagentCardTitle(presentation);
  }
}

export function subagentCardTitle(presentation: PimoteSubagentPresentation): string {
  const data = presentation.data;
  if (data.operation === 'delegation') {
    return 'spawn';
  }
  if (data.operation === 'completion') {
    return 'agent';
  }
  if (data.operation === 'board_mention') {
    return 'mention';
  }
  return data.operation.replace('board_', 'board ');
}

export function subagentCardError(presentation: PimoteSubagentPresentation): string | undefined {
  const error = presentation.data.result.error;
  return error !== undefined && error.length > 0 ? error : undefined;
}

export function subagentCardInterrupted(presentation: PimoteSubagentPresentation): boolean {
  const data = presentation.data;
  return (
    presentation.state === 'aborted' || (data.operation === 'await' && data.result.interrupted === true) || (data.operation === 'board_wait' && data.result.reason === 'stalled')
  );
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
    if (data.operation === 'board_read') {
      return 'reading…';
    }
    if (data.operation === 'board_post') {
      return 'posting…';
    }
    if (data.operation === 'await' || data.operation === 'board_wait') {
      return 'waiting…';
    }
    if (data.operation === 'delegation') {
      return 'starting…';
    }
    return 'running…';
  }
  if (presentation.state === 'aborted') {
    return data.operation === 'await' || data.operation === 'board_wait' ? 'interrupted' : 'aborted';
  }
  if (presentation.state === 'error') {
    return data.operation === 'board_wait' && data.result.reason === 'refused' ? 'refused' : 'failed';
  }
  switch (data.operation) {
    case 'board_post':
      return 'posted';
    case 'board_mention':
      return 'received';
    case 'board_read':
      return `${data.result.posts.length} ${data.result.posts.length === 1 ? 'post' : 'posts'}`;
    case 'board_wait':
      return data.result.reason === 'stalled' ? 'stalled' : data.result.reason === 'notice' ? 'notified' : 'completed';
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
    default:
      return presentation.state;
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
    case 'board_wait':
    case 'board_read':
      return [];
    case 'board_mention': {
      const { board, author } = data.parameters;
      return [author === 'user' ? { label: 'User' } : { path: boardMemberPath(presentation.path, board, author) }];
    }
    case 'board_post': {
      const board = data.parameters.board;
      return board ? (data.result.mentions ?? []).map((id) => ({ path: boardMemberPath(presentation.path, board, id) })) : [];
    }
    case 'delegation':
      return nonRoot(data.result.children.map(({ path, persona }) => (persona === undefined ? { path } : { path, persona })));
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
    default:
      return [];
  }
}

export function subagentCardDetail(presentation: PimoteSubagentPresentation): string {
  const data = presentation.data;
  switch (data.operation) {
    case 'board_read': {
      const { board, before, limit } = data.parameters;
      const posts = data.result.posts;
      const last = posts.at(-1)?.sequence;
      if (last === undefined) {
        return [board, before && `before #${before}`, limit && `limit ${limit}`].filter(Boolean).join(' · ');
      }
      const first = posts[0].sequence;
      return [board, first === last ? `#${first}` : `#${first}–${last}`].filter(Boolean).join(' · ');
    }
    case 'board_mention':
    case 'board_post': {
      const sequence = data.operation === 'board_post' ? data.result.sequence : data.parameters.sequence;
      return [data.parameters.board, sequence && `#${sequence}`, data.parameters.message].filter(Boolean).join(' · ');
    }
    case 'board_wait':
      return presentation.state === 'active' ? 'Mention or child notice' : (data.result.error ?? data.result.explanation ?? '');
    case 'delegation':
      return data.result.children[0]?.task ?? data.parameters.agents[0]?.task ?? '';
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
      return data.result.affectedAgents.length === 1 ? 'conversation restored' : `${data.result.affectedAgents.length} conversations restored`;
    default:
      return '';
  }
}
