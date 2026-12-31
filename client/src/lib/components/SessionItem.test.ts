// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { ConversationInfo } from '@pimote/shared';

// bits-ui popper layers expect browser APIs jsdom doesn't ship.
class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= TestResizeObserver as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

// SwipeableCard arms the drag only on a mobile-sized viewport; jsdom has no
// matchMedia, and SwipeableCard calls it lazily on pointerdown.
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  configurable: true,
  value: vi.fn(() => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} })),
});

vi.mock('#lib/stores/connection.svelte.js', () => {
  // Module-scope stores register listeners (onEvent/onDisconnect/…) at import
  // time; answer any such call with a no-op spy.
  const base = { status: 'connected', send: vi.fn(async () => ({ success: true, data: {} })) };
  const connection = new Proxy<Record<string, unknown>>(base, {
    get(target, prop) {
      if (typeof prop !== 'string') {
        return undefined;
      }
      if (prop in target) {
        return target[prop];
      }
      const fn = vi.fn();
      target[prop] = fn;
      return fn;
    },
  });
  return { connection };
});

const { connection } = await import('#lib/stores/connection.svelte.js');
const { default: SessionItem } = await import('./SessionItem.svelte');
const { sessionRegistry } = await import('#lib/stores/session-registry.svelte.js');
const { dismissShare, queueSharedFiles } = await import('#lib/stores/share-target.svelte.js');

const workspacePath = '/w/alpha';

const openSession: ConversationInfo = {
  id: 'sess-open',
  name: 'Open session',
  created: '2026-01-01T00:00:00.000Z',
  modified: '2026-01-02T00:00:00.000Z',
  messageCount: 3,
};

const idleSession: ConversationInfo = {
  id: 'sess-idle',
  name: 'Idle session',
  created: '2025-12-01T00:00:00.000Z',
  modified: '2025-12-02T00:00:00.000Z',
  messageCount: 1,
};

const archivedSession: ConversationInfo = {
  ...idleSession,
  id: 'sess-arch',
  name: 'Archived session',
  archived: true,
};

let target: HTMLDivElement;
let destroy: (() => void) | null = null;
let renderedSession: ConversationInfo | null = null;

function render(session: ConversationInfo) {
  renderedSession = session;
  target = document.createElement('div');
  document.body.append(target);
  const component = mount(SessionItem, { target, props: { session, workspacePath } });
  destroy = () => unmount(component);
}

function surface(): HTMLElement {
  const el = target.querySelector('.touch-pan-y');
  if (!(el instanceof HTMLElement)) {
    throw new Error('swipe surface not found');
  }
  return el;
}

function rowButton(): HTMLButtonElement {
  const name = renderedSession ? displayNameText(renderedSession) : '';
  const el = Array.from(target.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes(name));
  if (!(el instanceof HTMLButtonElement)) {
    throw new Error('row button not found');
  }
  return el;
}

function displayNameText(session: ConversationInfo): string {
  if (session.name) {
    return session.name;
  }
  if (session.firstMessage) {
    return session.firstMessage.length > 60 ? session.firstMessage.slice(0, 60) + '…' : session.firstMessage;
  }
  return `Session ${session.id.slice(0, 8)}`;
}

/** Tray buttons render their label as exact text (icon contributes none). */
function trayLabels(): Array<string> {
  return Array.from(target.querySelectorAll('button'))
    .map((b) => (b.textContent ?? '').trim())
    .filter((t) => t === 'Close' || t === 'Archive' || t === 'Unarchive');
}

function dispatchPointer(type: 'pointerdown' | 'pointermove' | 'pointerup', x: number) {
  surface().dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      composed: true,
      pointerId: 1,
      isPrimary: true,
      pointerType: 'mouse',
      clientX: x,
      clientY: 100,
      button: 0,
    }),
  );
}

/** Horizontal drag gesture: down at fromX, glide to toX, release there. */
async function drag(fromX: number, toX: number) {
  dispatchPointer('pointerdown', fromX);
  dispatchPointer('pointermove', (fromX + toX) / 2);
  await tick();
  dispatchPointer('pointermove', toX);
  await tick();
  dispatchPointer('pointerup', toX);
  await tick();
}

/** Full body tap: pointerdown → pointerup → the browser's click. */
function tapRow(x = 150) {
  dispatchPointer('pointerdown', x);
  dispatchPointer('pointerup', x);
  rowButton().click();
}

/** Drag far enough to reveal the right-side tray without firing it. */
async function openRightTray() {
  await drag(100, 170);
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionRegistry.addSession(openSession.id, workspacePath, 'alpha');
});

afterEach(() => {
  dismissShare();
  destroy?.();
  destroy = null;
  renderedSession = null;
  sessionRegistry.removeSession(openSession.id);
  sessionRegistry.removeSession(idleSession.id);
  sessionRegistry.removeSession(archivedSession.id);
  document.body.innerHTML = '';
});

describe('session harness labels', () => {
  it.each([{}, { harnessId: 'registered-tool', harnessLabel: 'Registered Tool' }])('labels and reopens a saved session by ID', async (harness) => {
    render({ ...idleSession, ...harness });
    await tick();

    expect(rowButton().textContent).toContain(harness.harnessLabel ?? 'Pi');
    rowButton().click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath, sessionId: idleSession.id }));
  });
});

it('stages a shared photo only after choosing a session row, without sending it', async () => {
  sessionRegistry.switchTo(openSession.id);
  const photo = new File(['photo'], 'photo.png', { type: 'image/png' });
  queueSharedFiles([photo]);
  render(idleSession);
  await tick();

  expect(sessionRegistry.sessions[openSession.id].draftFiles.items).toEqual([]);
  tapRow();

  await vi.waitFor(() => {
    expect(sessionRegistry.viewedSessionId).toBe(idleSession.id);
    expect(sessionRegistry.sessions[idleSession.id].draftFiles.items.map((item) => item.file)).toEqual([photo]);
  });
  expect(sessionRegistry.sessions[openSession.id].draftFiles.items).toEqual([]);
  expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt' }));
});

describe('session row swipe trays', () => {
  it('renders Close + Archive trays for a session open on this client', async () => {
    render(openSession);
    await tick();

    expect(trayLabels()).toContain('Close');
    expect(trayLabels()).toContain('Archive');
  });

  it('gives a closed session Archive but no Close tray', async () => {
    render(idleSession);
    await tick();

    expect(trayLabels()).not.toContain('Close');
    expect(trayLabels()).toContain('Archive');
  });

  it('offers Unarchive instead of Archive on an archived session', async () => {
    render(archivedSession);
    await tick();

    expect(trayLabels()).toContain('Unarchive');
    expect(trayLabels()).not.toContain('Archive');
  });

  it('keeps one context menu per row — the swipe card does not nest a second', async () => {
    render(openSession);
    await tick();

    rowButton().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await tick();
    expect(document.querySelectorAll('[role=dialog]')).toHaveLength(1);
    expect(document.body.textContent).toContain('View conversation changes');
    expect(document.body.textContent).toContain('Close conversation');
  });
});

describe('session row swipe gestures', () => {
  it('swiping left detaches the session and the card returns to rest', async () => {
    render(openSession);
    await tick();

    // 300 → 180 is a 120px drag: past the 104px fire threshold, still within
    // the rubber-band start so the translate is exactly -120px.
    dispatchPointer('pointerdown', 300);
    dispatchPointer('pointermove', 180);
    await tick();
    expect(surface().style.transform).toBe('translateX(-120px)');

    dispatchPointer('pointerup', 180);

    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'detach_session', sessionId: openSession.id }));
    // 'stay' outcome: the card springs back to rest instead of collapsing.
    await vi.waitFor(() => expect(surface().style.transform).toBe('translateX(0px)'));
  });

  it('swiping left on a closed session holds at rest and sends nothing', async () => {
    render(idleSession);
    await tick();

    dispatchPointer('pointerdown', 300);
    dispatchPointer('pointermove', 180);
    await tick();
    // No Close tray exists on this edge, so the card must not reveal a gap.
    expect(surface().style.transform).toBe('translateX(0px)');

    dispatchPointer('pointerup', 180);
    await tick();

    expect(connection.send).not.toHaveBeenCalledWith({ type: 'close_session', sessionId: idleSession.id });
  });

  it('swiping right sends archive_session', async () => {
    render(idleSession);
    await tick();

    await drag(100, 220);

    expect(connection.send).toHaveBeenCalledWith({
      type: 'archive_session',
      workspacePath,
      sessionIds: [idleSession.id],
      archived: true,
    });
    // Archiving a session that is not open here must not close anything.
    expect(connection.send).not.toHaveBeenCalledWith({ type: 'close_session', sessionId: idleSession.id });
  });

  it('swiping right on an archived session unarchives it', async () => {
    render(archivedSession);
    await tick();

    await drag(100, 220);

    expect(connection.send).toHaveBeenCalledWith({
      type: 'archive_session',
      workspacePath,
      sessionIds: [archivedSession.id],
      archived: false,
    });
  });
});

describe('session change history action', () => {
  it.each(['delete', 'changeHistory'] as const)('offers the advertised %s action independently', async (feature) => {
    render({ ...idleSession, harnessId: 'saved-test-harness', features: [feature] });
    await tick();
    rowButton().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }));
    await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).not.toBeNull());

    const labels = new Set([...document.body.querySelectorAll('[role="dialog"] button')].map((item) => item.textContent?.trim()));
    expect(labels.has('View conversation changes')).toBe(feature === 'changeHistory');
    expect(labels.has('Delete conversation')).toBe(feature === 'delete');
  });

  it('lists an archived root’s outside history without opening or unarchiving it', async () => {
    (connection.send as ReturnType<typeof vi.fn>).mockImplementation(async (command: { type: string }) => {
      if (command.type === 'list_change_histories') {
        return { success: true, data: { histories: [{ id: 'checkout-1', kind: 'checkout', checkouts: [{ id: 'repo-1', label: 'outside' }] }] } };
      }
      return { success: true, data: {} };
    });
    render(archivedSession);
    await tick();
    rowButton().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }));
    await vi.waitFor(() => expect(document.body.textContent).toContain('View conversation changes'));
    const action = [...document.body.querySelectorAll<HTMLElement>('[role="dialog"] button')].find((item) => item.textContent?.includes('View conversation changes'));
    expect(action).toBeDefined();
    action!.click();
    await vi.waitFor(() => expect(document.body.querySelector('a[href="/change-history/sess-arch/checkout-1"]')).not.toBeNull());
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'archive_session' }));
  });
});

describe('session row click', () => {
  it('uses the first body tap to close an open tray, then activates on the next tap', async () => {
    render(archivedSession);
    await tick();
    await openRightTray();

    const order: Array<string> = [];
    (connection.send as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: { type: string }) => {
      order.push(cmd.type);
      return { success: true, data: {} };
    });

    tapRow();
    await tick();

    expect(order).toEqual([]);
    expect(surface().style.transform).toBe('translateX(0px)');

    tapRow();
    await vi.waitFor(() => expect(order).toContain('open_session'));
    expect(order.slice(0, 2)).toEqual(['archive_session', 'open_session']);
  });

  it('does not steal the next tap when a tray-closing gesture produced no click', async () => {
    render(archivedSession);
    await tick();
    await openRightTray();

    // Some pointer sequences end without a browser click. The next real tap
    // must still activate the row instead of being consumed as stale state.
    dispatchPointer('pointerdown', 150);
    dispatchPointer('pointerup', 150);
    await tick();

    const order: Array<string> = [];
    (connection.send as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: { type: string }) => {
      order.push(cmd.type);
      return { success: true, data: {} };
    });

    tapRow();

    await vi.waitFor(() => expect(order).toContain('open_session'));
    expect(order.slice(0, 2)).toEqual(['archive_session', 'open_session']);
  });

  it('fires a tray action immediately when its button is tapped', async () => {
    render(idleSession);
    await tick();
    await openRightTray();

    const archive = Array.from(target.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Archive');
    expect(archive).toBeInstanceOf(HTMLButtonElement);
    archive!.click();

    expect(connection.send).toHaveBeenCalledWith({
      type: 'archive_session',
      workspacePath,
      sessionIds: [idleSession.id],
      archived: true,
    });
  });

  it('suppresses a click after a drag snaps shut', async () => {
    render(idleSession);
    await tick();

    // Move past tap suppression but not far enough to reveal the tray. The
    // completed drag must not activate the row when the browser emits click.
    dispatchPointer('pointerdown', 200);
    dispatchPointer('pointermove', 192);
    await tick();
    dispatchPointer('pointerup', 192);
    await tick();
    rowButton().click();
    await tick();

    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
  });

  it('unarchives an archived session, then opens it', async () => {
    render(archivedSession);
    await tick();

    const order: Array<string> = [];
    (connection.send as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: { type: string }) => {
      order.push(cmd.type);
      return { success: true, data: {} };
    });

    rowButton().click();

    await vi.waitFor(() => expect(order).toContain('open_session'));
    expect(order.slice(0, 2)).toEqual(['archive_session', 'open_session']);
    expect(connection.send).toHaveBeenCalledWith({
      type: 'archive_session',
      workspacePath,
      sessionIds: [archivedSession.id],
      archived: false,
    });
  });

  it('opens a non-archived session directly', async () => {
    render(idleSession);
    await tick();

    const order: Array<string> = [];
    (connection.send as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: { type: string }) => {
      order.push(cmd.type);
      return { success: true, data: {} };
    });

    rowButton().click();

    await vi.waitFor(() => expect(order).toContain('open_session'));
    expect(order[0]).toBe('open_session');
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'archive_session' }));
  });
});
