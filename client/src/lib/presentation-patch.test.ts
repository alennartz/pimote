import { describe, expect, it } from 'vitest';
import type { PimoteAgentMessage, PimoteSubagentPresentation } from '@pimote/shared';
import { applyPresentationUpdate, nextPresentation } from './presentation-patch.js';
import type { PresentationTarget } from './presentation-patch.js';

const awaitCard: PimoteSubagentPresentation = {
  kind: 'await',
  state: 'active',
  path: [],
  data: {
    operation: 'await',
    parameters: { agents: ['worker'] },
    result: { statuses: [{ path: ['worker'], state: 'running', output: 'Work' }] },
  },
};

describe('nextPresentation', () => {
  it('replaces the current card with a full value', () => {
    const replacement: PimoteSubagentPresentation = { ...awaitCard, state: 'complete' };
    expect(nextPresentation(awaitCard, { presentation: replacement })).toEqual(replacement);
  });

  it('clears the card when the update carries neither a value nor ops', () => {
    expect(nextPresentation(awaitCard, {})).toBeUndefined();
  });

  it('appends text and sets values at nested paths', () => {
    const next = nextPresentation(awaitCard, {
      ops: [
        { op: 'append', path: ['data', 'result', 'statuses', 0, 'output'], text: 'ing' },
        { op: 'set', path: ['data', 'result', 'statuses', 0, 'state'], value: 'held' },
        { op: 'set', path: ['state'], value: 'complete' },
      ],
    });
    expect(next).toMatchObject({ state: 'complete', data: { result: { statuses: [{ output: 'Working', state: 'held' }] } } });
  });

  it('appends an array element when a set addresses the index after the last one', () => {
    const next = nextPresentation(awaitCard, { ops: [{ op: 'set', path: ['data', 'result', 'statuses', 1], value: { path: ['scout'], state: 'idle' } }] });
    expect(next?.data).toMatchObject({ result: { statuses: [{ path: ['worker'] }, { path: ['scout'], state: 'idle' }] } });
  });

  it('applies ops on top of a full value in the same update', () => {
    const next = nextPresentation(undefined, { presentation: awaitCard, ops: [{ op: 'set', path: ['state'], value: 'aborted' }] });
    expect(next?.state).toBe('aborted');
  });

  it('leaves the input unchanged', () => {
    const before = JSON.stringify(awaitCard);
    nextPresentation(awaitCard, { ops: [{ op: 'append', path: ['data', 'result', 'statuses', 0, 'output'], text: '!' }] });
    expect(JSON.stringify(awaitCard)).toBe(before);
  });

  it.each([
    ['a missing intermediate value', { op: 'set', path: ['data', 'missing', 'value'], value: 1 }],
    ['an index past the end', { op: 'set', path: ['data', 'result', 'statuses', 3], value: {} }],
    ['an append to a value that is not text', { op: 'append', path: ['data', 'result', 'statuses'], text: 'x' }],
    ['an empty path', { op: 'set', path: [], value: {} }],
  ] as const)('rejects the whole update for %s', (_label, op) => {
    expect(nextPresentation(awaitCard, { ops: [{ op: 'set', path: ['state'], value: 'complete' }, op] })).toBeNull();
  });

  it('rejects ops for a call that has no card yet', () => {
    expect(nextPresentation(undefined, { ops: [{ op: 'set', path: ['state'], value: 'complete' }] })).toBeNull();
  });
});

describe('applyPresentationUpdate', () => {
  function target(messages: Array<PimoteAgentMessage>, streaming: PresentationTarget['streamingMessage'] = null): PresentationTarget {
    return { messages, streamingMessage: streaming };
  }

  it('prefers the streaming message over committed rows', () => {
    const transcript = target([{ role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'call', presentation: awaitCard }] }], {
      role: 'assistant',
      content: [{ type: 'tool_call', toolCallId: 'call' }],
    });
    expect(applyPresentationUpdate(transcript, { toolCallId: 'call', presentation: { ...awaitCard, state: 'complete' } })).toBe(true);
    expect(transcript.streamingMessage?.content[0]).toMatchObject({ presentation: { state: 'complete' } });
    expect(transcript.messages[0].content[0]).toMatchObject({ presentation: { state: 'active' } });
  });

  it('finds a committed call again after rows move', () => {
    const call: PimoteAgentMessage = { role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'call', presentation: awaitCard }] };
    const transcript = target([call]);
    applyPresentationUpdate(transcript, { toolCallId: 'call', ops: [{ op: 'set', path: ['state'], value: 'error' }] });
    transcript.messages = [{ role: 'user', content: [{ type: 'text', text: 'Earlier' }] }, ...transcript.messages];

    expect(applyPresentationUpdate(transcript, { toolCallId: 'call', ops: [{ op: 'set', path: ['state'], value: 'complete' }] })).toBe(true);
    expect(transcript.messages[1].content[0]).toMatchObject({ presentation: { state: 'complete' } });
  });

  it('reports an unknown call without changing the transcript', () => {
    const messages: Array<PimoteAgentMessage> = [{ role: 'assistant', content: [{ type: 'text', text: 'Hello' }] }];
    const transcript = target(messages);
    expect(applyPresentationUpdate(transcript, { toolCallId: 'missing', presentation: awaitCard })).toBe(false);
    expect(transcript.messages).toEqual(messages);
  });

  it('shares untouched subtrees in nextPresentation and preserves streamingMessage identity', () => {
    const next = nextPresentation(awaitCard, {
      ops: [{ op: 'append', path: ['data', 'result', 'statuses', 0, 'output'], text: '!' }],
    });
    expect(next?.data.parameters).toBe(awaitCard.data.parameters);
    expect(next?.path).toBe(awaitCard.path);

    const streaming = { role: 'assistant' as const, content: [{ type: 'tool_call' as const, toolCallId: 'call', presentation: awaitCard }] };
    const transcript = target([], streaming);
    expect(applyPresentationUpdate(transcript, { toolCallId: 'call', ops: [{ op: 'set', path: ['state'], value: 'complete' }] })).toBe(true);
    expect(transcript.streamingMessage).toBe(streaming);
    expect(transcript.streamingMessage?.content[0]).toMatchObject({ presentation: { state: 'complete' } });
  });
});
