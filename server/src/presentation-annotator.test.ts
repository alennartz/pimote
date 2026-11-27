import { describe, expect, it } from 'vitest';
import type { SubagentAgentStatus, SubagentPresentation } from '@pimote/sdk/subagents';
import type { PresentationPatchOp } from '../../shared/dist/index.js';
import { diffPresentation } from './presentation-annotator.js';

function applyOps(value: SubagentPresentation, ops: ReadonlyArray<PresentationPatchOp>): SubagentPresentation {
  const copy: unknown = structuredClone(value);
  for (const op of ops) {
    let parent = copy as Record<string | number, unknown>;
    for (const segment of op.path.slice(0, -1)) {
      parent = parent[segment] as Record<string | number, unknown>;
    }
    const last = op.path.at(-1)!;
    parent[last] = op.op === 'set' ? op.value : `${String(parent[last])}${op.text}`;
  }
  return copy as SubagentPresentation;
}

function send(
  message: string,
  result: Extract<SubagentPresentation['data'], { operation: 'send' }>['result'],
  state: SubagentPresentation['state'] = 'active',
): SubagentPresentation {
  return { kind: 'send', state, path: ['worker'], data: { operation: 'send', parameters: { to: 'scout', message, expectResponse: true }, result } };
}

function awaiting(statuses: ReadonlyArray<SubagentAgentStatus>): SubagentPresentation {
  return { kind: 'await', state: 'active', path: [], data: { operation: 'await', parameters: {}, result: { statuses } } };
}

type StatusDraft = { path: ReadonlyArray<string>; state: SubagentAgentStatus['state']; output?: string };

function scout(state: SubagentAgentStatus['state'], output?: string): SubagentAgentStatus {
  const status: StatusDraft = { path: ['scout'], state };
  if (output !== undefined) {
    status.output = output;
  }
  return status;
}

describe('diffPresentation', () => {
  it.each([
    ['a growing string', send('Hel', { phase: 'sending' }), send('Hello', { phase: 'sending' })],
    ['a string that stops extending', send('Hello', { phase: 'sending' }), send('Help', { phase: 'sending' })],
    ['a field that appears', send('Hi', { phase: 'waiting' }), send('Hi', { phase: 'responding', response: 'On it' })],
    ['a field that disappears', send('Hi', { phase: 'responding', response: 'On it' }), send('Hi', { phase: 'complete' }, 'complete')],
    ['a growing list', awaiting([scout('running')]), awaiting([scout('idle', 'done'), { path: ['reviewer'], state: 'running' }])],
    ['a shrinking list', awaiting([scout('running'), { path: ['reviewer'], state: 'running' }]), awaiting([scout('idle')])],
    ['an unchanged value', send('Hi', { phase: 'sending' }), send('Hi', { phase: 'sending' })],
  ])('patches %s into the next value', (_name, previous, next) => {
    const ops = diffPresentation(previous, next);
    const patched = ops === undefined ? next : applyOps(previous, ops);
    expect(patched).toEqual(next);
  });

  it('appends only the new text of a growing string', () => {
    const ops = diffPresentation(send('Hel', { phase: 'sending' }), send('Hello world', { phase: 'sending' }));
    expect(ops).toEqual([{ op: 'append', path: ['data', 'parameters', 'message'], text: 'lo world' }]);
  });

  it('sends nothing when the value did not change', () => {
    expect(diffPresentation(send('Hi', { phase: 'sending' }), send('Hi', { phase: 'sending' }))).toEqual([]);
  });
});
