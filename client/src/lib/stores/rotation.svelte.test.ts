import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PimoteEvent, PimoteResponse, RotationRow, RotationSnapshot } from '@pimote/shared';
import { submitManagerMessage } from '../manager-composer.js';
import { connection } from './connection.svelte.js';
import { conversationRegistry, switchToConversation } from './conversation-registry.svelte.js';
import { rotation } from './rotation.svelte.js';
import '../nav.js';

const browser = vi.hoisted(() => ({
  page: { route: { id: '/' }, params: { conversationId: undefined as string | undefined } },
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

function row(conversationId: string, phase: RotationRow['phase'], since = 1): RotationRow {
  return { conversationId, phase, since, revision: '1', workspacePath: `/work/${conversationId}` };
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
  snapshot = { autoAdvance: true, delaySeconds: 0, rows: [row('a', 'active')], tasks: [], archives: [] };
  send.mockImplementation(async (command) => ({ id: 'ok', success: true, data: command.type === 'get_rotation' ? snapshot : undefined }));
  browser.goto.mockImplementation((url: string) => {
    rotation.launching = false;
    const id = url.split('/')[2];
    browser.page.route.id = id ? '/conversations/[conversationId]' : url;
    browser.page.params.conversationId = id;
    if (id) {
      conversationRegistry.adoptRouteView(id);
    }
    if (url === '/') {
      conversationRegistry.adoptHomeRoute();
    }
    if (url === '/conversations') {
      rotation.adoptIdleRoute();
    }
  });
  for (const id of ['a', 'c', 'b', 'd']) {
    conversationRegistry.addConversation(id, `/work/${id}`, id);
  }
  rotation.select('a');
  await rotation.refresh();
  send.mockClear();
  browser.goto.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  conversationRegistry.adoptHomeRoute();
  for (const conversation of conversationRegistry.activeConversations) {
    conversationRegistry.removeConversationQuietly(conversation.conversationId);
  }
  rotation.dismissError();
  rotation.workPanel = null;
});

describe('personal conversation rotation', () => {
  it('requests cleanup only after an empty draft has been left alone for the full delay', async () => {
    vi.useFakeTimers();
    snapshot.rows = [row('a', 'new'), row('b', 'new'), { ...row('c', 'new'), park: { kind: 'manual' } }, row('d', 'new')];
    conversationRegistry.conversations.b.draftText = 'unfinished';
    conversationRegistry.conversations.d.bashExecutions.cmd = { id: 'cmd', command: 'sleep 1', excludeFromContext: true, status: 'running', output: '' };
    await rotation.refresh();
    const check = () => rotation.checkUnusedDrafts();
    const requests = () => send.mock.calls.flatMap(([command]) => (command.type === 'expire_draft' ? [command.conversationId] : []));
    check();
    vi.advanceTimersByTime(5 * 60_000);
    check();
    expect(requests()).toEqual([]);
    conversationRegistry.conversations.d.bashExecutions.cmd.status = 'complete';
    check();
    vi.advanceTimersByTime(4 * 60_000);
    check();
    expect(requests()).toEqual([]);
    vi.advanceTimersByTime(60_000);
    check();
    expect(requests()).toEqual(['d']);
    expect(conversationRegistry.conversations.d).toBeDefined();
  });

  it('reports viewing and leaving an archive, leaving expiration to the shared profile', async () => {
    vi.useFakeTimers();
    conversationRegistry.conversations.a.archived = true;
    snapshot.rows = [{ ...row('a', 'done'), archived: true }];
    await rotation.refresh();
    const expire = { type: 'expire_draft', conversationId: 'a' };
    rotation.checkUnusedDrafts();
    expect(send).toHaveBeenCalledWith({ type: 'archive_view_state', conversationId: 'a', protected: true });
    vi.advanceTimersByTime(5 * 60_000);
    rotation.checkUnusedDrafts();
    rotation.select('b');
    rotation.checkUnusedDrafts();
    expect(send).toHaveBeenCalledWith({ type: 'archive_view_state', conversationId: 'a', protected: false });
    vi.advanceTimersByTime(6 * 60_000);
    rotation.checkUnusedDrafts();
    expect(send).not.toHaveBeenCalledWith(expire);
    expect(conversationRegistry.conversations.a).toBeDefined();
  });

  it('protects private archived drafts on other devices without sending their contents', async () => {
    vi.useFakeTimers();
    const { b, c, d } = conversationRegistry.conversations;
    snapshot.rows = [b, c, d].map((entry) => {
      entry.archived = true;
      return { ...row(entry.conversationId, 'done'), archived: true };
    });
    b.draftText = 'unsent';
    c.chatDraftImages = ['image'];
    d.draftFiles.add([new File(['file'], 'unsent.txt')]);
    await rotation.refresh();
    rotation.checkUnusedDrafts();
    vi.advanceTimersByTime(6 * 60_000);
    rotation.checkUnusedDrafts();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'expire_draft' }));
    for (const conversationId of ['b', 'c', 'd']) {
      expect(send).toHaveBeenCalledWith({ type: 'archive_view_state', conversationId, protected: true, draft: true });
    }
    b.draftText = '';
    rotation.checkUnusedDrafts();
    expect(send).toHaveBeenCalledWith({ type: 'archive_view_state', conversationId: 'b', protected: false });
    rotation.releaseArchiveDrafts();
    for (const conversationId of ['c', 'd']) {
      expect(send).toHaveBeenCalledWith({ type: 'archive_view_state', conversationId, protected: false });
    }
  });

  it('skips an archived view even while its stale queue row is still ready', async () => {
    conversationRegistry.conversations.b.archived = true;
    snapshot.rows = [row('b', 'done'), row('c', 'new'), row('a', 'active')];
    await rotation.refresh();
    dispatchHere();
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('c');
    rotation.select('b');
    expect(conversationRegistry.viewedConversationId).toBe('b');
    rotation.close('b');
    await settle();
    expect(send).toHaveBeenCalledWith({ type: 'detach_conversation', conversationId: 'b' });
  });

  it.each(['switch', 'home', 'back', 'overview'] as const)('releases the lock only when leaving via %s', async (destination) => {
    snapshot.rows = [{ ...row('a', 'active'), locked: true }];
    await rotation.refresh();
    const release = { type: 'rotation_action', action: { op: 'lock', conversationId: 'a', locked: false, leaving: true } };
    rotation.select('a');
    expect(send).not.toHaveBeenCalledWith(release);
    if (destination === 'switch') {
      rotation.select('b');
    }
    if (destination === 'home') {
      conversationRegistry.goHome();
    }
    if (destination === 'back') {
      conversationRegistry.adoptRouteView('c');
    }
    if (destination === 'overview') {
      rotation.openOverview();
    }
    expect(send).toHaveBeenCalledWith(release);
    await settle();
  });

  it('releases a lock even when leaving before its snapshot arrives', async () => {
    const locking = rotation.act({ op: 'lock', conversationId: 'a', locked: true });
    rotation.select('b');
    await locking;
    expect(send).toHaveBeenCalledWith({ type: 'rotation_action', action: { op: 'lock', conversationId: 'a', locked: false, leaving: true } });
  });

  it.each(['before sending', 'during the countdown'])('returns to Live when other conversations close %s', async (when) => {
    vi.useFakeTimers();
    snapshot = { ...snapshot, delaySeconds: 3, rows: [row('a', 'active'), row('b', 'new')] };
    await rotation.refresh();
    if (when === 'during the countdown') {
      dispatchHere();
      await vi.advanceTimersByTimeAsync(1000);
      expect(rotation.countingDown).toBe(true);
    }
    for (const id of ['b', 'c', 'd']) {
      conversationRegistry.removeConversationQuietly(id);
    }
    if (when === 'before sending') {
      dispatchHere();
      expect(rotation.countingDown).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(3000);
    expect(rotation.idle).toBe(true);
    snapshot.rows = [row('a', 'active')];
    await rotation.refresh();
    expect(conversationRegistry.viewedConversationId).toBeNull();
    expect(rotation.idle).toBe(true);
  });

  it('switches immediately by default', async () => {
    snapshot = { ...snapshot, delaySeconds: undefined, rows: [row('a', 'active'), row('b', 'blocked')] };
    await rotation.refresh();
    dispatchHere();
    await settle();
    expect(rotation.countingDown).toBe(false);
    expect(conversationRegistry.viewedConversationId).toBe('b');
  });

  it('rechecks the destination after a configured countdown', async () => {
    vi.useFakeTimers();
    snapshot = { ...snapshot, delaySeconds: 3, rows: [row('a', 'active'), row('b', 'active')] };
    await rotation.refresh();
    dispatchHere();
    await vi.advanceTimersByTimeAsync(2999);
    expect(rotation.countingDown).toBe(true);
    expect(conversationRegistry.viewedConversationId).toBe('a');
    snapshot.rows.unshift(row('c', 'blocked'));
    await vi.advanceTimersByTimeAsync(1);
    expect(conversationRegistry.viewedConversationId).toBe('c');
    expect(conversationRegistry.automaticVisit).toBe(conversationRegistry.viewVersion);
  });

  it.each(['blocked', 'done', 'lock'] as const)('stays here when the countdown is interrupted by %s', async (reason) => {
    vi.useFakeTimers();
    snapshot = { ...snapshot, delaySeconds: 5, rows: [row('c', 'blocked'), row('a', 'active')] };
    await rotation.refresh();
    dispatchHere();
    await vi.advanceTimersByTimeAsync(4000);
    expect(rotation.countingDown).toBe(true);
    if (reason === 'lock') {
      await rotation.act({ op: 'lock', conversationId: 'a', locked: true });
    } else {
      snapshot = { ...snapshot, rows: [row('c', 'blocked'), row('a', reason)] };
      emit({ type: 'rotation_changed' });
    }
    await vi.advanceTimersByTimeAsync(2000);
    expect(conversationRegistry.viewedConversationId).toBe('a');
    expect(rotation.countingDown).toBe(false);
  });

  it('leaves the reader alone until dispatch, then takes the first open, unparked item in queue order, not chip order', async () => {
    snapshot.rows = [row('detached', 'done'), { ...row('d', 'done'), park: { kind: 'manual' } }, row('b', 'done', 20), row('c', 'blocked'), row('a', 'active')];
    emit({ type: 'rotation_changed' });
    await settle();
    expect(rotation.snapshot.rows).toHaveLength(5);
    expect(browser.goto).not.toHaveBeenCalled();
    dispatchHere();
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('b');
    expect(send).toHaveBeenCalledWith({ type: 'view_conversation', conversationId: 'b', workspacePath: '/work/b', automatic: true });
  });

  it('skips existing work on manual overview and opens newly ready work immediately', async () => {
    snapshot = { ...snapshot, delaySeconds: 2, rows: [row('b', 'blocked'), row('a', 'active')] };
    await rotation.refresh();
    rotation.openOverview();
    await settle();
    expect(rotation.idle).toBe(true);
    snapshot.rows.push(row('c', 'done'));
    await rotation.refresh();
    expect(conversationRegistry.viewedConversationId).toBe('c');
    expect(rotation.countingDown).toBe(false);
  });

  it('waits after sending but leaves Live immediately when a conversation becomes ready', async () => {
    vi.useFakeTimers();
    snapshot = { ...snapshot, delaySeconds: 3 };
    await rotation.refresh();
    dispatchHere();
    await vi.advanceTimersByTimeAsync(3000);
    expect(rotation.idle).toBe(true);
    snapshot.rows.unshift(row('b', 'blocked'));
    await rotation.refresh();
    expect(conversationRegistry.viewedConversationId).toBe('b');
    expect(rotation.countingDown).toBe(false);
  });

  it('opens the oldest unparked draft before Live, but only after Done', async () => {
    snapshot.rows.push({ ...row('d', 'new'), park: { kind: 'manual' } }, row('b', 'new', 2));
    snapshot.rows.unshift(row('c', 'done'));
    dispatchHere();
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('c');
    rotation.select('a');
    snapshot.rows.shift();
    snapshot.rows.push(row('c', 'new', 3));
    dispatchHere();
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('b');
  });

  it('shows Live for the sending conversation even if every other conversation is parked or detached', async () => {
    snapshot.rows.push({ ...row('b', 'new'), park: { kind: 'manual' } }, row('detached', 'active'));
    dispatchHere();
    await settle();
    expect(rotation.idle).toBe(true);
  });

  it('lands on caught up, not Home, and wakes up for Done when work arrives', async () => {
    snapshot.rows.push(row('b', 'active'));
    dispatchHere();
    await settle();
    expect(conversationRegistry.viewedConversationId).toBeNull();
    expect(browser.page.route.id).toBe('/conversations');
    expect(rotation.idle).toBe(true);
    snapshot.rows = [row('c', 'done'), row('a', 'active')];
    emit({ type: 'rotation_changed' });
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('c');
    expect(rotation.idle).toBe(false);
  });

  it('does not follow an automatic selection on another device or echo it on a later profile refresh', () => {
    const facts = { selectedConversationId: 'b', orderVersion: 3, order: ['a', 'c', 'b'] };
    connection.onUserConversationFacts?.({ ...facts, automatic: true });
    connection.onUserConversationFacts?.(facts);
    expect(conversationRegistry.viewedConversationId).toBe('a');
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'view_conversation' }));
    connection.onUserConversationFacts?.({ ...facts, selectedConversationId: 'c' });
    expect(conversationRegistry.viewedConversationId).toBe('c');
  });

  it.each([
    { destination: 'the next waiting conversation', next: 'b' },
    { destination: 'Live', next: null },
  ])('advances from a Home Manager send to $destination', async ({ next }) => {
    conversationRegistry.goHome();
    if (next) {
      snapshot.rows.unshift(row(next, 'blocked'));
    }

    await submitManagerMessage(
      { viewed: undefined, viewedIsManager: false, managerRoot: '/work/a', text: 'Check release notes' },
      {
        openManagerConversation: async () => {
          switchToConversation('a');
          return { success: true, conversationId: 'a' };
        },
        sendMessage: async () => {
          submitHere();
          return true;
        },
        switchToConversation,
      },
    );
    emit(dispatch);
    await settle();

    expect(conversationRegistry.viewedConversationId).toBe(next);
    expect(rotation.idle).toBe(next === null);
  });

  it('advances the matching conversation tab on feedback dispatch, not a different conversation', async () => {
    snapshot.rows.unshift(row('b', 'blocked'));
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
      expect(conversationRegistry.viewedConversationId).toBe('a');

      await rotation.submitFeedback(rotation.feedbackTab, 'a', async () => emit(dispatch));
      await settle();
      expect(conversationRegistry.viewedConversationId).toBe('b');
    } finally {
      stop?.();
    }
  });

  it('only follows receipts submitted by this tab on this visit, including a delayed shared kickoff', async () => {
    snapshot.rows.unshift(row('b', 'blocked'));
    emit(dispatch);
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('a');
    submitHere();
    rotation.select('b');
    rotation.select('a');
    emit(dispatch);
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('a');
    connection.onSubmission?.('a', Promise.resolve({ id: 'rejected', success: false }));
    await settle();
    emit(dispatch);
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('a');
    dispatchHere();
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('b');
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
    snapshot.rows.push(row('c', 'active'));
    dispatchHere();
    await settle();
    expect(rotation.idle).toBe(true);
    vi.mocked(document.querySelector).mockReturnValue({ role: 'dialog' } as Element);
    snapshot.rows.unshift(row('b', 'blocked'));
    emit({ type: 'rotation_changed' });
    await settle();
    expect(rotation.idle).toBe(true);
    vi.mocked(document.querySelector).mockReturnValue(null);
    dismiss();
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('b');
  });

  it('does not act on a stale advance if the user navigated away and back while loading the queue', async () => {
    const response = Promise.withResolvers<PimoteResponse>();
    send.mockReturnValueOnce(response.promise);
    dispatchHere();
    rotation.select('b');
    rotation.select('a');
    response.resolve({ id: 'old', success: true, data: { ...snapshot, rows: [row('c', 'blocked')] } });
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('a');
  });

  it('does not displace a draft, an open dialog, or a different conversation', async () => {
    snapshot.rows.unshift(row('b', 'blocked'));
    conversationRegistry.setDraftText('a', 'unsent follow-up');
    dispatchHere();
    await settle();
    expect(conversationRegistry.viewed?.draftText).toBe('unsent follow-up');
    conversationRegistry.setDraftText('a', '');
    vi.mocked(document.querySelector).mockReturnValue({ role: 'dialog' } as Element);
    dispatchHere();
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('a');
    vi.mocked(document.querySelector).mockReturnValue(null);
    rotation.select('c');
    dispatchHere();
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('c');
  });

  it('preserves a selected child and discards a locked dispatch until the server confirms the unlock', async () => {
    snapshot.rows = [row('b', 'blocked'), { ...row('a', 'active'), locked: true }];
    dispatchHere();
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('a');

    snapshot.rows = [row('b', 'blocked'), row('a', 'active')];
    conversationRegistry.selectSubagentView('a', ['designer']);
    dispatchHere();
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('a');
    expect(conversationRegistry.getSelectedSubagentPath('a')).toEqual(['designer']);

    conversationRegistry.selectSubagentView('a', null);
    emit({ type: 'rotation_advance', sourceId: 'a', reason: 'unlock' });
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('b');
  });

  it('does not pick a queue head superseded by an invalidation during the dispatch read', async () => {
    const pending = Promise.withResolvers<PimoteResponse>();
    send.mockReturnValueOnce(pending.promise);
    dispatchHere();
    snapshot = { ...snapshot, rows: [row('c', 'blocked'), row('a', 'active')] };
    emit({ type: 'rotation_changed' });
    pending.resolve({ id: 'old', success: true, data: { ...snapshot, rows: [row('b', 'blocked')] } });
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('c');
  });

  it('publishes and advances during continuous invalidation, but never picks from a read started before dispatch', async () => {
    const previous = Promise.withResolvers<PimoteResponse>();
    const current = Promise.withResolvers<PimoteResponse>();
    const draining = Promise.withResolvers<PimoteResponse>();
    const reads = [previous, current, draining];
    send.mockImplementation(async (command) => (command.type === 'get_rotation' ? reads.shift()!.promise : { id: 'ok', success: true }));

    const old = { id: 'before', success: true, data: { ...snapshot, rows: [row('b', 'blocked')] } };
    const fresh = { id: 'after', success: true, data: { ...snapshot, rows: [row('c', 'blocked')] } };
    try {
      emit({ type: 'rotation_changed' });
      dispatchHere();
      emit({ type: 'rotation_changed' });
      previous.resolve(old);
      await settle();
      expect(conversationRegistry.viewedConversationId).toBe('a');

      emit({ type: 'rotation_changed' });
      current.resolve(fresh);
      await settle();
      expect(rotation.snapshot.rows[0].conversationId).toBe('c');
      expect(conversationRegistry.viewedConversationId).toBe('c');
    } finally {
      draining.resolve(fresh);
      await settle();
    }
  });

  it('applies countdowns immediately and cannot resurrect cancelled archives from a slow snapshot', async () => {
    const archive = { id: 'request', conversationIds: ['a'], scope: 'conversation' as const, by: 'Bob', deadline: 20_000, held: false };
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
    expect(rotation.snapshot.rows[0].conversationId).toBe('d');
  });

  it.each([true, false])('opens the queue head once on mobile launch (auto-advance: %s)', async (autoAdvance) => {
    conversationRegistry.goHome();
    snapshot = { ...snapshot, autoAdvance, rows: [{ ...row('d', 'done'), park: { kind: 'manual' } }, row('b', 'done'), row('c', 'blocked'), row('a', 'active')] };
    rotation.launching = true;
    await rotation.refresh();
    expect(conversationRegistry.viewedConversationId).toBe('b');
    expect(browser.goto).toHaveBeenLastCalledWith('/conversations/b', expect.objectContaining({ replace: true }));
    conversationRegistry.goHome();
    await rotation.refresh();
    expect(browser.page.route.id).toBe('/');
  });

  it('advances to item details on dispatch, ignoring parked work and archived conversations', async () => {
    const item = { id: 'a', title: 'Fix report', source: 'Issues', state: 'blocked', since: 1, revision: '1', queued: true } as const;
    snapshot.workItems = [{ ...item, id: 'later', state: 'done', park: { kind: 'manual' } }, item];
    snapshot.rows.push({ ...row('b', 'done'), archived: true }, row('c', 'new'));
    await rotation.refresh();
    expect(rotation.workPanel).toBeNull();
    dispatchHere();
    await settle();
    expect(rotation.idle).toBe(true);
    expect(rotation.workPanel?.id).toBe(item.id);
    expect(rotation.completeWorkVisit(item.id, true)).toBe(false);
    snapshot.workItems = [];
    expect(rotation.completeWorkVisit(item.id)).toBe(true);
    await settle();
    expect(rotation.workPanel).toBeNull();
    expect(conversationRegistry.viewedConversationId).toBe('c');
  });

  it('opens an idle Team board and treats agent work as active', async () => {
    conversationRegistry.goHome();
    const board = { ...row('b', 'active'), durable: true as const };
    snapshot.rows = [board];
    rotation.launching = true;
    await rotation.refresh();
    expect(rotation.idle).toBe(true);

    rotation.openOverview();
    await settle();
    expect(rotation.idle).toBe(true);
    snapshot.rows = [{ ...board, phase: 'blocked' }];
    await rotation.refresh();
    expect(conversationRegistry.viewedConversationId).toBe('b');

    snapshot.rows = [board, row('a', 'active')];
    rotation.select('a');
    await rotation.refresh();
    dispatchHere();
    await settle();
    expect(rotation.idle).toBe(true);
  });

  it('opens Live on launch when only unparked work is running', async () => {
    conversationRegistry.goHome();
    rotation.launching = true;
    await rotation.refresh();
    expect(rotation.idle).toBe(true);
  });

  it('stays on Home after a launch with no available conversations', async () => {
    conversationRegistry.goHome();
    snapshot.rows = [{ ...row('d', 'blocked'), park: { kind: 'manual' } }, row('detached', 'active')];
    rotation.launching = true;
    await rotation.refresh();
    expect(rotation.launching).toBe(false);
    expect(browser.page.route.id).toBe('/');
    snapshot.rows.push(row('b', 'blocked'));
    await rotation.refresh();
    expect(browser.page.route.id).toBe('/');
  });

  it('falls back to Home if the launch queue fails to load', async () => {
    conversationRegistry.goHome();
    rotation.launching = true;
    send.mockResolvedValueOnce({ id: 'failed', success: false, error: 'Queue unavailable' });
    await rotation.refresh();
    expect(rotation.launching).toBe(false);
    await rotation.refresh();
    expect(browser.page.route.id).toBe('/');
  });

  it('never treats Home or history as the idle conversation surface', async () => {
    browser.page.route.id = '/change-history/[conversationId]/[historyId]';
    snapshot.rows.unshift(row('c', 'blocked'));
    dispatchHere();
    await settle();
    expect(browser.goto).not.toHaveBeenCalled();
    conversationRegistry.goHome();
    connection.onUserConversationFacts?.({ selectedConversationId: 'b', order: ['a', 'b'], orderVersion: 4 });
    emit({ type: 'rotation_changed' });
    await settle();
    expect(browser.page.route.id).toBe('/');
    expect(rotation.idle).toBe(false);
  });

  it('detaches a closed conversation and advances to the queue head, never an unrelated working conversation', async () => {
    snapshot.rows = [row('b', 'done'), row('a', 'active'), row('c', 'active')];
    await rotation.refresh();
    rotation.close('a');
    await settle();
    expect(send).toHaveBeenCalledWith({ type: 'detach_conversation', conversationId: 'a' });
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/conversations/b']);
    expect(conversationRegistry.viewedConversationId).toBe('b');
  });

  it.each([true, false])('returns Home when closing the last unparked conversation (auto-advance: %s)', async (autoAdvance) => {
    snapshot = { ...snapshot, autoAdvance, rows: [row('a', 'done'), { ...row('b', 'active'), park: { kind: 'manual' } }, row('detached', 'active')] };
    await rotation.refresh();
    rotation.close('a');
    await settle();
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/']);
    expect(conversationRegistry.viewedConversationId).toBeNull();
  });

  it('returns Home after archiving the last conversation and stays there when work arrives', async () => {
    snapshot.rows = [];
    connection.onConversationArchived?.('a');
    await settle();
    expect(browser.page.route.id).toBe('/');
    snapshot.rows = [row('b', 'blocked')];
    await rotation.refresh();
    expect(browser.page.route.id).toBe('/');
  });

  it('returns Home when parking the only unparked conversation', async () => {
    snapshot.rows = [{ ...row('a', 'blocked'), park: { kind: 'manual' } }];
    emit({ type: 'rotation_advance', sourceId: 'a', reason: 'park' });
    await settle();
    expect(browser.page.route.id).toBe('/');
  });

  it.each(['close', 'archive', 'drop', 'conversation_closed'])('shows Live for the last working conversation after %s', async (action) => {
    conversationRegistry.removeConversationQuietly('c');
    conversationRegistry.removeConversationQuietly('d');
    snapshot.rows.push(row('b', 'active'));
    await rotation.refresh();
    if (action === 'close') {
      rotation.close('a');
    } else if (action === 'archive') {
      connection.onConversationArchived?.('a');
    } else if (action === 'drop') {
      connection.onConversationDropped?.('a');
    } else {
      emit({ type: 'conversation_closed', conversationId: 'a', reason: 'archived' });
    }
    await settle();
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/conversations']);
    expect(conversationRegistry.viewedConversationId).toBeNull();
  });

  it.each(['archive', 'park'] as const)('shows Live when a %s receipt arrives first and only one worker remains', async (reason) => {
    snapshot.rows = [row('b', 'active')];
    emit({ type: 'rotation_advance', sourceId: 'a', reason });
    await settle();
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/conversations']);
  });

  it('ignores a pre-archive queue head and a late archive receipt while resolving the destination', async () => {
    const stale = Promise.withResolvers<PimoteResponse>();
    send.mockReturnValueOnce(stale.promise);
    void rotation.refresh();
    connection.onConversationArchived?.('a');
    emit({ type: 'rotation_advance', sourceId: 'a', reason: 'archive' });
    snapshot.rows = [row('b', 'active')];
    stale.resolve({ id: 'old', success: true, data: { ...snapshot, rows: [row('c', 'blocked')] } });
    await settle();
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/conversations']);
  });

  it('respects a manual selection while the post-removal queue is loading', async () => {
    const pending = Promise.withResolvers<PimoteResponse>();
    send.mockReturnValueOnce(pending.promise);
    connection.onConversationArchived?.('a');
    rotation.select('c');
    pending.resolve({ id: 'ok', success: true, data: { ...snapshot, rows: [row('b', 'blocked')] } });
    await settle();
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/conversations/c']);
  });

  it('keeps a manually opened Live overview even with one working conversation', async () => {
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
    conversationRegistry.setDraftText('a', 'still needed');
    emit({ type: 'conversation_closed', conversationId: 'a', reason: 'archived' });
    await settle();
    conversationRegistry.addConversation('a', '/work/a', 'a', { restoreDraft: true });
    expect(conversationRegistry.conversations.a.draftText).toBe('still needed');
  });

  it('handles archival before the advance without selecting a second conversation or losing the transcript', async () => {
    snapshot.rows = [row('b', 'done'), row('c', 'blocked')];
    connection.onConversationArchived?.('a');
    await settle();
    emit({ type: 'rotation_advance', reason: 'archive', sourceId: 'a' });
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('b');
    expect(browser.goto.mock.calls.map(([url]) => url)).toEqual(['/conversations/b']);
    expect(conversationRegistry.isActiveConversation('a')).toBe(false);
    expect(conversationRegistry.conversations.a).toBeDefined();
  });

  it('advances when I explicitly park the current conversation, preserving its unfinished draft', async () => {
    conversationRegistry.setDraftText('a', 'still writing');
    snapshot.rows = [row('b', 'blocked'), { ...row('a', 'blocked'), park: { kind: 'manual' } }];
    const parked = rotation.act({ op: 'park', conversationId: 'a', park: { kind: 'manual' } });
    emit({ type: 'rotation_advance', sourceId: 'a', reason: 'park' });
    await parked;
    expect(conversationRegistry.viewedConversationId).toBe('b');
    rotation.select('a');
    expect(conversationRegistry.viewed?.draftText).toBe('still writing');
  });

  it('with auto-advance disabled, stays on park and waits for a manual selection after removal', async () => {
    snapshot = { ...snapshot, autoAdvance: false, rows: [row('b', 'blocked'), { ...row('a', 'active'), park: { kind: 'manual' } }] };
    await rotation.refresh();
    emit({ type: 'rotation_advance', reason: 'park', sourceId: 'a' });
    await settle();
    expect(conversationRegistry.viewedConversationId).toBe('a');
    connection.onConversationDropped?.('a');
    emit({ type: 'rotation_changed' });
    await settle();
    expect(conversationRegistry.viewedConversationId).toBeNull();
    expect(rotation.idle).toBe(true);
    rotation.select('b');
    expect(conversationRegistry.viewedConversationId).toBe('b');
  });

  it.each(['failure', 'success'] as const)('does not show a stale archive error when overlapping requests recover (%s arrives first)', async (first) => {
    const stale = Promise.withResolvers<PimoteResponse>();
    const success = Promise.withResolvers<PimoteResponse>();
    send.mockReturnValueOnce(stale.promise).mockReturnValueOnce(success.promise);
    const action = { op: 'archive', conversationId: 'a', scope: 'task', revision: '1', token: 'old' } as const;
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
    const action = { op: 'archive', conversationId: 'a', scope: 'task', revision: '1', token: 'old' } as const;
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
    expect(await rotation.act({ op: 'archive', conversationId: 'a', scope: 'task', revision: '1', token: 'old' })).toBe(false);
    expect(rotation.error).toBe('Task membership changed');
    rotation.dismissError();
    expect(rotation.error).toBeNull();
    emit({ type: 'rotation_error', message: 'Unmerged work' });
    expect(rotation.error).toBe('Unmerged work');
    expect(browser.goto).not.toHaveBeenCalled();
  });
});
