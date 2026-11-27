import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import type { FauxContentBlock } from '@earendil-works/pi-ai';
import type { PimoteSubagentPresentation } from '@pimote/shared';
import { EXPLODE_TARGET, NATIVE_TOOL, SEND_TOOL, SUBAGENTS_TYPE, sendSubagentsMessage } from './fixture.js';
import type { FixtureCall } from './fixture.js';
import {
  cards,
  createChildViews,
  createFixtureSession,
  createRoundTrip,
  drive,
  expectChildConverged,
  expectConverged,
  expectEntryIdsMatch,
  flushCoalescing,
  toolCallCard,
  until,
} from './harness.js';
import type { RoundTrip } from './harness.js';

/** Streams four characters every 10 ms of fake time, so tests can stop mid-message. */
const TOKENS_PER_SECOND = 100;
/** A compaction keeps exactly the last turn of the compaction scenario. */
const KEEP_RECENT_TOKENS = 20;

function toolUse(...content: Array<FauxContentBlock>) {
  return fauxAssistantMessage(content, { stopReason: 'toolUse' });
}

function sendCall(id: string, to: string, message: string) {
  return fauxToolCall(SEND_TOOL, { to, message }, { id });
}

function sendData(presentation: PimoteSubagentPresentation | null | undefined) {
  if (!presentation || presentation.data.operation !== 'send') {
    throw new Error('expected a send card');
  }
  return presentation.data;
}

describe('subagent presentation round trip', () => {
  let trip: RoundTrip;
  const cleanups: Array<() => Promise<void>> = [];

  const card = (toolCallId: string) => toolCallCard(trip.view(trip.live), toolCallId)?.presentation ?? null;

  async function startedCall(toolCallId: string): Promise<FixtureCall> {
    await until(() => trip.fixture.call(toolCallId) !== undefined, `${toolCallId} to execute`);
    const call = trip.fixture.call(toolCallId);
    if (!call) {
      throw new Error(`${toolCallId} did not start`);
    }
    return call;
  }

  beforeEach(async () => {
    trip = await createRoundTrip({ tokensPerSecond: TOKENS_PER_SECOND, keepRecentTokens: KEEP_RECENT_TOKENS });
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    await trip.dispose();
    vi.restoreAllMocks();
  });

  it('shows a card while the arguments still stream', async () => {
    const message = 'Please check the build output and report the failing tests back to me.';
    trip.root.faux.setResponses([toolUse(sendCall('stream-send', 'worker', message)), fauxAssistantMessage('Done.')]);

    await trip.prompt('Ask the worker.');
    await until(() => card('stream-send') !== null, 'the first card');

    const early = sendData(card('stream-send'));
    expect(early.parameters.message.length).toBeLessThan(message.length);
    expect(message.startsWith(early.parameters.message)).toBe(true);
    expect(trip.fixture.call('stream-send')).toBeUndefined();
    expectConverged(trip, { settled: false });

    const call = await startedCall('stream-send');
    expect(sendData(card('stream-send')).parameters.message).toBe(message);
    call.progress({ phase: 'responding', response: 'Two tests ' });
    await flushCoalescing();
    expect(sendData(card('stream-send')).result).toEqual({ phase: 'responding', response: 'Two tests ' });
    expectConverged(trip);

    call.progress({ phase: 'responding', response: 'Two tests fail.' });
    call.complete('Two tests fail.');
    await trip.idle();

    expect(card('stream-send')).toMatchObject({ state: 'complete', data: { result: { phase: 'complete', response: 'Two tests fail.' } } });
    expectConverged(trip);
  });

  it('presents one parallel call and leaves the other native', async () => {
    trip.root.faux.setResponses([
      toolUse(sendCall('par-send', 'worker', 'Run the tests.'), fauxToolCall(NATIVE_TOOL, { value: 'x' }, { id: 'par-native' })),
      fauxAssistantMessage('Both finished.'),
    ]);

    await trip.prompt('Do both.');
    const call = await startedCall('par-send');
    call.progress({ phase: 'waiting', response: '' });
    await flushCoalescing();

    expect(toolCallCard(trip.view(trip.live), 'par-native')).toEqual({ toolName: NATIVE_TOOL, presentation: null });
    expect(card('par-send')).toMatchObject({ state: 'active', data: { result: { phase: 'waiting' } } });
    expectConverged(trip);

    call.complete('Tests pass.');
    await trip.idle();

    expect(toolCallCard(trip.view(trip.live), 'par-native')).toEqual({ toolName: NATIVE_TOOL, presentation: null });
    expect(card('par-send')).toMatchObject({ state: 'complete' });
    expectConverged(trip);
  });

  it('keeps text before and after a call around its card', async () => {
    trip.root.faux.setResponses([
      toolUse(fauxText('Before the call.'), sendCall('mid-send', 'worker', 'Status?'), fauxText('After the call.')),
      fauxAssistantMessage('Wrapped up.'),
    ]);

    await trip.prompt('Check status.');
    const call = await startedCall('mid-send');
    call.progress({ phase: 'responding', response: 'All good' });
    await flushCoalescing();
    expectConverged(trip);

    call.complete('All good.');
    await trip.idle();

    const row = trip.view(trip.live).messages.find((message) => message.content.some((block) => block.toolCallId === 'mid-send'));
    expect(row?.content.map((block) => block.type)).toEqual(['text', 'tool_call', 'text']);
    expect(row?.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))).toEqual(['Before the call.', 'After the call.']);
    expect(card('mid-send')).toMatchObject({ state: 'complete' });
    expectConverged(trip);
  });

  it('converges after a client reconnects mid-call', async () => {
    trip.root.faux.setResponses([toolUse(sendCall('re-send', 'worker', 'Summarize the log.')), fauxAssistantMessage('Summary delivered.')]);

    await trip.prompt('Summarize.');
    const call = await startedCall('re-send');
    call.progress({ phase: 'responding', response: 'The log ' });
    await flushCoalescing();

    const late = trip.connect();
    expect(cards(trip.view(late))).toEqual(cards(trip.view(trip.live)));
    expect(sendData(toolCallCard(trip.view(late), 're-send')?.presentation).result).toEqual({ phase: 'responding', response: 'The log ' });

    call.progress({ phase: 'responding', response: 'The log shows ' });
    await flushCoalescing();
    expectConverged(trip, { registries: [trip.live, late] });

    call.progress({ phase: 'responding', response: 'The log shows one warning.' });
    call.complete('The log shows one warning.');
    await trip.idle();

    expectConverged(trip, { registries: [trip.live, late] });
    expect(card('re-send')).toMatchObject({ state: 'complete', data: { result: { response: 'The log shows one warning.' } } });
  });

  it('follows tree navigation', async () => {
    const turn = async (id: string, reply: string) => {
      trip.root.faux.setResponses([toolUse(sendCall(id, 'worker', `Task ${id}`)), fauxAssistantMessage(reply)]);
      await trip.prompt(`Run ${id}.`);
      (await startedCall(id)).complete(`Result ${id}`);
      await trip.idle();
    };
    await turn('nav-1', 'First done.');
    await turn('nav-2', 'Second done.');
    expectConverged(trip);

    const target = trip.root.session.sessionManager
      .getBranch()
      .find((entry) => entry.type === 'message' && entry.message.role === 'assistant' && JSON.stringify(entry.message.content).includes('First done.'));
    if (!target) {
      throw new Error('the first reply is not on the branch');
    }
    await trip.navigate(target.id);

    expect(Object.keys(cards(trip.view(trip.live)).toolCalls)).toEqual(['nav-1']);
    expectConverged(trip);

    await turn('nav-3', 'Third done.');
    expect(Object.keys(cards(trip.view(trip.live)).toolCalls)).toEqual(['nav-1', 'nav-3']);
    expect(card('nav-3')).toMatchObject({ state: 'complete' });
    expectConverged(trip);
  });

  it('converges across a compaction', async () => {
    const turn = async (id: string, reply: string) => {
      trip.root.faux.setResponses([toolUse(sendCall(id, 'worker', `Task ${id}`)), fauxAssistantMessage(reply)]);
      await trip.prompt(`Run ${id}.`);
      (await startedCall(id)).complete(`Result ${id}`);
      await trip.idle();
    };
    await turn('cmp-1', 'First done.');
    await turn('cmp-2', 'Second done.');

    trip.root.faux.setResponses([fauxAssistantMessage('Summary: the worker ran two tasks.'), fauxAssistantMessage('Summary: the turn prefix.')]);
    await trip.compact();
    trip.root.faux.setResponses([]);

    expect(trip.view(trip.live).messages.some((message) => message.role === 'compactionSummary')).toBe(true);
    expect(Object.keys(cards(trip.view(trip.live)).toolCalls)).toEqual(['cmp-2']);
    expect(card('cmp-2')).toMatchObject({ state: 'complete' });
    expectConverged(trip);

    await turn('cmp-3', 'Third done.');
    expect(Object.keys(cards(trip.view(trip.live)).toolCalls)).toEqual(['cmp-2', 'cmp-3']);
    expect(card('cmp-3')).toMatchObject({ state: 'complete' });
    expectConverged(trip);
  });

  it('settles every card when the run is aborted mid-call', async () => {
    trip.root.faux.setResponses([toolUse(sendCall('abort-send', 'worker', 'Long task.'))]);

    await trip.prompt('Start a long task.');
    const call = await startedCall('abort-send');
    call.progress({ phase: 'responding', response: 'Working' });
    await flushCoalescing();
    expect(card('abort-send')).toMatchObject({ state: 'active' });

    await trip.abort();

    expect(card('abort-send')?.state).not.toBe('active');
    expectConverged(trip);
  });

  it('presents a call whose arguments fail validation', async () => {
    trip.root.faux.setResponses([toolUse(fauxToolCall(SEND_TOOL, { to: 42 }, { id: 'bad-send' })), fauxAssistantMessage('Recovered.')]);

    await trip.prompt('Send something.');
    await trip.idle();

    expect(trip.fixture.call('bad-send')).toBeUndefined();
    expect(card('bad-send')).toMatchObject({ state: 'error' });
    expectConverged(trip);
  });

  it('renders natively when a presenter throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    trip.root.faux.setResponses([toolUse(sendCall('boom-send', EXPLODE_TARGET, 'Boom.')), fauxAssistantMessage('Survived.')]);

    await trip.prompt('Trigger the failure.');
    const call = await startedCall('boom-send');
    call.progress({ phase: 'responding', response: 'Still running' });
    await flushCoalescing();
    expect(toolCallCard(trip.view(trip.live), 'boom-send')).toEqual({ toolName: SEND_TOOL, presentation: null });
    expectConverged(trip);

    call.complete('Done.');
    await trip.idle();

    expect(toolCallCard(trip.view(trip.live), 'boom-send')).toEqual({ toolName: SEND_TOOL, presentation: null });
    expectConverged(trip);
  });

  it('seeds a late child view from running progress', async () => {
    const child = await drive(createFixtureSession(trip.fixture, { tokensPerSecond: TOKENS_PER_SECOND }), 'the child session');
    cleanups.push(child.dispose);
    const views = await createChildViews(trip, child.session, ['worker']);
    cleanups.push(views.dispose);
    child.faux.setResponses([toolUse(sendCall('child-send', 'parent', 'Need input.')), fauxAssistantMessage('Child done.')]);

    const run = child.session.prompt('Do the work.');
    const call = await startedCall('child-send');
    call.progress({ phase: 'responding', response: 'Partial answer' });

    await views.open(trip.live);

    const seeded = toolCallCard(views.view(trip.live), 'child-send')?.presentation;
    expect(seeded).toMatchObject({ state: 'active', path: ['worker'], data: { result: { phase: 'responding', response: 'Partial answer' } } });
    await expectChildConverged(trip, views, [trip.live]);

    call.progress({ phase: 'responding', response: 'Partial answer, then more' });
    await flushCoalescing();
    expect(sendData(toolCallCard(views.view(trip.live), 'child-send')?.presentation).result).toEqual({ phase: 'responding', response: 'Partial answer, then more' });
    await expectChildConverged(trip, views, [trip.live]);

    call.complete('Full answer.');
    await drive(run, 'the child run');
    await flushCoalescing();

    expect(toolCallCard(views.view(trip.live), 'child-send')?.presentation).toMatchObject({ state: 'complete', data: { result: { response: 'Full answer.' } } });
    await expectChildConverged(trip, views, [trip.live]);
  });

  it('gives every live row the entry id the server holds', async () => {
    trip.root.faux.setResponses([
      toolUse(fauxText('Working.'), sendCall('h1-send', 'worker', 'Check.'), fauxToolCall(NATIVE_TOOL, { value: 'v' }, { id: 'h1-native' })),
      fauxAssistantMessage('All done.'),
    ]);

    await trip.prompt('Go.');
    const call = await startedCall('h1-send');
    sendSubagentsMessage(trip.root.api, { received: [{ from: ['worker'], message: 'Ping.' }] }, { deliverAs: 'steer' });
    call.complete('Checked.');
    await trip.idle();

    expectEntryIdsMatch(trip);

    const received = cards(trip.view(trip.live)).customRows.find((row) => row.customType === SUBAGENTS_TYPE);
    expect(received?.presentations).toEqual([
      expect.objectContaining({ kind: 'message_received', data: expect.objectContaining({ parameters: expect.objectContaining({ message: 'Ping.' }) }) }),
    ]);
    expectConverged(trip);
  });

  it('gives every live row the entry id the server holds after an abort', async () => {
    trip.root.faux.setResponses([toolUse(sendCall('h1-abort-send', 'worker', 'Long task.'))]);

    await trip.prompt('Start a long task.');
    const call = await startedCall('h1-abort-send');
    call.progress({ phase: 'responding', response: 'Working' });
    await trip.abort();

    expectEntryIdsMatch(trip);
  });
});
