// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { Component } from 'svelte';
import type { PimoteResponse, RotationRow, RotationSnapshot } from '@pimote/shared';
import { desktopPanes } from '#lib/desktop-panes.svelte.js';
import { appsStore } from '#lib/stores/apps-store.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import { globalSettingsStore } from '#lib/stores/global-settings.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import { homeNavigation, showWorkspaces } from '#lib/home/navigation.svelte.js';
import RotationRail from './RotationRail.svelte';
import VoiceCallBar from './VoiceCallBar.svelte';
import ActiveSessionBar from './ActiveSessionBar.svelte';
import SessionRotationControls from './SessionRotationControls.svelte';

const { rotation, launcher, mobile } = vi.hoisted(() => ({
  rotation: { snapshot: {} as RotationSnapshot, idle: false, act: vi.fn(async () => true), close: vi.fn(), select: vi.fn(), openOverview: vi.fn() },
  launcher: vi.fn(),
  mobile: vi.fn(() => true),
}));
vi.mock('#lib/stores/rotation.svelte.js', () => ({ rotation }));
vi.mock('#lib/launcher/rotation-launcher.js', () => ({ openRotationLauncher: launcher }));
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport: mobile }));

const task = { id: 'export', name: 'History export', token: 'all-unarchived', allDone: true, remaining: 2 };
const incompleteTask = { ...task, remaining: 1, taskGoalComplete: false };
const mounted: Array<ReturnType<typeof mount>> = [];

function add(sessionId: string, phase: RotationRow['phase'], minutes: number, options: Partial<RotationRow> = {}) {
  const workspacePath = `/w/${sessionId}`;
  sessionRegistry.addSession(sessionId, workspacePath, 'Workspace');
  sessionRegistry.sessions[sessionId].sessionName = sessionId;
  rotation.snapshot.rows.push({ sessionId, workspacePath, phase, revision: 'observed', since: Date.now() - minutes * 60_000, ...options });
}

async function render(component: Component = ActiveSessionBar, target: HTMLElement = document.body) {
  rotation.snapshot.rows.sort((a, b) => a.since - b.since);
  mounted.push(mount(component, { target }));
  await tick();
}

function button(name: string, root: ParentNode = document.body) {
  const found = [...root.querySelectorAll<HTMLElement>('button, [role=menuitem]')].find(
    (el) => !el.closest('[aria-hidden=true]') && (el.getAttribute('aria-label') === name || el.textContent?.trim() === name),
  );
  if (!found) {
    throw new Error(`No action “${name}” in ${root.textContent}`);
  }
  return found;
}

async function click(name: string) {
  button(name).click();
  await tick();
}

function press(key: string, options?: KeyboardEventInit) {
  return document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }));
}

function pointer(el: HTMLElement, type: string, x = 150, y = 100) {
  el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, pointerType: 'touch', clientX: x, clientY: y }));
}

async function swipe(name: string, dx: number, dy = 0) {
  const el = button(name);
  pointer(el, 'pointerdown');
  pointer(el, 'pointermove', 150 + dx, 100 + dy);
  pointer(el, 'pointerup', 150 + dx, 100 + dy);
  await tick();
}

beforeEach(() => {
  vi.clearAllMocks();
  homeNavigation.target = undefined;
  homeNavigation.focusManager = false;
  desktopPanes.leftExpanded = false;
  mobile.mockReturnValue(true);
  vi.stubGlobal('matchMedia', () => ({ matches: mobile(), addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(connection, 'send').mockImplementation(async (command) => ({ id: 'test', success: true, data: command.type === 'list_session_invitees' ? { users: ['Ada'] } : {} }));
  rotation.idle = false;
  rotation.snapshot = { autoAdvance: true, rows: [], tasks: [], archives: [] };
});

afterEach(async () => {
  vi.useRealTimers();
  for (const instance of mounted.splice(0)) {
    await unmount(instance);
  }
  appsStore.reset();
  for (const sessionId of Object.keys(sessionRegistry.sessions)) {
    sessionRegistry.clearSubagentRoot(sessionId);
    sessionRegistry.removeSession(sessionId);
    connection.removeSubscribedSession(sessionId);
  }
  sessionRegistry.applyUserSessionFacts({ order: [], selectedSessionId: null, orderVersion: 0 });
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await drainBodyScrollLockCleanup();
});

describe('session rotation', () => {
  it.each([true, false])('can start a queue call without any sessions and cancel from the global bar (mobile: %s)', async (isMobile) => {
    mobile.mockReturnValue(isMobile);
    vi.spyOn(serverCapabilities, 'voice', 'get').mockReturnValue(true);
    await render((await import('../../routes/+page.svelte')).default);
    await render(VoiceCallBar);
    const binding = Promise.withResolvers<PimoteResponse>();
    vi.mocked(connection.send).mockImplementation(async (command) => (command.type === 'call_bind' ? binding.promise : { id: 'test', success: true }));

    expect(document.querySelector('[aria-label="Call"]')).toBeNull();
    if (isMobile) {
      await swipe('New session', 0, -50);
    } else {
      await render(RotationRail);
    }
    await click('Call');
    expect(document.querySelector('[aria-label="Voice call"]')?.textContent).toContain('Work queue');
    await click('Mute microphone');
    expect(button('Unmute microphone')).toBeDefined();
    await click('Hang up');
    binding.resolve({ id: 'test', success: true, data: { sessionId: 'home~manager', webrtcSignalUrl: 'wss://speechmux/signal' } });
    const bind = vi.mocked(connection.send).mock.calls.find(([command]) => command.type === 'call_bind')?.[0];
    expect(bind).toEqual({ type: 'call_bind', queue: true, id: expect.any(String) });
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'call_end', sessionId: 'home~manager', bindId: bind?.id })));
    if (isMobile) {
      await swipe('New session', 0, -50);
    }
    expect(button('Call')).toBeDefined();
    expect(sessionRegistry.viewedSessionId).toBeNull();
  });

  it('previews the next unparked draft when reviews are cleared', async () => {
    add('Busy', 'working', 4);
    add('Later', 'draft', 30, { park: { kind: 'manual' } });
    add('Idea', 'draft', 5);
    sessionRegistry.switchTo('Busy');
    await render();
    expect(button('Next: Idea').textContent).toMatch(/1 draft.*Idea/);
    await click('Next: Idea');
    expect(rotation.select).toHaveBeenCalledWith('Idea');
  });

  it('opens New when only the current session is ready', async () => {
    add('Reading', 'waiting', 10);
    sessionRegistry.switchTo('Reading');
    await render();
    expect(button('New session').textContent).toContain('New…');
    await click('New session');
    expect(launcher).toHaveBeenCalledOnce();
    expect(rotation.select).not.toHaveBeenCalled();
  });

  it('cycles through parked sessions and returns to priority work on a center tap', async () => {
    add('Review', 'waiting', 1);
    add('First', 'done', 10, { park: { kind: 'manual' } });
    add('Ready', 'done', 8);
    add('Second', 'waiting', 5, { park: { kind: 'manual' } });
    add('Third', 'draft', 2, { park: { kind: 'manual' } });
    sessionRegistry.switchTo('Review');
    await render();
    for (const name of ['First', 'Second', 'Third', 'First']) {
      rotation.select.mockImplementationOnce((id: string) => sessionRegistry.switchTo(id));
      await click('Next parked session');
      expect(rotation.select).toHaveBeenLastCalledWith(name);
    }
    await click('Next: Ready');
    expect(rotation.select).toHaveBeenLastCalledWith('Ready');
  });

  it('opens a finished review ahead of a draft', async () => {
    add('Idea', 'draft', 10);
    add('Finished', 'done', 3);
    sessionRegistry.goHome();
    await render();
    await click('Next: Finished');
    expect(rotation.select).toHaveBeenCalledExactlyOnceWith('Finished');
  });

  it('previews Done ahead of older waiting work; switches among sheets without selecting a session', async () => {
    add('Reading', 'waiting', 25);
    add('Recent', 'waiting', 3);
    add('Oldest', 'waiting', 12);
    add('Finished', 'done', 1);
    add('Busy', 'working', 4);
    add('Later', 'waiting', 30, { park: { kind: 'sessions', sessionIds: ['Busy'] } });
    sessionRegistry.switchTo('Reading');
    await render();
    expect(button('Next: Finished').textContent).toMatch(/1m.*1 done.*Finished/);
    await swipe('Next: Finished', 0, -50);
    const sheet = document.querySelector('[role="dialog"]')!;
    expect(sheet.textContent).toMatch(/Recent.*Oldest.*Reading.*Finished/);
    expect(sheet.textContent).not.toMatch(/Later|Busy/);
    expect(button('Reading').getAttribute('aria-current')).toBe('true');
    await swipe('Next parked session', 0, -50);
    expect(sheet.textContent).toContain('Until archived: Busy');
    expect(sheet.textContent).not.toMatch(/Finished|Reading/);
    await swipe('Next: Finished', 0, -50);
    expect(rotation.select).not.toHaveBeenCalled();
    rotation.select.mockImplementationOnce((id: string) => sessionRegistry.switchTo(id));
    await click('Finished');
    expect(rotation.select).toHaveBeenCalledWith('Finished');
    expect(button('Next: Reading').textContent).toMatch(/25m.*3 waiting.*Reading/);
    await swipe('Next: Reading', 0, -50);
    await click('New…');
    expect(launcher).toHaveBeenCalledOnce();
  });

  function attachChild(child: string) {
    sessionRegistry.handleEvent({
      type: 'subagent_view_snapshot',
      sessionId: 'Root',
      childSessionId: `child-${child}`,
      path: [child],
      incarnation: child,
      viewCursor: 1,
      state: {
        sessionId: `child-${child}`,
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: true,
        messageCount: 1,
      },
      messages: [],
    });
  }

  it.each([false, true])('holds and releases only the viewed child’s results (mobile: %s)', async (isMobile) => {
    mobile.mockReturnValue(isMobile);
    add('Root', 'working', 1);
    sessionRegistry.switchTo('Root');
    const node = {
      path: ['worker'],
      incarnation: 'worker',
      sessionId: 'child-worker',
      state: 'running' as const,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
      channels: [],
      waitingFor: [],
      hasSubgroup: false,
      held: false,
    };
    sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: 'Root', sequence: 1, ready: true, nodes: [node] });
    attachChild('worker');
    sessionRegistry.selectSubagentView('Root', ['worker']);
    await render(SessionRotationControls);
    if (isMobile) {
      expect(document.querySelector('[aria-label="Hold results"]')).toBeNull();
      await swipe('Lock session', 0, -50);
    }
    expect(button('Park for 1h')).toBeDefined();
    await click('Hold results');
    const command = { type: 'subagent_set_hold', sessionId: 'Root', path: ['worker'], incarnation: 'worker' };
    expect(connection.send).toHaveBeenCalledWith({ ...command, held: true });
    sessionRegistry.handleEvent({ type: 'subagent_event', sessionId: 'Root', sequence: 2, cursor: 2, kind: 'node_updated', node: { ...node, held: true } });
    await tick();
    if (isMobile) {
      await swipe('Lock session', 0, -50);
    }
    expect(button('Release hold').getAttribute('aria-pressed')).toBe('true');
    await click('Release hold');
    expect(connection.send).toHaveBeenCalledWith({ ...command, held: false });
    sessionRegistry.selectSubagentView('Root', null);
    await tick();
    if (isMobile) {
      await swipe('Lock session', 0, -50);
    }
    expect(document.querySelector('[aria-label="Release hold"]')).toBeNull();
    expect(rotation.act).not.toHaveBeenCalled();
  });

  async function openParkingOptions() {
    if (mobile()) {
      await swipe('Lock session', 0, -50);
      await swipe('Park for 1h', 0, -50);
    } else {
      await click('Parking options');
    }
  }

  it.each([false, true])('Mod+L toggles the current session lock while typing (locked: %s)', async (locked) => {
    mobile.mockReturnValue(false);
    add('Other', 'waiting', 5);
    add('Review', 'waiting', 1, { locked });
    sessionRegistry.switchTo('Review');
    await render(SessionRotationControls);
    const composer = document.createElement('textarea');
    document.body.append(composer);
    composer.focus();
    const press = new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, cancelable: true });
    composer.dispatchEvent(press);
    composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, repeat: true }));
    expect(press.defaultPrevented).toBe(true);
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'lock', sessionId: 'Review', locked: !locked });
  });

  it('quick parks once for the configured duration and leaves Print alone', async () => {
    vi.useFakeTimers();
    mobile.mockReturnValue(false);
    rotation.snapshot.parkMinutes = 45;
    add('Review', 'waiting', 1);
    sessionRegistry.switchTo('Review');
    await render(SessionRotationControls);
    const press = (shiftKey: boolean, repeat = false) => {
      const event = new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, shiftKey, repeat, bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(press(false)).toBe(false);
    expect(press(true)).toBe(true);
    press(true, true);
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', sessionId: 'Review', park: { kind: 'until', at: Date.now() + 45 * 60_000 } });
  });

  it('reveals Lock and Park above Abort without aborting, and collapses after an action', async () => {
    add('Busy', 'working', 1);
    sessionRegistry.switchTo('Busy');
    const onabort = vi.fn();
    mounted.push(mount(SessionRotationControls, { target: document.body, props: { onabort } }));
    await tick();
    const abort = button('Abort');
    expect(document.querySelectorAll('button')).toHaveLength(1);
    await swipe('Abort', 0, -50);
    abort.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(onabort).not.toHaveBeenCalled();
    expect(button('Park for 1h')).toBeDefined();
    await click('Lock session');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'lock', sessionId: 'Busy', locked: true });
    expect(document.querySelectorAll('button')).toHaveLength(1);
    await click('Abort');
    expect(onabort).toHaveBeenCalledOnce();
  });

  it('dismisses the expanded actions on an outside press or Escape', async () => {
    add('Review', 'waiting', 1);
    sessionRegistry.switchTo('Review');
    await render(SessionRotationControls);
    await swipe('Lock session', 0, -50);
    pointer(document.body, 'pointerdown');
    await tick();
    expect(document.querySelector('[aria-label="Park for 1h"]')).toBeNull();
    await swipe('Lock session', 0, -50);
    button('Park for 1h').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await tick();
    expect(document.querySelector('[aria-label="Park for 1h"]')).toBeNull();
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it('parks for one hour on tap even without other sessions or tasks', async () => {
    vi.useFakeTimers();
    add('Review', 'waiting', 1);
    sessionRegistry.switchTo('Review');
    await render(SessionRotationControls);
    await swipe('Lock session', 0, -50);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await click('Park for 1h');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', sessionId: 'Review', park: { kind: 'until', at: Date.now() + 3_600_000 } });
  });

  it.each([
    ['Park for 30m', new Date(2026, 11, 31, 16, 30)],
    ['Park for 2h', new Date(2026, 11, 31, 18)],
  ] as const)('parks directly from parking options: %s', async (shortcut, expected) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 16));
    rotation.snapshot.parkMinutes = 45;
    add('Review', 'waiting', 1);
    sessionRegistry.switchTo('Review');
    await render(SessionRotationControls);
    await swipe('Lock session', 0, -50);
    await swipe('Park for 45m', 0, -50);
    await click(shortcut);
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', sessionId: 'Review', park: { kind: 'until', at: expected.getTime() } });
  });

  it('offers indefinite parking as an explicit choice in parking options', async () => {
    mobile.mockReturnValue(false);
    add('Review', 'waiting', 1);
    sessionRegistry.switchTo('Review');
    await render(SessionRotationControls);
    await openParkingOptions();
    await click('Until I unpark');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', sessionId: 'Review', park: { kind: 'manual' } });
  });

  async function openCustomParking(device: 'desktop' | 'mobile') {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 15, 16));
    mobile.mockReturnValue(device === 'mobile');
    add('Review', 'waiting', 1);
    sessionRegistry.switchTo('Review');
    await render(SessionRotationControls);
    await openParkingOptions();
  }

  async function fill(label: string, value: string) {
    const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
  }

  it('validates shorthand and starts the duration when parking, not when opening the dialog', async () => {
    await openCustomParking('desktop');
    await fill('Duration', '1h nope');
    await click('Park for duration');
    expect(rotation.act).not.toHaveBeenCalled();
    await fill('Duration', '2h15m');
    vi.setSystemTime(new Date(2026, 11, 15, 16, 5));
    await click('Park for 2h 15m');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', sessionId: 'Review', park: { kind: 'until', at: new Date(2026, 11, 15, 18, 20).getTime() } });
  });

  it('keeps the mobile shorthand when returning from the calendar', async () => {
    await openCustomParking('mobile');
    await fill('Duration', '1d 45m');
    await click('Park until a date and time');
    expect(document.querySelector('input[aria-label="Duration"]')).toBeNull();
    await click('Back');
    await click('Park for 1d 45m');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', sessionId: 'Review', park: { kind: 'until', at: new Date(2026, 11, 16, 16, 45).getTime() } });
  });

  it('rejects an elapsed local time and parks until the chosen calendar day', async () => {
    await openCustomParking('mobile');
    await click('Park until a date and time');
    const chooseDay = async (day: string) => {
      const days = document.querySelectorAll<HTMLElement>('[role=grid] [role=button]');
      [...days].find((el) => el.textContent.trim() === day)!.click();
      await tick();
    };
    await chooseDay('15');
    expect(button('Park session').hasAttribute('disabled')).toBe(true);
    await chooseDay('20');
    const hour = document.querySelector<HTMLElement>('[role=spinbutton]')!;
    hour.focus();
    hour.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    await tick();
    await click('Park session');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', sessionId: 'Review', park: { kind: 'until', at: new Date(2026, 11, 20, 10).getTime() } });
  });

  function option(name: string) {
    return [...document.querySelectorAll<HTMLInputElement>('label input[type=checkbox]')].find((input) => input.closest('label')!.textContent.trim() === name)!;
  }

  it.each(['mobile', 'desktop'])('keeps task and session choices across search and calendar navigation on %s', async (device) => {
    mobile.mockReturnValue(device === 'mobile');
    add('Review', 'waiting', 1);
    add('Build', 'working', 2);
    add('Write docs', 'working', 3, { task });
    rotation.snapshot.tasks = [{ ...task, primary: '/repo', path: '/docs' }];
    sessionRegistry.switchTo('Review');
    await render(SessionRotationControls);
    await openParkingOptions();
    option('Build').click();
    await fill('Find a task or session', 'write');
    expect(option('Build')).toBeUndefined();
    option(task.name).click();
    await tick();
    expect(option('Write docs').checked).toBe(true);
    await click('Park until a date and time');
    expect(option(task.name)).toBeUndefined();
    button('Back').focus();
    press('Escape');
    await tick();
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Find a task or session"]')!;
    expect(search.value).toBe('write');
    search.focus();
    press('Escape');
    await tick();
    expect(search.value).toBe('');
    expect(option('Build').checked).toBe(true);
    await click('Park');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({
      op: 'park',
      sessionId: 'Review',
      park: { kind: 'mixed', sessionIds: ['Build'], taskIds: [task.id] },
    });
  });

  it('narrows a selected task to the remaining sessions when one child is unchecked', async () => {
    add('Review', 'waiting', 1);
    add('Build', 'working', 2, { task });
    add('Test', 'working', 3, { task });
    rotation.snapshot.tasks = [{ ...task, primary: '/repo', path: '/docs' }];
    sessionRegistry.switchTo('Review');
    await render(SessionRotationControls);
    await openParkingOptions();
    option(task.name).click();
    await tick();
    option('Build').click();
    await tick();
    expect(option(task.name).indeterminate).toBe(true);
    expect(option('Test').checked).toBe(true);
    await click('Park');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', sessionId: 'Review', park: { kind: 'sessions', sessionIds: ['Test'] } });
  });

  it('parks until another session in the same task is archived', async () => {
    add('Review', 'waiting', 1, { task });
    add('Build', 'working', 2, { task });
    sessionRegistry.switchTo('Review');
    await render(SessionRotationControls);
    await openParkingOptions();
    expect(option(task.name)).toBeUndefined();
    option('Build').click();
    await tick();
    await click('Park');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'park', sessionId: 'Review', park: { kind: 'sessions', sessionIds: ['Build'] } });
  });

  it('locks on tap and reveals Park on hold, excluding its own task and allowing multiple dependencies', async () => {
    vi.useFakeTimers();
    add('Review', 'waiting', 1, { task });
    sessionRegistry.switchTo('Review');
    rotation.snapshot.tasks = [task, { id: 'docs', name: 'Docs' }, { id: 'test', name: 'Tests' }].map(({ id, name }) => ({ id, name, primary: '/repo', path: `/repo/${id}` }));
    await render(SessionRotationControls);
    await click('Lock session');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'lock', sessionId: 'Review', locked: true });
    const lock = button('Lock session');
    pointer(lock, 'pointerdown');
    await vi.advanceTimersByTimeAsync(650);
    pointer(lock, 'pointerup');
    lock.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    await tick();
    expect(rotation.act).toHaveBeenCalledOnce();
    await swipe('Park for 1h', 0, -50);
    expect(button('Park').matches(':disabled')).toBe(true);
    expect(document.body.textContent).not.toContain(task.name);
    for (const label of ['Docs', 'Tests']) {
      const option = [...document.querySelectorAll('label')].find((el) => el.textContent?.includes(label));
      expect(option).toBeDefined();
      option!.click();
      await tick();
    }
    await click('Park');
    expect(rotation.act).toHaveBeenLastCalledWith({ op: 'park', sessionId: 'Review', park: { kind: 'tasks', taskIds: ['docs', 'test'] } });
  });

  it.each(['swipe', 'keyboard', 'menu'])('unparks from the %s menu without toggling the lock', async (method) => {
    add('Later', 'working', 3, { park: { kind: 'manual' }, locked: true });
    sessionRegistry.switchTo('Later');
    await render(method === 'menu' ? ActiveSessionBar : SessionRotationControls);
    if (method === 'swipe') {
      await swipe('Unlock session', 0, -36);
    } else if (method === 'keyboard') {
      button('Unlock session').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      await tick();
    } else {
      await swipe('New session', 0, -50);
      await click('Current session actions');
    }
    expect(rotation.act).not.toHaveBeenCalled();
    await click('Unpark session');
    expect(document.querySelector('[data-rotation-menu]')).toBeNull();
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', sessionId: 'Later', park: null });
  });

  it('offers Close without an empty invite action on a long-pressed row', async () => {
    vi.useFakeTimers();
    vi.mocked(connection.send).mockResolvedValue({ id: 'test', success: true, data: { users: [] } });
    add('Busy', 'done', 2);
    await render();
    await swipe('Next: Busy', 0, -50);
    pointer(button('Busy'), 'pointerdown');
    await vi.advanceTimersByTimeAsync(650);
    expect(connection.send).toHaveBeenCalledWith({ type: 'list_session_invitees', sessionId: 'Busy' });
    expect(document.body.textContent).not.toContain('Invite to chat');
    await click('Close session');
    expect(rotation.close).toHaveBeenCalledWith('Busy');
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it('offers Close and Park without destructive session actions for an Agent', async () => {
    add('Ada', 'working', 2, { durable: true });
    sessionRegistry.switchTo('Ada');
    await render();
    await swipe('New session', 0, -50);
    await click('Current session actions');
    expect(document.body.textContent).not.toMatch(/archive|Delete session|Invite to chat/i);
    expect(button('Park session…')).toBeDefined();
    await click('Close session');
    expect(rotation.close).toHaveBeenCalledWith('Ada');
  });

  it.each([-130, 130])('closes an Agent chat with a horizontal swipe (%i) without archiving', async (dx) => {
    add('Ada', 'waiting', 2, { durable: true });
    await render();
    await swipe('Next: Ada', 0, -50);
    await swipe('Ada', dx);
    expect(rotation.close).toHaveBeenCalledExactlyOnceWith('Ada');
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it.each([true, false])('offers only Close chat for a completed Agent request (mobile: %s)', async (isMobile) => {
    mobile.mockReturnValue(isMobile);
    add('Ada', 'done', 2, { durable: true });
    sessionRegistry.switchTo('Ada');
    await render();
    const completion = document.querySelector('[aria-label="Session completion"]')!;
    expect(completion.textContent).toContain('Marked done');
    expect([...completion.querySelectorAll('button, a')]).toEqual([button('Close chat')]);
    await click('Close chat');
    expect(rotation.close).toHaveBeenCalledExactlyOnceWith('Ada');
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it('offers abort and archive for a session waiting on a tool dialog', async () => {
    add('Question', 'waiting', 2);
    sessionRegistry.sessions.Question.isStreaming = true;
    sessionRegistry.switchTo('Question');
    await render();
    await swipe('New session', 0, -50);
    await click('Current session actions');
    await click('Abort and archive');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'archive', sessionId: 'Question', scope: 'session', abort: true, revision: 'observed' });
  });

  it('requires a tap to abort a parked run from the queue, never its entire task', async () => {
    add('Busy', 'working', 2, { park: { kind: 'manual' }, task: { ...task, remaining: 1, allDone: false } });
    sessionRegistry.switchTo('Busy');
    await render();
    await swipe('Next parked session', 0, -50);
    await swipe('Busy', 130);
    expect(rotation.act).not.toHaveBeenCalled();
    await click('Abort and archive');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'archive', sessionId: 'Busy', scope: 'session', abort: true, revision: 'observed', token: task.token });
  });

  it('detaches on left swipes; archives a single session on right swipes but requires a tap for an entire task', async () => {
    add('Detach', 'done', 3);
    add('Archive one', 'done', 2);
    add('Last', 'done', 1, { task: { ...task, remaining: 1 } });
    add('Unfinished', 'done', 4, { task: incompleteTask });
    await render();
    await swipe('Next: Unfinished', 0, -50);
    await swipe('Detach', -130);
    expect(rotation.close).toHaveBeenCalledWith('Detach');
    await swipe('Archive one', 130);
    expect(rotation.act).toHaveBeenCalledWith({ op: 'archive', sessionId: 'Archive one', scope: 'session', revision: 'observed' });
    await swipe('Unfinished', 130);
    expect(rotation.act).toHaveBeenLastCalledWith({ op: 'archive', sessionId: 'Unfinished', scope: 'session', revision: 'observed', token: task.token });
    await swipe('Last', 130);
    expect(rotation.act).toHaveBeenCalledTimes(2);
    await click('Archive task');
    expect(rotation.act).toHaveBeenLastCalledWith({ op: 'archive', sessionId: 'Last', scope: 'task', revision: 'observed', token: task.token });
    expect(rotation.select).not.toHaveBeenCalled();
  });

  it.each([
    [false, 2, ['Archive session']],
    [true, 2, ['Archive session', 'Archive entire task (2 sessions)']],
    [true, 1, ['Archive session', 'Archive entire task']],
  ] as const)('offers safe completion choices for allDone=%s with %s remaining, even when siblings are not open', async (allDone, remaining, expected) => {
    add('Finished', 'done', 4, { task: { ...task, allDone, remaining } });
    sessionRegistry.switchTo('Finished');
    await render();
    const choices = [...document.querySelectorAll('button')].flatMap((el) => {
      const text = el.getAttribute('aria-label') ?? el.textContent.trim();
      return text.startsWith('Archive') ? [text] : [];
    });
    expect(choices).toEqual(expected);
    await click(expected.at(-1)!);
    expect(rotation.act).toHaveBeenCalledWith(expect.objectContaining({ op: 'archive', sessionId: 'Finished', scope: allDone ? 'task' : 'session', token: task.token }));
  });

  it.each([
    { ...incompleteTask, taskGoalComplete: true },
    { ...task, taskGoalComplete: true },
  ])('keeps task archive visible when the goal is complete: %o', async (task) => {
    add('Finished', 'done', 4, { task });
    sessionRegistry.switchTo('Finished');
    await render();
    expect(button(task.remaining === 1 ? 'Archive entire task' : 'Archive entire task (2 sessions)')).toBeTruthy();
    expect(document.querySelector('[aria-label="Start new session"]')).toBeNull();
  });

  it('opens a new session in the unfinished task without closing or archiving the last Done session', async ({ onTestFinished }) => {
    connection.ready = true;
    onTestFinished(() => {
      connection.ready = false;
    });
    add('Finished', 'done', 4, { task: incompleteTask });
    sessionRegistry.switchTo('Finished');
    await render();
    expect(document.querySelector('[aria-label="Archive entire task"]')).toBeNull();
    vi.mocked(connection.send).mockResolvedValueOnce({ id: 'open', success: true, data: { sessionId: 'Next' } });
    await click('Start new session');
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/w/Finished' });
    expect(sessionRegistry.viewedSessionId).toBe('Next');
    expect(sessionRegistry.isActiveSession('Finished')).toBe(true);
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it.each([
    ['desktop', 1],
    ['desktop', 2],
    ['mobile swipe', 2],
    ['mobile keyboard', 1],
  ] as const)('keeps unfinished task archive in the menu on %s with %s sessions remaining', async (method, remaining) => {
    mobile.mockReturnValue(method !== 'desktop');
    add('Finished', 'done', 4, { task: { ...incompleteTask, remaining } });
    sessionRegistry.switchTo('Finished');
    await render();
    expect(document.querySelector('[aria-label^="Archive entire task"]')).toBeNull();
    expect(button('Start new session')).toBeTruthy();
    if (method === 'desktop') {
      button('Archive options').focus();
      press('Enter');
      await tick();
    } else {
      expect(document.querySelector('button[aria-label="Archive options"]')).toBeNull();
      const archive = button('Archive session');
      if (method === 'mobile swipe') {
        await swipe('Archive session', 0, -50);
        archive.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      } else {
        archive.focus();
        press('ArrowUp');
        await tick();
      }
    }
    expect(rotation.act).not.toHaveBeenCalled();
    await click(remaining === 1 ? 'Archive entire task' : 'Archive entire task (2 sessions)');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'archive', sessionId: 'Finished', scope: 'task', revision: 'observed', token: task.token });
  });

  it('still archives just the session on a tap for an unfinished task', async () => {
    add('Finished', 'done', 4, { task: incompleteTask });
    sessionRegistry.switchTo('Finished');
    await render();
    await click('Archive session');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'archive', sessionId: 'Finished', scope: 'session', revision: 'observed', token: task.token });
  });

  it.each([false, true])('shows and controls a shared task countdown from a sibling, held=%s', async (held) => {
    add('Sibling', 'done', 5, { task });
    sessionRegistry.switchTo('Sibling');
    rotation.snapshot.archives.push({ id: 'countdown', sessionIds: ['Other', 'Sibling'], by: 'Sam', scope: 'task', held, deadline: Date.now() + 12_000 });
    await render();
    expect(document.body.textContent?.replaceAll(/\s+/g, ' ')).toContain('Sam wants to archive the entire task “History export”');
    expect(document.body.textContent).not.toContain('Archive session');
    await click(held ? 'Resume' : 'Hold');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'control', id: 'countdown', action: held ? 'resume' : 'hold' });
    await click('Keep open');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'control', id: 'countdown', action: 'cancel' });
    await click('Archive now');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'control', id: 'countdown', action: 'now' });
  });

  it('keeps another session’s shared archive separate from the current desktop completion', async () => {
    mobile.mockReturnValue(false);
    add('Current', 'done', 5, { task });
    add('Draft labels', 'done', 4);
    sessionRegistry.switchTo('Current');
    rotation.snapshot.archives.push({ id: 'other', sessionIds: ['Draft labels'], by: 'Maya', scope: 'session', held: true, deadline: Date.now() + 10_000 });
    await render();
    const pending = document.querySelector('[aria-label="Pending archive"]')!;
    expect(pending.textContent?.replaceAll(/\s+/g, ' ')).toContain('Maya wants to archive the session “Draft labels”');
    expect(pending.textContent).toContain('Paused');
    await click('Keep open');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'control', id: 'other', action: 'cancel' });
    const completion = document.querySelector('[aria-label="Session completion"]')!;
    expect(completion.textContent).toContain('Marked done');
    expect(completion.textContent).not.toContain(task.name);
    await click('Archive entire task (2 sessions)');
    expect(rotation.act).toHaveBeenCalledWith(expect.objectContaining({ op: 'archive', scope: 'task', sessionId: 'Current', token: task.token }));
    await click('Resume');
    expect(rotation.act).toHaveBeenLastCalledWith({ op: 'control', id: 'other', action: 'resume' });
  });

  it.each([true, false])('focuses Archive session on desktop without stealing focus when a draft is cleared (automatic: %s)', async (automatic) => {
    mobile.mockReturnValue(false);
    add('Reading', 'waiting', 1);
    add('Finished', 'done', 4, { task });
    add('Last', 'done', 6, { task: { ...task, remaining: 1 } });
    sessionRegistry.switchTo('Reading');
    await render();
    const { default: InputBar } = await import('./InputBar.svelte');
    await render(InputBar);
    await tick();

    sessionRegistry.switchTo('Finished', { automatic });
    await tick();
    await tick();
    expect(document.activeElement).toBe(button('Archive session'));

    sessionRegistry.switchTo('Last', { automatic });
    await tick();
    await tick();
    expect(document.activeElement).toBe(button('Archive session'));
    const composer = document.querySelector<HTMLTextAreaElement>('#session-composer')!;
    composer.focus();
    composer.value = 'W';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(document.body.textContent).not.toContain('Marked done');
    composer.value = '';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(button('Archive entire task')).toBeTruthy();
    expect(document.activeElement).toBe(composer);
  });

  it('focuses Close chat on desktop and lets the user continue the Agent conversation without losing focus', async () => {
    mobile.mockReturnValue(false);
    add('Reading', 'waiting', 1);
    add('Ada', 'done', 2, { durable: true });
    sessionRegistry.sessions.Ada.durable = true;
    sessionRegistry.switchTo('Reading');
    await render();
    await render((await import('./InputBar.svelte')).default);
    sessionRegistry.switchTo('Ada', { automatic: true });
    await tick();
    await tick();
    const close = button('Close chat');
    expect(document.activeElement).toBe(close);
    expect(press(' ')).toBe(false);
    expect(press('Enter')).toBe(true);
    const composer = document.querySelector<HTMLTextAreaElement>('#session-composer')!;
    expect(composer.placeholder).toBe('Type to continue…');
    for (const key of ['Tab', 'ArrowDown']) {
      close.focus();
      press(key);
      expect(document.activeElement).toBe(composer);
    }
    composer.value = 'One more thing';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(document.querySelector('[aria-label="Session completion"]')).toBeNull();
    composer.value = '';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(button('Close chat')).toBeTruthy();
    expect(document.activeElement).toBe(composer);
    expect(rotation.close).not.toHaveBeenCalled();
  });

  it('blocks native Space activation but leaves Enter active on the Done Archive session button', async () => {
    mobile.mockReturnValue(false);
    add('Finished', 'done', 4);
    sessionRegistry.switchTo('Finished');
    await render();
    button('Archive session').focus();

    expect(press(' ')).toBe(false);
    expect(press('Enter')).toBe(true);
  });

  it('tabs through Done actions to the composer and jumps there with Down from any action', async ({ onTestFinished }) => {
    mobile.mockReturnValue(false);
    connection.ready = true;
    onTestFinished(() => {
      connection.ready = false;
    });
    add('Finished', 'done', 4, { task: incompleteTask });
    sessionRegistry.switchTo('Finished');
    await render();
    await render((await import('./InputBar.svelte')).default);
    const composer = document.getElementById('session-composer');
    const actions = ['Archive session', 'Archive options', 'Start new session', 'Compact and continue'].map((name) => button(name));
    actions[0].focus();
    for (const action of actions) {
      expect(document.activeElement).toBe(action);
      press('Tab');
    }
    expect(document.activeElement).toBe(composer);

    for (const action of actions) {
      action.focus();
      press('ArrowDown');
      await tick();
      expect(document.activeElement).toBe(composer);
    }
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it('links to the completed workspace review and compacts without sending a message', async ({ onTestFinished }) => {
    mobile.mockReturnValue(false);
    connection.status = 'connected';
    connection.ready = true;
    onTestFinished(() => {
      connection.ready = false;
      connection.status = 'disconnected';
    });
    add('Finished', 'done', 4);
    sessionRegistry.switchTo('Finished');
    vi.mocked(connection.send).mockImplementation(async (command) => ({
      id: 'ok',
      success: true,
      data: command.type === 'get_change_history_preview' ? { preview: { historyId: 'root', repositories: [{ label: '.', counts: null }] } } : {},
    }));
    await render((await import('../change-history/SessionChangesButton.svelte')).default);
    await render();
    await render((await import('./InputBar.svelte')).default);
    const composer = document.querySelector<HTMLTextAreaElement>('#session-composer')!;
    expect(composer.placeholder).toBe('Type to continue…');
    const review = document.querySelector('[aria-label="Session completion"] a');
    expect(review?.textContent).toContain('Review changes');
    expect(review?.getAttribute('href')).toBe('/change-history/Finished/root');
    expect(vi.mocked(connection.send).mock.calls.filter(([command]) => command.type === 'get_change_history_preview')).toHaveLength(1);
    button('Compact and continue').focus();
    press('Tab');
    expect(document.activeElement).toBe(review);
    press('Tab');
    expect(document.activeElement).toBe(composer);
    await click('Compact and continue');
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'compact', sessionId: 'Finished' }));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
    expect(document.querySelector('[aria-label="Session completion"]')).toBeNull();
    expect(document.activeElement).toBe(composer);
    expect(composer.placeholder).toBe('Message the agent…');
  });

  it('restores mobile Done actions when compaction is rejected', async ({ onTestFinished }) => {
    connection.ready = true;
    onTestFinished(() => {
      connection.ready = false;
    });
    add('Finished', 'done', 4);
    sessionRegistry.switchTo('Finished');
    await render();
    await render((await import('./InputBar.svelte')).default);
    const composer = document.querySelector<HTMLTextAreaElement>('#session-composer')!;
    expect(composer.placeholder).toBe('Type to continue…');
    const pending = Promise.withResolvers<void>();
    vi.mocked(connection.send).mockImplementationOnce(async () => {
      await pending.promise;
      return { id: 'failed', success: false, error: 'Already compacted' };
    });
    await click('Compact and continue');
    expect(document.body.textContent).not.toContain('Marked done');
    pending.resolve();
    await vi.waitFor(() => expect(button('Archive session')).toBeTruthy());
    expect(composer.placeholder).toBe('Type to continue…');
  });

  it.for([
    { durable: undefined, action: 'Archive session' },
    { durable: true as const, action: 'Close chat' },
  ])('hides $action during a follow-up until the session is marked done again', async ({ durable, action }, { onTestFinished }) => {
    connection.ready = true;
    onTestFinished(() => {
      connection.ready = false;
    });
    add('Finished', 'done', 4, { durable });
    sessionRegistry.sessions.Finished.durable = durable;
    sessionRegistry.switchTo('Finished');
    await render();
    await render((await import('./InputBar.svelte')).default);
    const composer = document.querySelector<HTMLTextAreaElement>('#session-composer')!;
    composer.value = 'One last edit';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(document.querySelector('[aria-label="Session completion"]')).toBeNull();
    composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await tick();
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'One last edit' }));
    expect(composer.value).toBe('');
    expect(document.body.textContent).not.toContain('Marked done');
    expect(document.body.textContent).not.toContain(action);
    add('Other', 'waiting', 1);
    sessionRegistry.switchTo('Other');
    await tick();
    rotation.snapshot.rows[0].revision = 'new-completion';
    sessionRegistry.switchTo('Finished');
    await tick();
    expect(button(action)).toBeTruthy();
  });

  it('restores Done actions when a rejected follow-up is cleared', async ({ onTestFinished }) => {
    connection.ready = true;
    onTestFinished(() => {
      connection.ready = false;
    });
    add('Finished', 'done', 4);
    sessionRegistry.sessions.Finished.chat = { participants: ['Ada'], pending: [] };
    sessionRegistry.switchTo('Finished');
    await render();
    await render((await import('./InputBar.svelte')).default);
    const composer = document.querySelector<HTMLTextAreaElement>('#session-composer')!;
    composer.value = 'Try again';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    const pending = Promise.withResolvers<void>();
    vi.mocked(connection.send).mockImplementation(async (command) => {
      if (command.type !== 'submit_chat_message') {
        return { id: 'ok', success: true };
      }
      await pending.promise;
      return { id: 'rejected', success: false, error: 'Rejected' };
    });
    composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await tick();
    expect(composer.value).toBe('');
    expect(document.body.textContent).not.toContain('Marked done');
    pending.resolve();
    await vi.waitFor(() => expect(composer.value).toBe('Try again'));
    composer.value = '';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(button('Archive session')).toBeTruthy();
  });

  it('keeps the workspace tree collapsed on hover until navigation is explicitly expanded', async () => {
    mobile.mockReturnValue(false);
    add('Review', 'waiting', 1);
    await render(RotationRail);
    const navigation = document.querySelector<HTMLElement>('aside[aria-label="Navigation"]')!;
    const search = navigation.querySelector('[aria-label="Search workspaces"]')!;
    const treeHidden = () => !!search.closest('[aria-hidden=true]');
    const railWidth = desktopPanes.widths.left;
    expect(navigation.querySelector('[aria-label="Work queue"]')).toBeNull();
    expect(treeHidden()).toBe(true);

    const toggle = button('Expand navigation');
    toggle.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
    await tick();
    expect(treeHidden()).toBe(true);
    expect(desktopPanes.widths.left).toBe(railWidth);

    toggle.focus();
    await click('Expand navigation');
    expect(document.activeElement).toBe(button('Collapse navigation'));
    expect(treeHidden()).toBe(false);
    expect(desktopPanes.widths.left).toBeGreaterThan(railWidth);
    await click('Collapse navigation');
    expect(treeHidden()).toBe(true);
    expect(desktopPanes.widths.left).toBe(railWidth);
  });

  it.each(['Escape', 'ArrowLeft'])('returns from session actions with %s without changing the draft or session', async (back) => {
    mobile.mockReturnValue(false);
    add('Review', 'waiting', 4);
    add('Recent', 'waiting', 1);
    sessionRegistry.switchTo('Review');
    await render();
    await render((await import('./InputBar.svelte')).default);
    const composer = document.querySelector<HTMLTextAreaElement>('#session-composer')!;
    composer.focus();
    composer.value = 'Draft';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    composer.setSelectionRange(1, 1);
    expect(press('ArrowLeft')).toBe(true);
    composer.setSelectionRange(0, 1);
    expect(press('ArrowLeft')).toBe(true);
    composer.setSelectionRange(0, 0);
    expect(press('ArrowLeft', { shiftKey: true })).toBe(true);
    expect(press('ArrowLeft', { isComposing: true })).toBe(true);
    expect(document.activeElement).toBe(composer);
    press('ArrowLeft');
    expect(document.activeElement).toBe(button('Review'));
    press('ArrowDown');
    expect(document.activeElement).toBe(button('Recent'));
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    // jsdom has no layout, so the popover would treat every button as hidden.
    vi.spyOn(HTMLButtonElement.prototype, 'getClientRects').mockReturnValue([new DOMRect(0, 0, 100, 40)] as unknown as DOMRectList);
    press('ArrowRight');
    await tick();
    const menu = document.querySelector('[role="dialog"][aria-label="Recent"]')!;
    const invite = await vi.waitFor(() => button('Invite to chat', menu));
    expect(document.activeElement).toBe(button('Archive session', menu));
    press('ArrowDown');
    expect(document.activeElement).toBe(invite);
    press('ArrowUp');
    expect(document.activeElement).toBe(button('Archive session', menu));
    press(back);
    await vi.waitFor(() => expect(menu.isConnected).toBe(false));
    expect(document.activeElement).toBe(button('Recent'));
    press('Tab');
    expect(document.activeElement).toBe(composer);
    expect(composer.value).toBe('Draft');
    expect(rotation.select).not.toHaveBeenCalled();
  });

  it('keeps the Home drawers open independently while composing until each is minimized', async () => {
    mobile.mockReturnValue(false);
    add('Review', 'waiting', 1);
    sessionRegistry.goHome();
    vi.spyOn(serverCapabilities, 'apps', 'get').mockReturnValue(true);
    appsStore.handleEvent({
      type: 'apps_changed',
      apps: [{ slug: 'notes', title: 'Notes', target: 'http://127.0.0.1:4173', url: 'https://notes.example.com', createdAt: '2026-06-01', updatedAt: '2026-06-01' }],
      sync: { status: 'synced' },
    });
    await render((await import('../../routes/+page.svelte')).default);
    await click('Work queue');
    await click('Apps');
    const composer = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Manager"]')!;
    pointer(composer, 'pointerdown');
    composer.focus();
    composer.click();
    await tick();
    expect(button('Review')).toBeDefined();
    expect(document.querySelector('a[href="https://notes.example.com"]')).not.toBeNull();
    expect(document.querySelector('button[aria-label="Work queue"], button[aria-label="Apps"]')).toBeNull();

    await click('Minimize work queue');
    expect(document.activeElement).toBe(button('Work queue'));
    expect(document.querySelector('nav[aria-label="Work queue"]')).toBeNull();
    await click('Minimize apps');
    expect(document.activeElement).toBe(button('Apps'));
    expect(document.querySelector('a[href="https://notes.example.com"]')).toBeNull();
  });

  it('opens the work queue from the Manager draft without switching sessions', async () => {
    mobile.mockReturnValue(false);
    add('Review', 'waiting', 1);
    sessionRegistry.goHome();
    const main = document.createElement('main');
    document.body.append(main);
    await render((await import('../../routes/+page.svelte')).default, main);
    expect(button('Work queue').getAttribute('aria-expanded')).toBe('false');
    await click('Work queue');
    expect(document.activeElement).toBe(button('Review'));
    expect(rotation.select).not.toHaveBeenCalled();
    await click('Review');
    expect(rotation.select).toHaveBeenCalledWith('Review');
  });

  it.each(['bottom', 'top'] as const)('orders the desktop queue with priority at the %s', async (position) => {
    mobile.mockReturnValue(false);
    rotation.snapshot.queuePriorityPosition = position;
    add('Recent', 'done', 2);
    add('First', 'done', 6);
    add('Reading', 'waiting', 12);
    sessionRegistry.switchTo('Reading');
    await render();
    const queue = document.querySelector('nav[aria-label="Work queue"]')!;
    expect(queue.textContent).toMatch(position === 'top' ? /First.*Recent.*Reading/ : /Reading.*Recent.*First/);
  });

  it.each(['bottom', 'top'] as const)('orders the mobile queue with priority at the %s without changing Next', async (position) => {
    rotation.snapshot.queuePriorityPosition = position;
    add('First', 'done', 4);
    add('Second', 'done', 1);
    add('Reading', 'waiting', 8);
    add('Question', 'waiting', 2);
    add('Idea', 'draft', 10);
    await render();
    await swipe('Next: First', 0, -50);
    const sheet = document.querySelector('[role="dialog"]')!;
    expect(sheet.textContent).toMatch(position === 'top' ? /First.*Second.*Reading.*Question.*Idea/ : /Idea.*Question.*Reading.*Second.*First/);
    await click('Next: First');
    expect(rotation.select).toHaveBeenCalledWith('First');
  });

  it('closes a draft directly from the desktop queue without switching sessions', async () => {
    mobile.mockReturnValue(false);
    add('Current', 'waiting', 1);
    add('Idea', 'draft', 2);
    sessionRegistry.switchTo('Current');
    await render();

    expect(button('Options for Current')).toBeTruthy();
    expect(document.querySelector('[aria-label="Options for Idea"]')).toBeNull();
    await click('Close session: Idea');
    expect(rotation.close).toHaveBeenCalledWith('Idea');
    expect(rotation.select).not.toHaveBeenCalled();
  });

  it('groups the desktop queue, switches child views, and closes a child without closing its parent', async () => {
    mobile.mockReturnValue(false);
    add('Finished', 'done', 20);
    add('Root', 'waiting', 1);
    sessionRegistry.switchTo('Root');
    for (const child of ['scout', 'worker']) {
      attachChild(child);
    }
    await render();
    expect(document.body.textContent).toMatch(/Waiting.*Root.*Done.*Finished/);
    expect(document.body.textContent).not.toMatch(/Working|Parked|Drafts/);
    button('Root').focus();
    press('ArrowDown');
    expect(document.activeElement).toBe(button('scout'));
    press('End');
    expect(document.activeElement).toBe(button('Finished'));
    press('ArrowUp');
    expect(document.activeElement).toBe(button('worker'));
    press('ArrowUp');
    expect(document.activeElement).toBe(button('scout'));
    press('Home');
    expect(document.activeElement).toBe(button('Root'));
    press('ArrowUp');
    expect(document.activeElement).toBe(button('Finished'));
    expect(rotation.select).not.toHaveBeenCalled();
    await click('worker');
    expect(sessionRegistry.getSelectedSubagentPath('Root')).toEqual(['worker']);
    await click('Root');
    expect(sessionRegistry.getSelectedSubagentPath('Root')).toBeNull();
    await click('Close view: scout');
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_close_view', sessionId: 'Root', path: ['scout'] }));
    expect(rotation.close).not.toHaveBeenCalled();
  });

  it('keeps desktop navigation available and targets the current session from the floating controls', async () => {
    mobile.mockReturnValue(false);
    add('Review', 'waiting', 1);
    add('Other', 'working', 2);
    sessionRegistry.switchTo('Review');
    await render();
    expect(document.querySelector('[aria-label="Session options"]')).toBeNull();

    rotation.snapshot.parkMinutes = 90;
    await render(SessionRotationControls);
    await click('Lock session');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'lock', sessionId: 'Review', locked: true });
    vi.useFakeTimers();
    await click('Park for 1h 30m');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(rotation.act).toHaveBeenCalledWith({ op: 'park', sessionId: 'Review', park: { kind: 'until', at: Date.now() + 90 * 60_000 } });
  });

  it('parks another session from its context menu without switching transcripts', async () => {
    vi.useFakeTimers();
    mobile.mockReturnValue(false);
    add('Current', 'waiting', 1);
    add('Review', 'working', 2);
    sessionRegistry.switchTo('Current');
    await render();
    button('Review').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 180 }));
    await tick();
    await click('Park session…');
    await click('Park for 30m');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', sessionId: 'Review', park: { kind: 'until', at: Date.now() + 30 * 60_000 } });
    expect(sessionRegistry.viewedSessionId).toBe('Current');
  });

  it('schedules from another row with Enter without switching transcripts', async () => {
    mobile.mockReturnValue(false);
    add('Current', 'waiting', 1);
    add('Source', 'working', 2);
    sessionRegistry.switchTo('Current');
    await render();
    button('Source').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 180 }));
    await tick();
    await click('Schedule follow-up');
    const input = document.querySelector<HTMLTextAreaElement>('[aria-label="Follow-up prompt"]')!;
    input.value = 'Review implementation';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    expect(rotation.act).toHaveBeenCalledWith({ op: 'follow_up', sessionId: 'Source', message: 'Review implementation' });
    expect(sessionRegistry.viewedSessionId).toBe('Current');
    expect(rotation.select).not.toHaveBeenCalled();
  });

  it('copies a session file from its desktop menu', async () => {
    mobile.mockReturnValue(false);
    add('Root', 'working', 4);
    sessionRegistry.sessions.Root.sessionFile = '/w/root.jsonl';
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await render();
    button('Root').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 180 }));
    await tick();
    expect(document.querySelector('[data-dialog-overlay]')).toBeNull();
    await click('Copy session file');
    expect(writeText).toHaveBeenCalledWith('/w/root.jsonl');
  });

  it.each(['desktop', 'mobile'])('returns directly to the live overview from a working session on %s', async (screen) => {
    mobile.mockReturnValue(screen === 'mobile');
    add('Busy', 'working', 2);
    sessionRegistry.switchTo('Busy');
    await render(screen === 'mobile' ? ActiveSessionBar : RotationRail);
    await click('Live overview');
    expect(rotation.openOverview).toHaveBeenCalledOnce();
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it('keeps Settings accessible on both the expanded navigation and the collapsed rail', async () => {
    mobile.mockReturnValue(false);
    sessionRegistry.goHome();
    const load = vi.spyOn(globalSettingsStore, 'loadManifest').mockResolvedValue(undefined);
    await render(RotationRail);
    await click('Open Settings');
    await click('Expand navigation');
    await click('Open Settings');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('offers all three creation actions in the workspace pane after returning to Manager', async () => {
    mobile.mockReturnValue(false);
    add('Review', 'waiting', 2);
    sessionRegistry.switchTo('Review');
    await render(RotationRail);
    await click('Ask Manager');
    expect(sessionRegistry.viewedSessionId).toBeNull();
    await click('New');
    await vi.waitFor(() => expect(button('Create workspace')).toBeDefined());
    expect(button('New task…')).toBeDefined();
    await click('New session…');
    expect(launcher).toHaveBeenCalledOnce();
    await click('Live overview');
    expect(rotation.openOverview).toHaveBeenCalledOnce();
    expect(rotation.select).not.toHaveBeenCalled();
  });

  it('opens mobile Home directly on the workspace tree', async () => {
    add('Review', 'waiting', 2);
    await render((await import('../../routes/+page.svelte')).default);
    expect(document.querySelector('[aria-label="Search workspaces"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="Navigation view"], [aria-label="Expand navigation"], [aria-label="Message Manager"]')).toBeNull();
    expect(button('Next: Review')).toBeDefined();
    connection.managerRoot = '/manager';
    connection.ready = true;
    await tick();
    vi.mocked(connection.send).mockImplementation(async (command) => ({ id: 'test', success: true, data: command.type === 'open_session' ? { sessionId: 'manager' } : {} }));
    await click('Ask Manager');
    await vi.waitFor(() => expect(sessionRegistry.viewedSessionId).toBe('manager'));
    connection.managerRoot = null;
    connection.ready = false;
  });

  it('shows the full mobile queue on Home without a current session or lock', async () => {
    add('Review', 'waiting', 2, { locked: true });
    add('Busy', 'working', 1);
    add('Finished', 'done', 3);
    sessionRegistry.goHome();
    await render();
    expect(document.querySelector('[aria-label="Lock session"], [aria-label="Unlock session"]')).toBeNull();
    expect(button('Next: Finished').textContent).toContain('1 done');
    expect(button('Live overview').textContent).toContain('1');
    await swipe('Next: Finished', 0, -50);
    expect(button('Review').hasAttribute('aria-current')).toBe(false);
    expect(rotation.select).not.toHaveBeenCalled();
    await click('Dismiss');
    await click('Live overview');
    expect(rotation.openOverview).toHaveBeenCalledOnce();
  });

  it('keeps the working count on the mobile overview without reopening it', async () => {
    add('Busy', 'working', 2);
    rotation.idle = true;
    await render();
    await click('Live overview');
    expect(button('Live overview').textContent).toContain('1');
    expect(rotation.openOverview).not.toHaveBeenCalled();
  });

  it('opens workspace search alongside the queue without leaving the current session', async () => {
    mobile.mockReturnValue(false);
    add('Review', 'waiting', 2);
    sessionRegistry.switchTo('Review');
    await render(RotationRail);
    await render();
    await click('Expand navigation');
    const input = document.querySelector<HTMLInputElement>('[aria-label="Search workspaces"]')!;
    input.value = 'Plan';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await click('Collapse navigation');
    expect(button('Review').getAttribute('aria-current')).toBe('true');
    showWorkspaces({ kind: 'search' });
    await tick();
    await tick();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('Plan');
    expect(sessionRegistry.viewedSessionId).toBe('Review');
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
  });

  it('opens and minimizes the work queue without leaving desktop Live', async () => {
    mobile.mockReturnValue(false);
    add('Ready', 'waiting', 2);
    rotation.idle = true;
    await render(RotationRail);
    await render((await import('../../routes/sessions/+page.svelte')).default);
    const navigation = document.querySelector('aside[aria-label="Navigation"]')!;
    expect(button('Work queue', navigation).textContent?.trim()).toBe('');
    await click('Work queue');
    expect(document.activeElement).toBe(button('Ready'));
    await click('Minimize work queue');
    expect(document.activeElement).toBe(button('Work queue'));
    await click('Open next');
    expect(rotation.select).toHaveBeenCalledWith('Ready');
  });

  it('keeps the empty Live prompt and New action outside mobile navigation', async () => {
    await render((await import('./RotationIdle.svelte')).default);
    const navigation = document.querySelector('[data-mobile-session-navigation]')!;
    expect(button('Back to workspaces', navigation)).toBeDefined();
    expect(document.body.textContent).toContain('You’re caught up');
    expect(navigation.textContent).not.toContain('You’re caught up');
    expect(navigation.contains(button('New…'))).toBe(false);
    await click('New…');
    expect(launcher).toHaveBeenCalledOnce();
  });

  it('omits parked sessions and duplicate queue actions from mobile Live', async () => {
    add('Busy', 'working', 8);
    add('Later', 'waiting', 2, { park: { kind: 'manual' } });
    await render((await import('./RotationIdle.svelte')).default);
    const header = document.querySelector('header')!;
    expect(header.textContent).toContain('You’re caught up');
    expect(header.textContent).not.toContain('New…');
    expect(document.body.textContent).toMatch(/1\s+session\b/);
    expect(document.body.textContent).not.toMatch(/Parked|Later/);
    const home = vi.spyOn(sessionRegistry, 'goHome');
    button('Back to workspaces', header).click();
    expect(home).toHaveBeenCalledOnce();
  });

  it('leaves Open next to the queue bar while monitoring work on mobile', async () => {
    add('Busy', 'working', 8);
    add('Ready', 'waiting', 2);
    await render((await import('./RotationIdle.svelte')).default);
    expect(document.body.textContent).toContain('Your queue');
    expect(document.body.textContent).not.toContain('Open next');
  });

  it('invites a connected user from a row context menu, not from the selected session', async () => {
    add('Busy', 'done', 3);
    add('Review', 'waiting', 2);
    sessionRegistry.switchTo('Review');
    await render();
    await swipe('Next: Busy', 0, -50);
    button('Busy').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    await vi.waitFor(() => expect(document.body.textContent).toContain('Invite to chat'));
    await click('Invite to chat');
    await click('Invite Ada');
    expect(connection.send).toHaveBeenCalledWith({ type: 'invite_to_session', sessionId: 'Busy', user: 'Ada' });
  });
});
