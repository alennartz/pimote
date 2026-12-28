import { describe, it, expect } from 'vitest';
import { reduceStreaming, currentStreamingSpeakId } from './streaming.js';
import type { MessageStreamState } from '../state.js';

const fresh = (): MessageStreamState => ({ blocks: new Map(), interrupted: false });

describe('streaming reducer — post-interrupt suppression (gap 1)', () => {
  const speakEnd = { type: 'sdk:toolcall_end' as const, contentIndex: 0, toolCall: { id: 's1', name: 'speak', arguments: { text: 'Hello' } } };

  it('a no-prior-block speak end normally emits token+end', () => {
    const { frames } = reduceStreaming(fresh(), speakEnd);
    expect(frames.map((f) => f.type)).toEqual(['token', 'end']);
  });

  it('once interrupted, the same speak end emits nothing', () => {
    const { frames } = reduceStreaming({ blocks: new Map(), interrupted: 'until_input' }, speakEnd);
    expect(frames).toEqual([]);
  });

  it('ws:incoming abort latches interrupted', () => {
    const { next } = reduceStreaming(fresh(), { type: 'ws:incoming', frame: { type: 'abort', abort_id: 7, reason: 'barge_in' } });
    expect(reduceStreaming(next, speakEnd).frames).toEqual([]);
  });

  it('a new assistant message stays silent until the voice steer reaches the agent', () => {
    const { next } = reduceStreaming({ blocks: new Map(), interrupted: 'until_input' }, { type: 'sdk:message_start', message: { role: 'assistant', content: [] } as never });
    expect(reduceStreaming(next, speakEnd).frames).toEqual([]);
    const delivered = reduceStreaming(next, { type: 'sdk:voice_input_delivered' });
    expect(reduceStreaming(delivered.next, speakEnd).frames.map((frame) => frame.type)).toEqual(['token', 'end']);
  });

  it('releases a spoken reply without an id, but not again for a silent run', () => {
    const spoken = reduceStreaming(fresh(), { ...speakEnd, toolCall: { name: 'speak', arguments: { text: 'Hello' } } });
    const settled = reduceStreaming(spoken.next, { type: 'sdk:agent_settled' });
    expect(settled.frames).toEqual([{ type: 'floor_released' }]);
    expect(reduceStreaming(settled.next, { type: 'sdk:agent_settled' }).frames).toEqual([]);
  });

  it('discards a pending floor release on interruption', () => {
    const spoken = reduceStreaming(fresh(), speakEnd);
    const interrupted = reduceStreaming(spoken.next, { type: 'ws:incoming', frame: { type: 'abort', abort_id: 7, reason: 'barge_in' } });
    expect(reduceStreaming(interrupted.next, { type: 'sdk:agent_settled' }).frames).toEqual([]);
  });

  it('once interrupted, agent_end suppresses the error frame', () => {
    const { frames } = reduceStreaming({ blocks: new Map(), interrupted: 'until_input' }, { type: 'sdk:agent_end', error: 'boom' });
    expect(frames).toEqual([]);
  });
});

describe('currentStreamingSpeakId', () => {
  it('returns null when no speak is mid-stream', () => {
    expect(currentStreamingSpeakId(fresh())).toBeNull();
  });
});
