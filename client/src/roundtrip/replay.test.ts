import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import type { FauxContentBlock } from '@earendil-works/pi-ai';
import type { PimoteSubagentPresentation } from '@pimote/shared';
import { SessionEventGate } from '../../../server/src/session-resync.js';
import { SEND_TOOL } from './fixture.js';
import { createChildViews, createFixtureSession, createRoundTrip, deliver, drive, expectChildConverged, flushCoalescing, toolCallCard, until } from './harness.js';
import type { RoundTrip } from './harness.js';

const SESSION_OPTIONS = { tokensPerSecond: 100, keepRecentTokens: 20 };

function toolUse(...content: Array<FauxContentBlock>) {
  return fauxAssistantMessage(content, { stopReason: 'toolUse' });
}

function sendCall(id: string, to: string, message: string) {
  return fauxToolCall(SEND_TOOL, { to, message }, { id });
}

function sendData(presentation: PimoteSubagentPresentation | null | undefined) {
  if (presentation?.data.operation !== 'send') {
    throw new Error('expected a send card');
  }
  return presentation.data;
}

describe('subagent presentation replay', () => {
  let trip: RoundTrip;
  const cleanups: Array<() => Promise<void>> = [];

  const card = (toolCallId: string) => toolCallCard(trip.view(trip.live), toolCallId)?.presentation;

  async function startedCall(toolCallId: string) {
    await until(() => trip.fixture.call(toolCallId) !== undefined, `${toolCallId} to execute`);
    const call = trip.fixture.call(toolCallId);
    if (!call) {
      throw new Error(`${toolCallId} did not start`);
    }
    return call;
  }

  async function childViews() {
    const child = await createFixtureSession(trip.fixture, SESSION_OPTIONS);
    cleanups.push(child.dispose);
    const views = await createChildViews(trip, child.session, ['worker']);
    cleanups.push(views.dispose);
    return { child, views };
  }

  beforeEach(async () => {
    trip = await createRoundTrip(SESSION_OPTIONS);
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    await trip.dispose();
  });

  it('replays the final card to a client that missed the end of a call', async () => {
    trip.root.faux.setResponses([toolUse(sendCall('miss', 'worker', 'Answer.')), fauxAssistantMessage('Done.')]);
    await trip.prompt('Send.');
    const call = await startedCall('miss');
    call.progress({ phase: 'responding', response: 'Partial ' });
    await flushCoalescing();
    const client = trip.freshRegistry();
    const cursor = trip.surface.currentCursor;
    expect(sendData(toolCallCard(trip.view(client), 'miss')?.presentation).result.response).toBe('Partial ');
    call.complete('Partial answer.');
    await trip.idle();

    const gate = new SessionEventGate((event) => deliver(client, event));
    expect(gate.synchronize(trip.surface, 'reconnect', cursor).mode).toBe('incremental_replay');
    expect(toolCallCard(trip.view(client), 'miss')?.presentation).toEqual(card('miss'));
    expect(card('miss')?.state).toBe('complete');
  });

  it('answers a snapshot at the current cursor while patches can still arrive', async () => {
    trip.root.faux.setResponses([toolUse(sendCall('same', 'worker', 'Answer.')), fauxAssistantMessage('Done.')]);
    await trip.prompt('Send.');
    const call = await startedCall('same');
    call.progress({ phase: 'responding', response: 'a' });
    await flushCoalescing();
    const stale = trip.freshRegistry();
    const cursor = trip.surface.currentCursor;
    call.progress({ phase: 'responding', response: 'ab' });
    await until(() => trip.surface.currentCursor > cursor, 'native progress event');
    const sameCursor = trip.surface.currentCursor;
    // A client can see the native progress frame without its later patch.
    await flushCoalescing();
    expect(trip.surface.currentCursor).toBe(sameCursor);

    const gate = new SessionEventGate((event) => deliver(stale, event));
    expect(gate.synchronize(trip.surface, 'same-cursor', sameCursor).mode).not.toBe('incremental_replay');
    const unsubscribe = trip.surface.subscribe((event) => gate.send(event));
    call.progress({ phase: 'responding', response: 'abc' });
    await flushCoalescing();
    expect(sendData(toolCallCard(trip.view(stale), 'same')?.presentation).result.response).toBe('abc');
    unsubscribe();
    call.complete('abc');
    await trip.idle();
  });

  it('accepts a child snapshot at the cursor its restore frames announced', async () => {
    const { child, views } = await childViews();
    const opened = await views.open(trip.live);
    await views.disconnect(trip.live);
    child.faux.setResponses([toolUse(sendCall('child-miss', 'worker', 'Answer.')), fauxAssistantMessage('Done.')]);
    const prompting = child.session.prompt('Send.');
    const call = await startedCall('child-miss');
    call.progress({ phase: 'responding', response: 'Partial' });
    await flushCoalescing();

    const reconnected = await views.open(trip.live, opened.viewCursor);
    expect(reconnected.mode).toBe('snapshot');
    expect(sendData(toolCallCard(views.view(trip.live), 'child-miss')?.presentation).result.response).toBe('Partial');
    call.complete('Partial answer.');
    await drive(prompting, 'child settle');
    await expectChildConverged(trip, views, [trip.live]);
  });

  it('settles a late-view card when its result row arrives after another tool finishes', async () => {
    const { child, views } = await childViews();
    child.faux.setResponses([toolUse(sendCall('fast', 'alpha', 'First?'), sendCall('slow', 'beta', 'Second?')), fauxAssistantMessage('Done.')]);
    const prompting = child.session.prompt('Send twice.');
    const fast = await startedCall('fast');
    const slow = await startedCall('slow');
    fast.complete('First done.');
    await until(() => !child.session.state.pendingToolCalls.has('fast') && child.session.state.pendingToolCalls.has('slow'), 'fast end before the results commit');
    await views.open(trip.live);
    expect(toolCallCard(views.view(trip.live), 'fast')?.presentation?.state).toBe('active');
    slow.fail('No second answer.');
    await drive(prompting, 'parallel tool calls to finish');

    await expectChildConverged(trip, views, [trip.live]);
    expect(sendData(toolCallCard(views.view(trip.live), 'fast')?.presentation).result.response).toBe('First done.');
    expect(sendData(toolCallCard(views.view(trip.live), 'slow')?.presentation).parameters.message).toBe('Second?');
  });

  it('replaces a live child transcript after manual compaction', async () => {
    const { child, views } = await childViews();
    await views.open(trip.live);
    child.faux.setResponses([toolUse(sendCall('old-child-card', 'worker', 'Report.')), fauxAssistantMessage('Done.')]);
    const prompting = child.session.prompt('First long turn.');
    (await startedCall('old-child-card')).complete('Tokens '.repeat(80));
    await drive(prompting, 'child first turn');
    expect(toolCallCard(views.view(trip.live), 'old-child-card')?.presentation?.state).toBe('complete');
    child.faux.setResponses([fauxAssistantMessage('Next turn content')]);
    await drive(child.session.prompt('Start a second turn so the first one can compact.'), 'child second turn');
    child.faux.setResponses([fauxAssistantMessage('Summarized.')]);
    await drive(child.session.compact(), 'child compaction');

    await expectChildConverged(trip, views, [trip.live]);
    expect(toolCallCard(views.view(trip.live), 'old-child-card')).toBeUndefined();
    expect(views.view(trip.live).messages[0]?.role).toBe('compactionSummary');
  });
});
