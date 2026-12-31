import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PimoteEvent, PimoteResponse, RotationRow, RotationSnapshot } from '@pimote/shared';
import { submitManagerMessage } from '../manager-composer.js';
import { connection } from './connection.svelte.js';
import { sessionRegistry, switchToSession } from './session-registry.svelte.js';
import { rotation } from './rotation.svelte.js';
import '../nav.js';

const browser = vi.hoisted(() => ({
  page: { route: { id: '/' }, params: { sessionId: undefined as string | undefined } },
  goto: vi.fn(),
  listeners: new Set<(event: PimoteEvent) => void>(),
}));
vi.mock('$app/navigation', () => ({ goto: browser.goto }));
vi.mock('$app/state', () => ({ page: browser.page, navigating: { to: null } }));
vi.mock(import('./connection.svelte.js'), async (importOriginal) => {
  const actual = await importOriginal();
  vi.spyOn(actual.connection, 'onEvent').mockImplementation((listener) => {
    browser.listeners.add(listener);
    return () => browser.listeners.delete(listener);
  });
  return actual;
});

function row(sessionId: string, phase: RotationRow['phase'], since = 1): RotationRow {
  return { sessionId, phase, since, revision: '1', workspacePath: `/work/${sessionId}` };
}

function emit(event: PimoteEvent) {
  for (const listener of browser.listeners) {
    listener(event);
  }
}

const dispatch = { type: 'rotation_advance', reason: 'dispatch', sourceId: 'a' } as const;
function submitHere() {
  connection.onSubmission?.('a', Promise.resolve({ id: 'submitted', success: true }));
}

function dispatchHere() {
  submitHere();
  emit(dispatch);
}

const settle = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
let snapshot: RotationSnapshot;
const send = vi.spyOn(connection, 'send');

beforeEach(async () => {
  vi.stubGlobal('document', { querySelector: vi.fn(() => null) });
  connection.ready = true;
  snapshot = { autoAdvance: true, delaySeconds: 0, rows: [row('a', 'working')], tasks: [], archives: [] };
  send.mockImplementation(async (command) => ({ id: 'ok', success: true, data: command.type === 'get_rotation' ? snapshot : undefined }));
  browser.goto.mockImplementation((url: string) => {
    rotation.launching = false;
    const id = url.split('/')[2];
    browser.page.route.id = id ? '/sessions/[sessionId]' : url;
    browser.page.params.sessionId = id;
    if (id) {
      sessionRegistry.adoptRouteView(id);
    }
    if (url === '/') {
      sessionRegistry.adoptHomeRoute();
    }
    if (url === '/sessions') {
      rotation.adoptIdleRoute();
    }
  });
  for (const id of ['a', 'c', 'b', 'd']) {
    sessionRegistry.addSession(id, `/work/${id}`, id);
  }
  rotation.select('a');
  await rotation.refresh();
  send.mockClear();
  browser.goto.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessionRegistry.adoptHomeRoute();
  for (const session of sessionRegistry.activeSessions) {
    sessionRegistry.removeSessionQuietly(session.sessionId);
  }
  rotation.dismissError();
});

describe('personal session rotation', () => {
  it('requests cleanup only after an empty draft has been left alone for the full delay', async () => {
    vi.useFakeTimers();
    snapshot.rows = [row('a', 'draft'), row('b', 'draft'), { ...row('c', 'draft'), park: { kind: 'manual' } }, row('d', 'draft')];
    sessionRegistry.sessions.b.draftText = 'unfinished';
    sessionRegistry.sessions.d.bashExecutions.cmd = { id: 'cmd', command: 'sleep 1', excludeFromContext: true, status: 'running', output: '' };
    await rotation.refresh();
    const check = () => rotation.checkUnusedDrafts();
    const requests = () => send.mock.calls.flatMap(([command]) => (command.type === 'expire_draft' ? [command.sessionId] : []));
    check();
    vi.advanceTimersByTime(5 * 60_000);
    check();
    expect(requests()).toEqual([]);
    sessionRegistry.sessions.d.bashExecutions.cmd.status = 'complete';
    check();
    vi.advanceTimersByTime(4 * 60_000);
    check();
    expect(requests()).toEqual([]);
    vi.advanceTimersByTime(60_000);
    check();
    expect(requests()).toEqual(['d']);
    expect(sessionRegistry.sessions.d).toBeDefined();
  });

  it.each(['switch', 'home', 'back', 'overview'] as const)('releases the lock only when leaving via %s', async (destination) => {
    snapshot.rows = [{ ...row('a', 'working'), locked: true }];
    await rotation.refresh();
    const release = { type: 'rotation_action', action: { op: 'lock', sessionId: 'a', locked: false, leaving: true } };
    rotation.select('a');
    expect(send).not.toHaveBeenCalledWith(release);
    if (destination === 'switch') {
      rotation.select('b');
    }
    if (destination === 'home') {
      sessionRegistry.goHome();
    }
    if (destination === 'back') {
      sessionRegistry.adoptRouteView('c');
    }
    if (destination === 'overview') {
      rotation.openOverview();
    }
    expect(send).toHaveBeenCalledWith(release);
    await settle();
  });

  it('releases a lock even when leaving before its snapshot arrives', async () => {
    const locking = rotation.act({ op: 'lock', sessionId: 'a', locked: true });
    rotation.select('b');
    await locking;
    expect(send).toHaveBeenCalledWith({ type: 'rotation_action', action: { op: 'lock', sessionId: 'a', locked: false, leaving: true } });
  });

  it.each(['before sending', 'during the countdown'])('returns to Live when other sessions close %s', async (when) => {
    vi.useFakeTimers();
    snapshot = { ...snapshot, delaySeconds: 3, rows: [row('a', 'working'), row('b', 'draft')] };
    await rotation.refresh();
    if (when === 'during the countdown') {
      dispatchHere();
      await vi.advanceTimersByTimeAsync(1000);
      expect(rotation.countingDown).toBe(true);
    }
    for (const id of ['b', 'c', 'd']) {
      sessionRegistry.removeSessionQuietly(id);
    }
    if (when === 'before sending') {
      dispatchHere();
      expect(rotation.countingDown).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(3000);
    expect(rotation.idle).toBe(true);
    snapshot.rows = [row('a', 'working')];
    await rotation.refresh();
    expect(sessionRegistry.viewedSessionId).toBeNull();
    expect(rotation.idle).toBe(true);
  });

  it('switches immediately by default', async () => {
    snapshot = { ...snapshot, delaySeconds: undefined, rows: [row('a', 'working'), row('b', 'waiting')] };
    await rotation.refresh();
    dispatchHere();
    await settle();
    expect(rotation.countingDown).toBe(false);
    expect(sessionRegistry.viewedSessionId).toBe('b');
  });

  it('rechecks the destination after a configured countdown', async () => {
    vi.useFakeTimers();
    snapshot = { ...snapshot, delaySeconds: 3, rows: [row('a', 'working'), row('b', 'working')] };
    await rotation.refresh();
    dispatchHere();
    await vi.advanceTimersByTimeAsync(2999);
    expect(rotation.countingDown).toBe(true);
    expect(sessionRegistry.viewedSessionId).toBe('a');
    snapshot.rows.unshift(row('c', 'waiting'));
    await vi.advanceTimersByTimeAsync(1);
    expect(sessionRegistry.viewedSessionId).toBe('c');
    expect(sessionRegistry.automaticVisit).toBe(sessionRegistry.viewVersion);
  });

  it.each(['waiting', 'done', 'lock'] as const)('stays here when the countdown is interrupted by %s', async (reason) => {
    vi.useFakeTimers();
    snapshot = { ...snapshot, delaySeconds: 5, rows: [row('c', 'waiting'), row('a', 'working')] };
    await rotation.refresh();
    dispatchHere();
    await vi.advanceTimersByTimeAsync(4000);
    expect(rotation.countingDown).toBe(true);
    if (reason === 'lock') {
      await rotation.act({ op: 'lock', sessionId: 'a', locked: true });
    } else {
      snapshot = { ...snapshot, rows: [row('c', 'waiting'), row('a', reason)] };
      emit({ type: 'rotation_changed' });
    }
    await vi.advanceTimersByTimeAsync(2000);
    expect(sessionRegistry.viewedSessionId).toBe('a');
    expect(rotation.countingDown).toBe(false);
  });

  it('leaves the reader alone until dispatch, then takes the first open, unparked item in queue order, not chip order', async () => {
    snapshot.rows = [row('detached', 'done'), { ...row('d', 'done'), park: { kind: 'manual' } }, row('b', 'done', 20), row('c', 'waiting'), row('a', 'working')];
    emit({ type: 'rotation_changed' });
    await settle();
    expect(rotation.snapshot.rows).toHaveLength(5);
    expect(browser.goto).not.toHaveBeenCalled();
    dispatchHere();
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('b');
    expect(send).toHaveBeenCalledWith({ type: 'view_session', sessionId: 'b', workspacePath: '/work/b', automatic: true });
  });

  it('skips existing work on manual overview and opens newly ready work immediately', async () => {
    snapshot = { ...snapshot, delaySeconds: 2, rows: [row('b', 'waiting'), row('a', 'working')] };
    await rotation.refresh();
    rotation.openOverview();
    await settle();
    expect(rotation.idle).toBe(true);
    snapshot.rows.push(row('c', 'done'));
    await rotation.refresh();
    expect(sessionRegistry.viewedSessionId).toBe('c');
    expect(rotation.countingDown).toBe(false);
  });

  it('waits after sending but leaves Live immediately when a session becomes ready', async () => {
    vi.useFakeTimers();
    snapshot = { ...snapshot, delaySeconds: 3 };
    await rotation.refresh();
    dispatchHere();
    await vi.advanceTimersByTimeAsync(3000);
    expect(rotation.idle).toBe(true);
    snapshot.rows.unshift(row('b', 'waiting'));
    await rotation.refresh();
    expect(sessionRegistry.viewedSessionId).toBe('b');
    expect(rotation.countingDown).toBe(false);
  });

  it('opens the oldest unparked draft before Live, but only after Done', async () => {
    snapshot.rows.push({ ...row('d', 'draft'), park: { kind: 'manual' } }, row('b', 'draft', 2));
    snapshot.rows.unshift(row('c', 'done'));
    dispatchHere();
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('c');
    rotation.select('a');
    snapshot.rows.shift();
    snapshot.rows.push(row('c', 'draft', 3));
    dispatchHere();
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('b');
  });

  it('shows Live for the sending session even if every other session is parked or detached', async () => {
    snapshot.rows.push({ ...row('b', 'draft'), park: { kind: 'manual' } }, row('detached', 'working'));
    dispatchHere();
    await settle();
    expect(rotation.idle).toBe(true);
  });

  it('lands on caught up, not Home, and wakes up for Done when work arrives', async () => {
    snapshot.rows.push(row('b', 'working'));
    dispatchHere();
    await settle();
    expect(sessionRegistry.viewedSessionId).toBeNull();
    expect(browser.page.route.id).toBe('/sessions');
    expect(rotation.idle).toBe(true);
    snapshot.rows = [row('c', 'done'), row('a', 'working')];
    emit({ type: 'rotation_changed' });
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('c');
    expect(rotation.idle).toBe(false);
  });

  it('does not follow an automatic selection on another device or echo it on a later profile refresh', () => {
    const facts = { selectedSessionId: 'b', orderVersion: 3, order: ['a', 'c', 'b'] };
    connection.onUserSessionFacts?.({ ...facts, automatic: true });
    connection.onUserSessionFacts?.(facts);
    expect(sessionRegistry.viewedSessionId).toBe('a');
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'view_session' }));
    connection.onUserSessionFacts?.({ ...facts, selectedSessionId: 'c' });
    expect(sessionRegistry.viewedSessionId).toBe('c');
  });

  it.each([
    { destination: 'the next waiting session', next: 'b' },
    { destination: 'Live', next: null },
  ])('advances from a Home Manager send to $destination', async ({ next }) => {
    sessionRegistry.goHome();
    if (next) {
      snapshot.rows.unshift(row(next, 'waiting'));
    }

    await submitManagerMessage(
      { viewed: undefined, viewedIsManager: false, managerRoot: '/work/a', text: 'Check release notes' },
      {
        openManagerSession: async () => {
          switchToSession('a');
          return { success: true, sessionId: 'a' };
        },
        sendMessage: async () => {
          submitHere();
          return true;
        },
        switchToSession,
      },
    );
    emit(dispatch);
    await settle();

    expect(sessionRegistry.viewedSessionId).toBe(next);
    expect(rotation.idle).toBe(next === null);
  });

  it('advances the matching conversation tab on feedback dispatch, not a different session', async () => {
    snapshot.rows.unshift(row('b', 'waiting'));
    const stop = rotation.listenForFeedback();
    try {
      await expect(
        rotation.submitFeedback(rotation.feedbackTab, 'a', async () => {
          throw new Error('Feedback rejected');
        }),
      ).rejects.toThrow('Feedback rejected');
      await rotation.submitFeedback(rotation.feedbackTab, 'b', async () => emit({ ...dispatch, sourceId: 'b' }));
      emit(dispatch);
      await settle();
      expect(sessionRegistry.viewedSessionId).toBe('a');

      await rotation.submitFeedback(rotation.feedbackTab, 'a', async () => emit(dispatch));
      await settle();
      expect(sessionRegistry.viewedSessionId).toBe('b');
    } finally {
      stop?.();
    }
  });

  it('only follows receipts submitted by this tab on this visit, including a delayed shared kickoff', async () => {
    snapshot.rows.unshift(row('b', 'waiting'));
    emit(dispatch);
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('a');
    submitHere();
    rotation.select('b');
    rotation.select('a');
    emit(dispatch);
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('a');
    connection.onSubmission?.('a', Promise.resolve({ id: 'rejected', success: false }));
    await settle();
    emit(dispatch);
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('a');
    dispatchHere();
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('b');
  });

  it('resumes a blocked idle wake after dialog dismissal without another queue event', async () => {
    const dismiss = vi.fn();
    vi.stubGlobal(
      'MutationObserver',
      class {
        constructor(callback: () => void) {
          dismiss.mockImplementation(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    snapshot.rows.push(row('c', 'working'));
    dispatchHere();
    await settle();
    expect(rotation.idle).toBe(true);
    vi.mocked(document.querySelector).mockReturnValue({ role: 'dialog' } as Element);
    snapshot.rows.unshift(row('b', 'waiting'));
    emit({ type: 'rotation_changed' });
    await settle();
    expect(rotation.idle).toBe(true);
    vi.mocked(document.querySelector).mockReturnValue(null);
    dismiss();
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('b');
  });

  it('does not act on a stale advance if the user navigated away and back while loading the queue', async () => {
    const response = Promise.withResolvers<PimoteResponse>();
    send.mockReturnValueOnce(response.promise);
    dispatchHere();
    rotation.select('b');
    rotation.select('a');
    response.resolve({ id: 'old', success: true, data: { ...snapshot, rows: [row('c', 'waiting')] } });
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('a');
  });

  it('does not displace a draft, an open dialog, or a different conversation', async () => {
    snapshot.rows.unshift(row('b', 'waiting'));
    sessionRegistry.setDraftText('a', 'unsent follow-up');
    dispatchHere();
    await settle();
    expect(sessionRegistry.viewed?.draftText).toBe('unsent follow-up');
    sessionRegistry.setDraftText('a', '');
    vi.mocked(document.querySelector).mockReturnValue({ role: 'dialog' } as Element);
    dispatchHere();
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('a');
    vi.mocked(document.querySelector).mockReturnValue(null);
    rotation.select('c');
    dispatchHere();
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('c');
  });

  it('preserves a selected child and discards a locked dispatch until the server confirms the unlock', async () => {
    snapshot.rows = [row('b', 'waiting'), { ...row('a', 'working'), locked: true }];
    dispatchHere();
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('a');

    snapshot.rows = [row('b', 'waiting'), row('a', 'working')];
    sessionRegistry.selectSubagentView('a', ['designer']);
    dispatchHere();
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('a');
    expect(sessionRegistry.getSelectedSubagentPath('a')).toEqual(['designer']);

    sessionRegistry.selectSubagentView('a', null);
    emit({ type: 'rotation_advance', sourceId: 'a', reason: 'unlock' });
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('b');
  });

  it('does not pick a queue head superseded by an invalidation during the dispatch read', async () => {
    const pending = Promise.withResolvers<PimoteResponse>();
    send.mockReturnValueOnce(pending.promise);
    dispatchHere();
    snapshot = { ...snapshot, rows: [row('c', 'waiting'), row('a', 'working')] };
    emit({ type: 'rotation_changed' });
    pending.resolve({ id: 'old', success: true, data: { ...snapshot, rows: [row('b', 'waiting')] } });
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('c');
  });

  it('publishes and advances during continuous invalidation, but never picks from a read started before dispatch', async () => {
    const previous = Promise.withResolvers<PimoteResponse>();
    const current = Promise.withResolvers<PimoteResponse>();
    const draining = Promise.withResolvers<PimoteResponse>();
    const reads = [previous, current, draining];
    send.mockImplementation(async (command) => (command.type === 'get_rotation' ? reads.shift()!.promise : { id: 'ok', success: true }));

    const old = { id: 'before', success: true, data: { ...snapshot, rows: [row('b', 'waiting')] } };
    const fresh = { id: 'after', success: true, data: { ...snapshot, rows: [row('c', 'waiting')] } };
    try {
      emit({ type: 'rotation_changed' });
      dispatchHere();
      emit({ type: 'rotation_changed' });
      previous.resolve(old);
      await settle();
      expect(sessionRegistry.viewedSessionId).toBe('a');

      emit({ type: 'rotation_changed' });
      current.resolve(fresh);
      await settle();
      expect(rotation.snapshot.rows[0].sessionId).toBe('c');
      expect(sessionRegistry.viewedSessionId).toBe('c');
    } finally {
      draining.resolve(fresh);
      await settle();
    }
  });

  it('applies countdowns immediately and cannot resurrect cancelled archives from a slow snapshot', async () => {
    const archive = { id: 'request', sessionIds: ['a'], scope: 'session' as const, by: 'Bob', deadline: 20_000, held: false };
    emit({ type: 'rotation_archives', archives: [archive] });
    expect(rotation.snapshot.archives).toEqual([archive]);
    const delayed = Promise.withResolvers<PimoteResponse>();
    send.mockReturnValueOnce(delayed.promise);
    const reading = rotation.refresh();
    emit({ type: 'rotation_archives', archives: [{ ...archive, held: true }] });
    expect(rotation.snapshot.archives[0]?.held).toBe(true);
    emit({ type: 'rotation_archives', archives: [] });
    delayed.resolve({ id: 'old', success: true, data: { ...snapshot, rows: [row('d', 'done')], archives: [archive] } });
    await reading;
    expect(rotation.snapshot.archives).toEqual([]);
    expect(rotation.snapshot.rows[0].sessionId).toBe('d');
  });

  it.each([true, false])('opens the queue head once on mobile launch (auto-advance: %s)', async (autoAdvance) => {
    sessionRegistry.goHome();
    snapshot = { ...snapshot, autoAdvance, rows: [{ ...row('d', 'done'), park: { kind: 'manual' } }, row('b', 'done'), row('c', 'waiting'), row('a', 'working')] };
    rotation.launching = true;
    await rotation.refresh();
    expect(sessionRegistry.viewedSessionId).toBe('b');
    expect(browser.goto).toHaveBeenLastCalledWith('/sessions/b', expect.objectContaining({ replace: true }));
    sessionRegistry.goHome();
    await rotation.refresh();
    expect(browser.page.route.id).toBe('/');
  });

  it('opens a Team board for a mention, never as a draft or live work', async () => {
    sessionRegistry.goHome();
    const board = { ...row('b', 'active'), durable: true as const };
    snapshot.rows = [board];
    rotation.launching = true;
    await rotation.refresh();
    expect(browser.page.route.id).toBe('/');

    rotation.openOverview();
    await settle();
    expect(rotation.idle).toBe(true);
    snapshot.rows = [{ ...board, phase: 'waiting', mentioned: true }];
    await rotation.refresh();
    expect(sessionRegistry.viewedSessionId).toBe('b');

    snapshot.rows = [board, row('a', 'working')];
    rotation.select('a');
    await rotation.refresh();
    dispatchHere();
    await settle();
    expect(rotation.idle).toBe(true);
  });

  it('opens Live on launch when only unparked work is running', async () => {
    sessionRegistry.goHome();
    rotation.launching = true;
    await rotation.refresh();
    expect(rotation.idle).toBe(true);
  });

  it('stays on Home after a launch with no available sessions', async () => {
    sessionRegistry.goHome();
    snapshot.rows = [{ ...row('d', 'waiting'), park: { kind: 'manual' } }, row('detached', 'working')];
    rotation.launching = true;
    await rotation.refresh();
    expect(rotation.launching).toBe(false);
    expect(browser.page.route.id).toBe('/');
    snapshot.rows.push(row('b', 'waiting'));
    await rotation.refresh();
    expect(browser.page.route.id).toBe('/');
  });

  it('falls back to Home if the launch queue fails to load', async () => {
    sessionRegistry.goHome();
    rotation.launching = true;
    send.mockResolvedValueOnce({ id: 'failed', success: false, error: 'Queue unavailable' });
    await rotation.refresh();
    expect(rotation.launching).toBe(false);
    await rotation.refresh();
    expect(browser.page.route.id).toBe('/');
  });

  it('never treats Home or history as the idle session surface', async () => {
    browser.page.route.id = '/change-history/[sessionId]/[historyId]';
    snapshot.rows.unshift(row('c', 'waiting'));
    dispatchHere();
    await settle();
    expect(browser.goto).not.toHaveBeenCalled();
    sessionRegistry.goHome();
    connection.onUserSessionFacts?.({ selectedSessionId: 'b', order: ['a', 'b'], orderVersion: 4 });
    emit({ type: 'rotation_changed' });
    await settle();
    expect(browser.page.route.id).toBe('/');
    expect(rotation.idle).toBe(false);
  });

  it('detaches a closed session and advances to the queue head, never an unrelated working session', async () => {
    snapshot.rows = [row('b', 'done'), row('a', 'working'), row('c', 'working')];
    await rotation.refresh();
    rotation.close('a');
    await settle();
    expect(send).toHaveBeenCalledWith({ type: 'detach_session', sessionId: 'a' });
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/sessions/b']);
    expect(sessionRegistry.viewedSessionId).toBe('b');
  });

  it.each([true, false])('returns Home when closing the last unparked session (auto-advance: %s)', async (autoAdvance) => {
    snapshot = { ...snapshot, autoAdvance, rows: [row('a', 'done'), { ...row('b', 'working'), park: { kind: 'manual' } }, row('detached', 'working')] };
    await rotation.refresh();
    rotation.close('a');
    await settle();
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/']);
    expect(sessionRegistry.viewedSessionId).toBeNull();
  });

  it('returns Home after archiving the last session and stays there when work arrives', async () => {
    snapshot.rows = [];
    connection.onSessionArchived?.('a');
    await settle();
    expect(browser.page.route.id).toBe('/');
    snapshot.rows = [row('b', 'waiting')];
    await rotation.refresh();
    expect(browser.page.route.id).toBe('/');
  });

  it('returns Home when parking the only unparked session', async () => {
    snapshot.rows = [{ ...row('a', 'waiting'), park: { kind: 'manual' } }];
    emit({ type: 'rotation_advance', sourceId: 'a', reason: 'park' });
    await settle();
    expect(browser.page.route.id).toBe('/');
  });

  it.each(['close', 'archive', 'drop', 'session_closed'])('shows Live for the last working session after %s', async (action) => {
    sessionRegistry.removeSessionQuietly('c');
    sessionRegistry.removeSessionQuietly('d');
    snapshot.rows.push(row('b', 'working'));
    await rotation.refresh();
    if (action === 'close') {
      rotation.close('a');
    } else if (action === 'archive') {
      connection.onSessionArchived?.('a');
    } else if (action === 'drop') {
      connection.onSessionDropped?.('a');
    } else {
      emit({ type: 'session_closed', sessionId: 'a', reason: 'archived' });
    }
    await settle();
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/sessions']);
    expect(sessionRegistry.viewedSessionId).toBeNull();
  });

  it.each(['archive', 'park'] as const)('shows Live when a %s receipt arrives first and only one worker remains', async (reason) => {
    snapshot.rows = [row('b', 'working')];
    emit({ type: 'rotation_advance', sourceId: 'a', reason });
    await settle();
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/sessions']);
  });

  it('ignores a pre-archive queue head and a late archive receipt while resolving the destination', async () => {
    const stale = Promise.withResolvers<PimoteResponse>();
    send.mockReturnValueOnce(stale.promise);
    void rotation.refresh();
    connection.onSessionArchived?.('a');
    emit({ type: 'rotation_advance', sourceId: 'a', reason: 'archive' });
    snapshot.rows = [row('b', 'working')];
    stale.resolve({ id: 'old', success: true, data: { ...snapshot, rows: [row('c', 'waiting')] } });
    await settle();
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/sessions']);
  });

  it('respects a manual selection while the post-removal queue is loading', async () => {
    const pending = Promise.withResolvers<PimoteResponse>();
    send.mockReturnValueOnce(pending.promise);
    connection.onSessionArchived?.('a');
    rotation.select('c');
    pending.resolve({ id: 'ok', success: true, data: { ...snapshot, rows: [row('b', 'waiting')] } });
    await settle();
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/sessions/c']);
  });

  it('keeps a manually opened Live overview even with one working session', async () => {
    vi.useFakeTimers();
    rotation.openOverview();
    await vi.advanceTimersByTimeAsync(6000);
    await rotation.refresh();
    expect(rotation.idle).toBe(true);
  });

  it('preserves my composer draft across passive archive and reopening', async () => {
    const values = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
    sessionRegistry.setDraftText('a', 'still needed');
    emit({ type: 'session_closed', sessionId: 'a', reason: 'archived' });
    await settle();
    sessionRegistry.addSession('a', '/work/a', 'a', { restoreDraft: true });
    expect(sessionRegistry.sessions.a.draftText).toBe('still needed');
  });

  it('handles archival before the advance without selecting a second session or losing the transcript', async () => {
    snapshot.rows = [row('b', 'done'), row('c', 'waiting')];
    connection.onSessionArchived?.('a');
    await settle();
    emit({ type: 'rotation_advance', reason: 'archive', sourceId: 'a' });
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('b');
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/sessions/b']);
    expect(sessionRegistry.isActiveSession('a')).toBe(false);
    expect(sessionRegistry.sessions.a).toBeDefined();
  });

  it('advances when I explicitly park the current session, preserving its unfinished draft', async () => {
    sessionRegistry.setDraftText('a', 'still writing');
    snapshot.rows = [row('b', 'waiting'), { ...row('a', 'waiting'), park: { kind: 'manual' } }];
    const parked = rotation.act({ op: 'park', sessionId: 'a', park: { kind: 'manual' } });
    emit({ type: 'rotation_advance', sourceId: 'a', reason: 'park' });
    await parked;
    expect(sessionRegistry.viewedSessionId).toBe('b');
    rotation.select('a');
    expect(sessionRegistry.viewed?.draftText).toBe('still writing');
  });

  it('with auto-advance disabled, stays on park and waits for a manual selection after removal', async () => {
    snapshot = { ...snapshot, autoAdvance: false, rows: [row('b', 'waiting'), { ...row('a', 'working'), park: { kind: 'manual' } }] };
    await rotation.refresh();
    emit({ type: 'rotation_advance', reason: 'park', sourceId: 'a' });
    await settle();
    expect(sessionRegistry.viewedSessionId).toBe('a');
    connection.onSessionDropped?.('a');
    emit({ type: 'rotation_changed' });
    await settle();
    expect(sessionRegistry.viewedSessionId).toBeNull();
    expect(rotation.idle).toBe(true);
    rotation.select('b');
    expect(sessionRegistry.viewedSessionId).toBe('b');
  });

  it.each(['failure', 'success'] as const)('does not show a stale archive error when overlapping requests recover (%s arrives first)', async (first) => {
    const stale = Promise.withResolvers<PimoteResponse>();
    const success = Promise.withResolvers<PimoteResponse>();
    send.mockReturnValueOnce(stale.promise).mockReturnValueOnce(success.promise);
    const action = { op: 'archive', sessionId: 'a', scope: 'task', revision: '1', token: 'old' } as const;
    const initial = rotation.act(action);
    const retry = rotation.act({ ...action, token: 'current' });
    const replies = {
      failure: () => stale.resolve({ id: 'stale', success: false, error: 'Task membership changed' }),
      success: () => success.resolve({ id: 'archived', success: true }),
    } as const;
    replies[first]();
    await settle();
    expect(rotation.error).toBeNull();
    replies[first === 'failure' ? 'success' : 'failure']();
    expect(await Promise.all([initial, retry])).toEqual([true, true]);
    expect(rotation.error).toBeNull();
  });

  it('clears a failed archive banner on retry and only shows it again if the retry fails', async () => {
    const action = { op: 'archive', sessionId: 'a', scope: 'task', revision: '1', token: 'old' } as const;
    send.mockResolvedValueOnce({ id: 'stale', success: false, error: 'Task membership changed' });
    expect(await rotation.act(action)).toBe(false);
    expect(rotation.error).toBe('Task membership changed');

    const failure = Promise.withResolvers<PimoteResponse>();
    send.mockReturnValueOnce(failure.promise);
    const retry = rotation.act({ ...action, token: 'current' });
    expect(rotation.error).toBeNull();
    failure.resolve({ id: 'blocked', success: false, error: 'Checkout has uncommitted changes' });
    expect(await retry).toBe(false);
    expect(rotation.error).toBe('Checkout has uncommitted changes');

    expect(await rotation.act({ ...action, token: 'current' })).toBe(true);
    expect(rotation.error).toBeNull();
  });

  it('surfaces rejected actions and asynchronous archive failures without navigating', async () => {
    send.mockResolvedValueOnce({ id: 'bad', success: false, error: 'Task membership changed' });
    expect(await rotation.act({ op: 'archive', sessionId: 'a', scope: 'task', revision: '1', token: 'old' })).toBe(false);
    expect(rotation.error).toBe('Task membership changed');
    rotation.dismissError();
    expect(rotation.error).toBeNull();
    emit({ type: 'rotation_error', message: 'Unmerged work' });
    expect(rotation.error).toBe('Unmerged work');
    expect(browser.goto).not.toHaveBeenCalled();
  });
});
