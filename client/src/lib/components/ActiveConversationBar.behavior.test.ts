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
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import { homeNavigation, showWorkspaces } from '#lib/home/navigation.svelte.js';
import RotationRail from './RotationRail.svelte';
import VoiceCallBar from './VoiceCallBar.svelte';
import ActiveConversationBar from './ActiveConversationBar.svelte';
import ConversationRotationControls from './ConversationRotationControls.svelte';

const { rotation, launcher, mobile } = vi.hoisted(() => ({
  rotation: { snapshot: {} as RotationSnapshot, idle: false, openWork: vi.fn(), act: vi.fn(async () => true), close: vi.fn(), select: vi.fn(), openOverview: vi.fn() },
  launcher: vi.fn(),
  mobile: vi.fn(() => true),
}));
vi.mock('#lib/stores/rotation.svelte.js', () => ({ rotation }));
vi.mock('#lib/launcher/rotation-launcher.js', () => ({ openRotationLauncher: launcher }));
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport: mobile }));

const task = { id: 'export', name: 'History export', token: 'all-unarchived', allDone: true, remaining: 2 };
const incompleteTask = { ...task, remaining: 1, taskGoalComplete: false };
const mounted: Array<ReturnType<typeof mount>> = [];

function add(conversationId: string, phase: RotationRow['phase'], minutes: number, options: Partial<RotationRow> = {}) {
  const workspacePath = `/w/${conversationId}`;
  conversationRegistry.addConversation(conversationId, workspacePath, 'Workspace');
  conversationRegistry.conversations[conversationId].conversationName = conversationId;
  rotation.snapshot.rows.push({ conversationId, workspacePath, phase, revision: 'observed', since: Date.now() - minutes * 60_000, ...options });
}

async function render(component: Component = ActiveConversationBar, target: HTMLElement = document.body) {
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
  vi.spyOn(connection, 'send').mockImplementation(async (command) => ({
    id: 'test',
    success: true,
    data: command.type === 'list_conversation_invitees' ? { users: ['Ada'] } : {},
  }));
  rotation.idle = false;
  rotation.snapshot = { autoAdvance: true, rows: [], tasks: [], archives: [] };
});

afterEach(async () => {
  vi.useRealTimers();
  for (const instance of mounted.splice(0)) {
    await unmount(instance);
  }
  appsStore.reset();
  for (const conversationId of Object.keys(conversationRegistry.conversations)) {
    conversationRegistry.clearSubagentRoot(conversationId);
    conversationRegistry.removeConversation(conversationId);
    connection.removeSubscribedConversation(conversationId);
  }
  conversationRegistry.applyUserConversationFacts({ order: [], selectedConversationId: null, orderVersion: 0 });
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await drainBodyScrollLockCleanup();
});

describe('conversation rotation', () => {
  it.each([true, false])('can start a queue call without any conversations and cancel from the global bar (mobile: %s)', async (isMobile) => {
    mobile.mockReturnValue(isMobile);
    vi.spyOn(serverCapabilities, 'voice', 'get').mockReturnValue(true);
    await render((await import('../../routes/+page.svelte')).default);
    await render(VoiceCallBar);
    const binding = Promise.withResolvers<PimoteResponse>();
    vi.mocked(connection.send).mockImplementation(async (command) => (command.type === 'call_bind' ? binding.promise : { id: 'test', success: true }));

    expect(document.querySelector('[aria-label="Call"]')).toBeNull();
    if (isMobile) {
      await swipe('New conversation', 0, -50);
    } else {
      await render(RotationRail);
    }
    await click('Call');
    expect(document.querySelector('[aria-label="Voice call"]')?.textContent).toContain('Work queue');
    await click('Mute microphone');
    expect(button('Unmute microphone')).toBeDefined();
    await click('Hang up');
    binding.resolve({ id: 'test', success: true, data: { conversationId: 'home~manager', webrtcSignalUrl: 'wss://speechmux/signal' } });
    const bind = vi.mocked(connection.send).mock.calls.find(([command]) => command.type === 'call_bind')?.[0];
    expect(bind).toEqual({ type: 'call_bind', queue: true, id: expect.any(String) });
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'call_end', conversationId: 'home~manager', bindId: bind?.id })));
    if (isMobile) {
      await swipe('New conversation', 0, -50);
    }
    expect(button('Call')).toBeDefined();
    expect(conversationRegistry.viewedConversationId).toBeNull();
  });

  it('opens queued work items independently of conversations with the same id', async () => {
    add('Review', 'blocked', 1);
    rotation.snapshot.workItems = [{ id: 'Review', source: 'Issues', title: 'Fix export', state: 'blocked', since: 1, revision: '1', queued: true }];
    await render();
    await click('Next: Fix export');
    expect(rotation.openWork).toHaveBeenCalledWith('Review');
    await swipe('Next: Fix export', 0, -50);
    expect(button('Review')).toBeTruthy();
    await click('Fix export');
    expect(rotation.openWork).toHaveBeenCalledTimes(2);
    expect(rotation.select).not.toHaveBeenCalled();
    await swipe('Next: Fix export', 0, -50);
    await click('Backlog');
    expect(rotation.openWork).toHaveBeenLastCalledWith();
  });

  it('previews the next unparked draft when reviews are cleared', async () => {
    add('Busy', 'active', 4);
    add('Later', 'new', 30, { park: { kind: 'manual' } });
    add('Idea', 'new', 5);
    conversationRegistry.switchTo('Busy');
    await render();
    expect(button('Next: Idea').textContent).toMatch(/1 New.*Idea/);
    await click('Next: Idea');
    expect(rotation.select).toHaveBeenCalledWith('Idea');
  });

  it('opens New when only the current conversation is ready', async () => {
    add('Reading', 'blocked', 10);
    conversationRegistry.switchTo('Reading');
    await render();
    expect(button('New conversation').textContent).toContain('New…');
    await click('New conversation');
    expect(launcher).toHaveBeenCalledOnce();
    expect(rotation.select).not.toHaveBeenCalled();
  });

  it('cycles through parked conversations and returns to priority work on a center tap', async () => {
    add('Review', 'blocked', 1);
    add('First', 'done', 10, { park: { kind: 'manual' } });
    add('Ready', 'done', 8);
    add('Second', 'blocked', 5, { park: { kind: 'manual' } });
    add('Third', 'new', 2, { park: { kind: 'manual' } });
    conversationRegistry.switchTo('Review');
    await render();
    for (const name of ['First', 'Second', 'Third', 'First']) {
      rotation.select.mockImplementationOnce((id: string) => conversationRegistry.switchTo(id));
      await click('Next parked conversation');
      expect(rotation.select).toHaveBeenLastCalledWith(name);
    }
    await click('Next: Ready');
    expect(rotation.select).toHaveBeenLastCalledWith('Ready');
  });

  it('opens a finished review ahead of a draft', async () => {
    add('Idea', 'new', 10);
    add('Finished', 'done', 3);
    conversationRegistry.goHome();
    await render();
    await click('Next: Finished');
    expect(rotation.select).toHaveBeenCalledExactlyOnceWith('Finished');
  });

  it('previews Done ahead of older blocked work; switches among sheets without selecting a conversation', async () => {
    add('Reading', 'blocked', 25);
    add('Recent', 'blocked', 3);
    add('Oldest', 'blocked', 12);
    add('Finished', 'done', 1);
    add('Busy', 'active', 4);
    add('Later', 'blocked', 30, { park: { kind: 'conversations', conversationIds: ['Busy'] } });
    conversationRegistry.switchTo('Reading');
    await render();
    expect(button('Next: Finished').textContent).toMatch(/1m.*1 Done.*Finished/);
    await swipe('Next: Finished', 0, -50);
    const sheet = document.querySelector('[role="dialog"]')!;
    expect(sheet.textContent).toMatch(/Active.*Busy.*Blocked.*Recent.*Oldest.*Reading.*Finished/);
    expect(sheet.textContent).not.toContain('Later');
    expect(button('Reading').getAttribute('aria-current')).toBe('true');
    await swipe('Next parked conversation', 0, -50);
    expect(sheet.textContent).toContain('Until archived: Busy');
    expect(sheet.textContent).not.toMatch(/Finished|Reading/);
    await swipe('Next: Finished', 0, -50);
    expect(rotation.select).not.toHaveBeenCalled();
    rotation.select.mockImplementationOnce((id: string) => conversationRegistry.switchTo(id));
    await click('Finished');
    expect(rotation.select).toHaveBeenCalledWith('Finished');
    expect(button('Next: Reading').textContent).toMatch(/25m.*3 Blocked.*Reading/);
    await swipe('Next: Reading', 0, -50);
    await click('New…');
    expect(launcher).toHaveBeenCalledOnce();
  });

  function attachChild(child: string) {
    conversationRegistry.handleEvent({
      type: 'subagent_view_snapshot',
      conversationId: 'Root',
      childConversationId: `child-${child}`,
      path: [child],
      incarnation: child,
      viewCursor: 1,
      state: {
        conversationId: `child-${child}`,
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
    add('Root', 'active', 1);
    conversationRegistry.switchTo('Root');
    const node = {
      path: ['worker'],
      incarnation: 'worker',
      conversationId: 'child-worker',
      state: 'running' as const,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
      channels: [],
      waitingFor: [],
      hasSubgroup: false,
      held: false,
    };
    conversationRegistry.handleEvent({ type: 'subagent_snapshot', conversationId: 'Root', sequence: 1, ready: true, nodes: [node] });
    attachChild('worker');
    conversationRegistry.selectSubagentView('Root', ['worker']);
    await render(ConversationRotationControls);
    if (isMobile) {
      expect(document.querySelector('[aria-label="Hold results"]')).toBeNull();
      await swipe('Lock conversation', 0, -50);
    }
    expect(button('Park for 1h')).toBeDefined();
    await click('Hold results');
    const command = { type: 'subagent_set_hold', conversationId: 'Root', path: ['worker'], incarnation: 'worker' };
    expect(connection.send).toHaveBeenCalledWith({ ...command, held: true });
    conversationRegistry.handleEvent({ type: 'subagent_event', conversationId: 'Root', sequence: 2, cursor: 2, kind: 'node_updated', node: { ...node, held: true } });
    await tick();
    if (isMobile) {
      await swipe('Lock conversation', 0, -50);
    }
    expect(button('Release hold').getAttribute('aria-pressed')).toBe('true');
    await click('Release hold');
    expect(connection.send).toHaveBeenCalledWith({ ...command, held: false });
    conversationRegistry.selectSubagentView('Root', null);
    await tick();
    if (isMobile) {
      await swipe('Lock conversation', 0, -50);
    }
    expect(document.querySelector('[aria-label="Release hold"]')).toBeNull();
    expect(rotation.act).not.toHaveBeenCalled();
  });

  async function openParkingOptions() {
    if (mobile()) {
      await swipe('Lock conversation', 0, -50);
      await swipe('Park for 1h', 0, -50);
    } else {
      await click('Parking options');
    }
  }

  it.each([false, true])('Mod+L toggles the current conversation lock while typing (locked: %s)', async (locked) => {
    mobile.mockReturnValue(false);
    add('Other', 'blocked', 5);
    add('Review', 'blocked', 1, { locked });
    conversationRegistry.switchTo('Review');
    await render(ConversationRotationControls);
    const composer = document.createElement('textarea');
    document.body.append(composer);
    composer.focus();
    const press = new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, cancelable: true });
    composer.dispatchEvent(press);
    composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, repeat: true }));
    expect(press.defaultPrevented).toBe(true);
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'lock', conversationId: 'Review', locked: !locked });
  });

  it('quick parks once for the configured duration and leaves Print alone', async () => {
    vi.useFakeTimers();
    mobile.mockReturnValue(false);
    rotation.snapshot.parkMinutes = 45;
    add('Review', 'blocked', 1);
    conversationRegistry.switchTo('Review');
    await render(ConversationRotationControls);
    const press = (shiftKey: boolean, repeat = false) => {
      const event = new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, shiftKey, repeat, bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(press(false)).toBe(false);
    expect(press(true)).toBe(true);
    press(true, true);
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', conversationId: 'Review', park: { kind: 'until', at: Date.now() + 45 * 60_000 } });
  });

  it('reveals Lock and Park above Abort without aborting, and collapses after an action', async () => {
    add('Busy', 'active', 1);
    conversationRegistry.switchTo('Busy');
    const onabort = vi.fn();
    mounted.push(mount(ConversationRotationControls, { target: document.body, props: { onabort } }));
    await tick();
    const abort = button('Abort');
    expect(document.querySelectorAll('button')).toHaveLength(1);
    await swipe('Abort', 0, -50);
    abort.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(onabort).not.toHaveBeenCalled();
    expect(button('Park for 1h')).toBeDefined();
    await click('Lock conversation');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'lock', conversationId: 'Busy', locked: true });
    expect(document.querySelectorAll('button')).toHaveLength(1);
    await click('Abort');
    expect(onabort).toHaveBeenCalledOnce();
  });

  it('dismisses the expanded actions on an outside press or Escape', async () => {
    add('Review', 'blocked', 1);
    conversationRegistry.switchTo('Review');
    await render(ConversationRotationControls);
    await swipe('Lock conversation', 0, -50);
    pointer(document.body, 'pointerdown');
    await tick();
    expect(document.querySelector('[aria-label="Park for 1h"]')).toBeNull();
    await swipe('Lock conversation', 0, -50);
    button('Park for 1h').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await tick();
    expect(document.querySelector('[aria-label="Park for 1h"]')).toBeNull();
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it('parks for one hour on tap even without other conversations or tasks', async () => {
    vi.useFakeTimers();
    add('Review', 'blocked', 1);
    conversationRegistry.switchTo('Review');
    await render(ConversationRotationControls);
    await swipe('Lock conversation', 0, -50);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await click('Park for 1h');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', conversationId: 'Review', park: { kind: 'until', at: Date.now() + 3_600_000 } });
  });

  it.each([
    ['Park for 30m', new Date(2026, 11, 31, 16, 30)],
    ['Park for 2h', new Date(2026, 11, 31, 18)],
  ] as const)('parks directly from parking options: %s', async (shortcut, expected) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 16));
    rotation.snapshot.parkMinutes = 45;
    add('Review', 'blocked', 1);
    conversationRegistry.switchTo('Review');
    await render(ConversationRotationControls);
    await swipe('Lock conversation', 0, -50);
    await swipe('Park for 45m', 0, -50);
    await click(shortcut);
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', conversationId: 'Review', park: { kind: 'until', at: expected.getTime() } });
  });

  it('offers indefinite parking as an explicit choice in parking options', async () => {
    mobile.mockReturnValue(false);
    add('Review', 'blocked', 1);
    conversationRegistry.switchTo('Review');
    await render(ConversationRotationControls);
    await openParkingOptions();
    await click('Until unparked');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', conversationId: 'Review', park: { kind: 'manual' } });
  });

  async function openCustomParking(device: 'desktop' | 'mobile') {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 15, 16));
    mobile.mockReturnValue(device === 'mobile');
    add('Review', 'blocked', 1);
    conversationRegistry.switchTo('Review');
    await render(ConversationRotationControls);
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
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', conversationId: 'Review', park: { kind: 'until', at: new Date(2026, 11, 15, 18, 20).getTime() } });
  });

  it('keeps the mobile shorthand when returning from the calendar', async () => {
    await openCustomParking('mobile');
    await fill('Duration', '1d 45m');
    await click('Park until a date and time');
    expect(document.querySelector('input[aria-label="Duration"]')).toBeNull();
    await click('Back');
    await click('Park for 1d 45m');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', conversationId: 'Review', park: { kind: 'until', at: new Date(2026, 11, 16, 16, 45).getTime() } });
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
    expect(button('Park conversation').hasAttribute('disabled')).toBe(true);
    await chooseDay('20');
    const hour = document.querySelector<HTMLElement>('[role=spinbutton]')!;
    hour.focus();
    hour.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    await tick();
    await click('Park conversation');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', conversationId: 'Review', park: { kind: 'until', at: new Date(2026, 11, 20, 10).getTime() } });
  });

  function option(name: string) {
    return [...document.querySelectorAll<HTMLInputElement>('label input[type=checkbox]')].find((input) => input.closest('label')!.textContent.trim() === name)!;
  }

  it.each(['mobile', 'desktop'])('keeps task and conversation choices across search and calendar navigation on %s', async (device) => {
    mobile.mockReturnValue(device === 'mobile');
    add('Review', 'blocked', 1);
    add('Build', 'active', 2);
    add('Write docs', 'active', 3, { task });
    rotation.snapshot.tasks = [{ ...task, primary: '/repo', path: '/docs' }];
    conversationRegistry.switchTo('Review');
    await render(ConversationRotationControls);
    await openParkingOptions();
    option('Build').click();
    await fill('Find a task or conversation', 'write');
    expect(option('Build')).toBeUndefined();
    option(task.name).click();
    await tick();
    expect(option('Write docs').checked).toBe(true);
    await click('Park until a date and time');
    expect(option(task.name)).toBeUndefined();
    button('Back').focus();
    press('Escape');
    await tick();
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Find a task or conversation"]')!;
    expect(search.value).toBe('write');
    search.focus();
    press('Escape');
    await tick();
    expect(search.value).toBe('');
    expect(option('Build').checked).toBe(true);
    await click('Park');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({
      op: 'park',
      conversationId: 'Review',
      park: { kind: 'mixed', conversationIds: ['Build'], taskIds: [task.id] },
    });
  });

  it('narrows a selected task to the remaining conversations when one child is unchecked', async () => {
    add('Review', 'blocked', 1);
    add('Build', 'active', 2, { task });
    add('Test', 'active', 3, { task });
    rotation.snapshot.tasks = [{ ...task, primary: '/repo', path: '/docs' }];
    conversationRegistry.switchTo('Review');
    await render(ConversationRotationControls);
    await openParkingOptions();
    option(task.name).click();
    await tick();
    option('Build').click();
    await tick();
    expect(option(task.name).indeterminate).toBe(true);
    expect(option('Test').checked).toBe(true);
    await click('Park');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', conversationId: 'Review', park: { kind: 'conversations', conversationIds: ['Test'] } });
  });

  it('parks until another conversation in the same task is archived', async () => {
    add('Review', 'blocked', 1, { task });
    add('Build', 'active', 2, { task });
    conversationRegistry.switchTo('Review');
    await render(ConversationRotationControls);
    await openParkingOptions();
    expect(option(task.name)).toBeUndefined();
    option('Build').click();
    await tick();
    await click('Park');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'park', conversationId: 'Review', park: { kind: 'conversations', conversationIds: ['Build'] } });
  });

  it('locks on tap and reveals Park on hold, excluding its own task and allowing multiple dependencies', async () => {
    vi.useFakeTimers();
    add('Review', 'blocked', 1, { task });
    conversationRegistry.switchTo('Review');
    rotation.snapshot.tasks = [task, { id: 'docs', name: 'Docs' }, { id: 'test', name: 'Tests' }].map(({ id, name }) => ({ id, name, primary: '/repo', path: `/repo/${id}` }));
    await render(ConversationRotationControls);
    await click('Lock conversation');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'lock', conversationId: 'Review', locked: true });
    const lock = button('Lock conversation');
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
    expect(rotation.act).toHaveBeenLastCalledWith({ op: 'park', conversationId: 'Review', park: { kind: 'tasks', taskIds: ['docs', 'test'] } });
  });

  it.each(['swipe', 'keyboard', 'menu'])('unparks from the %s menu without toggling the lock', async (method) => {
    add('Later', 'active', 3, { park: { kind: 'manual' }, locked: true });
    conversationRegistry.switchTo('Later');
    await render(method === 'menu' ? ActiveConversationBar : ConversationRotationControls);
    if (method === 'swipe') {
      await swipe('Unlock conversation', 0, -36);
    } else if (method === 'keyboard') {
      button('Unlock conversation').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      await tick();
    } else {
      await swipe('New conversation', 0, -50);
      await click('Current conversation actions');
    }
    expect(rotation.act).not.toHaveBeenCalled();
    await click('Unpark conversation');
    expect(document.querySelector('[data-rotation-menu]')).toBeNull();
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', conversationId: 'Later', park: null });
  });

  it('starts a sibling conversation with the Pimote default and hides unsupported actions', async () => {
    add('Review', 'blocked', 1);
    Object.assign(conversationRegistry.conversations.Review, { harnessId: 'external', harnessLabel: 'External', features: [] });
    conversationRegistry.switchTo('Review');
    vi.mocked(connection.send).mockResolvedValue({ id: 'test', success: true, data: { conversationId: 'sibling', workspacePath: '/w/Review' } });
    await render();
    await swipe('New conversation', 0, -50);
    expect(button('Review').textContent).toContain('External');
    await click('Current conversation actions');
    expect(document.body.textContent).not.toContain('Delete conversation');
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'list_conversation_invitees' }));
    await click('New conversation here');
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: '/w/Review' });
    await vi.waitFor(() => expect(conversationRegistry.viewedConversationId).toBe('sibling'));
    expect(conversationRegistry.conversations.Review).toBeDefined();
  });

  it('offers Close without an empty invite action on a long-pressed row', async () => {
    vi.useFakeTimers();
    vi.mocked(connection.send).mockResolvedValue({ id: 'test', success: true, data: { users: [] } });
    add('Busy', 'done', 2);
    await render();
    await swipe('Next: Busy', 0, -50);
    pointer(button('Busy'), 'pointerdown');
    await vi.advanceTimersByTimeAsync(650);
    expect(connection.send).toHaveBeenCalledWith({ type: 'list_conversation_invitees', conversationId: 'Busy' });
    expect(document.body.textContent).not.toContain('Invite to chat');
    await click('Close conversation');
    expect(rotation.close).toHaveBeenCalledWith('Busy');
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it('offers dismissal but no work actions on an archived view', async () => {
    add('Transcript', 'done', 2, { archived: true });
    conversationRegistry.conversations.Transcript.archived = true;
    conversationRegistry.switchTo('Transcript');
    await render();
    await render(ConversationRotationControls);
    await swipe('New conversation', 0, -50);
    await click('Current conversation actions');
    expect(document.body.textContent).not.toMatch(/Archive conversation|Park conversation|Invite to chat|Schedule follow-up|New conversation here|Delete conversation/);
    expect(document.querySelector('[aria-label="Lock conversation"]')).toBeNull();
    await click('Close conversation');
    expect(rotation.close).toHaveBeenCalledWith('Transcript');
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it('marks archived views in the desktop queue and closes them without switching', async () => {
    mobile.mockReturnValue(false);
    add('Current', 'blocked', 1);
    add('Transcript', 'done', 2, { archived: true });
    conversationRegistry.switchTo('Current');
    await render();
    expect(button('Archived: Transcript')).toBeTruthy();
    await click('Close conversation: Transcript');
    expect(rotation.close).toHaveBeenCalledWith('Transcript');
    expect(rotation.select).not.toHaveBeenCalled();
  });

  it('offers Close and Park without destructive conversation actions for an Agent', async () => {
    add('Ada', 'active', 2, { durable: true });
    conversationRegistry.switchTo('Ada');
    await render();
    await swipe('New conversation', 0, -50);
    await click('Current conversation actions');
    expect(document.body.textContent).not.toMatch(/archive|Delete conversation|Invite to chat/i);
    expect(button('Park conversation…')).toBeDefined();
    await click('Close conversation');
    expect(rotation.close).toHaveBeenCalledWith('Ada');
  });

  it.each([-130, 130])('closes an Agent chat with a horizontal swipe (%i) without archiving', async (dx) => {
    add('Ada', 'blocked', 2, { durable: true });
    await render();
    await swipe('Next: Ada', 0, -50);
    await swipe('Ada', dx);
    expect(rotation.close).toHaveBeenCalledExactlyOnceWith('Ada');
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it.each([true, false])('offers only Close chat for a completed Agent request (mobile: %s)', async (isMobile) => {
    mobile.mockReturnValue(isMobile);
    add('Ada', 'done', 2, { durable: true });
    conversationRegistry.switchTo('Ada');
    await render();
    const completion = document.querySelector('[aria-label="Conversation completion"]')!;
    expect(completion.textContent).toContain('Marked done');
    expect([...completion.querySelectorAll('button, a')]).toEqual([button('Close chat')]);
    await click('Close chat');
    expect(rotation.close).toHaveBeenCalledExactlyOnceWith('Ada');
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it('offers abort and archive for a conversation waiting on a tool dialog', async () => {
    add('Question', 'blocked', 2);
    conversationRegistry.conversations.Question.isStreaming = true;
    conversationRegistry.switchTo('Question');
    await render();
    await swipe('New conversation', 0, -50);
    await click('Current conversation actions');
    await click('Abort and archive');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'archive', conversationId: 'Question', scope: 'conversation', abort: true, revision: 'observed' });
  });

  it('requires a tap to abort a parked run from the queue, never its entire task', async () => {
    add('Busy', 'active', 2, { park: { kind: 'manual' }, task: { ...task, remaining: 1, allDone: false } });
    conversationRegistry.switchTo('Busy');
    await render();
    await swipe('Next parked conversation', 0, -50);
    await swipe('Busy', 130);
    expect(rotation.act).not.toHaveBeenCalled();
    await click('Abort and archive');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'archive', conversationId: 'Busy', scope: 'conversation', abort: true, revision: 'observed', token: task.token });
  });

  it('detaches on left swipes; archives a single conversation on right swipes but requires a tap for an entire task', async () => {
    add('Detach', 'done', 3);
    add('Archive one', 'done', 2);
    add('Last', 'done', 1, { task: { ...task, remaining: 1 } });
    add('Unfinished', 'done', 4, { task: incompleteTask });
    await render();
    await swipe('Next: Unfinished', 0, -50);
    await swipe('Detach', -130);
    expect(rotation.close).toHaveBeenCalledWith('Detach');
    await swipe('Archive one', 130);
    expect(rotation.act).toHaveBeenCalledWith({ op: 'archive', conversationId: 'Archive one', scope: 'conversation', revision: 'observed' });
    await swipe('Unfinished', 130);
    expect(rotation.act).toHaveBeenLastCalledWith({ op: 'archive', conversationId: 'Unfinished', scope: 'conversation', revision: 'observed', token: task.token });
    await swipe('Last', 130);
    expect(rotation.act).toHaveBeenCalledTimes(2);
    await click('Archive task');
    expect(rotation.act).toHaveBeenLastCalledWith({ op: 'archive', conversationId: 'Last', scope: 'task', revision: 'observed', token: task.token });
    expect(rotation.select).not.toHaveBeenCalled();
  });

  it.each([
    [false, 2, ['Archive conversation']],
    [true, 2, ['Archive conversation', 'Archive entire task (2 conversations)']],
    [true, 1, ['Archive conversation', 'Archive entire task']],
  ] as const)('offers safe completion choices for allDone=%s with %s remaining, even when siblings are not open', async (allDone, remaining, expected) => {
    add('Finished', 'done', 4, { task: { ...task, allDone, remaining } });
    conversationRegistry.switchTo('Finished');
    await render();
    const choices = [...document.querySelectorAll('button')].flatMap((el) => {
      const text = el.getAttribute('aria-label') ?? el.textContent.trim();
      return text.startsWith('Archive') ? [text] : [];
    });
    expect(choices).toEqual(expected);
    await click(expected.at(-1)!);
    expect(rotation.act).toHaveBeenCalledWith(expect.objectContaining({ op: 'archive', conversationId: 'Finished', scope: allDone ? 'task' : 'conversation', token: task.token }));
  });

  it.each([
    { ...incompleteTask, taskGoalComplete: true },
    { ...task, taskGoalComplete: true },
  ])('keeps task archive visible when the goal is complete: %o', async (task) => {
    add('Finished', 'done', 4, { task });
    conversationRegistry.switchTo('Finished');
    await render();
    expect(button(task.remaining === 1 ? 'Archive entire task' : 'Archive entire task (2 conversations)')).toBeTruthy();
    expect(document.querySelector('[aria-label="Start new conversation"]')).toBeNull();
  });

  it('opens a new conversation in the unfinished task without closing or archiving the last Done conversation', async ({ onTestFinished }) => {
    connection.ready = true;
    onTestFinished(() => {
      connection.ready = false;
    });
    add('Finished', 'done', 4, { task: incompleteTask });
    conversationRegistry.switchTo('Finished');
    await render();
    expect(document.querySelector('[aria-label="Archive entire task"]')).toBeNull();
    vi.mocked(connection.send).mockResolvedValueOnce({ id: 'open', success: true, data: { conversationId: 'Next' } });
    await click('Start new conversation');
    expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: '/w/Finished' });
    expect(conversationRegistry.viewedConversationId).toBe('Next');
    expect(conversationRegistry.isActiveConversation('Finished')).toBe(true);
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it.each([
    ['desktop', 1],
    ['desktop', 2],
    ['mobile swipe', 2],
    ['mobile keyboard', 1],
  ] as const)('keeps unfinished task archive in the menu on %s with %s conversations remaining', async (method, remaining) => {
    mobile.mockReturnValue(method !== 'desktop');
    add('Finished', 'done', 4, { task: { ...incompleteTask, remaining } });
    conversationRegistry.switchTo('Finished');
    await render();
    expect(document.querySelector('[aria-label^="Archive entire task"]')).toBeNull();
    expect(button('Start new conversation')).toBeTruthy();
    if (method === 'desktop') {
      button('Archive options').focus();
      press('Enter');
      await tick();
    } else {
      expect(document.querySelector('button[aria-label="Archive options"]')).toBeNull();
      const archive = button('Archive conversation');
      if (method === 'mobile swipe') {
        await swipe('Archive conversation', 0, -50);
        archive.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      } else {
        archive.focus();
        press('ArrowUp');
        await tick();
      }
    }
    expect(rotation.act).not.toHaveBeenCalled();
    await click(remaining === 1 ? 'Archive entire task' : 'Archive entire task (2 conversations)');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'archive', conversationId: 'Finished', scope: 'task', revision: 'observed', token: task.token });
  });

  it('still archives just the conversation on a tap for an unfinished task', async () => {
    add('Finished', 'done', 4, { task: incompleteTask });
    conversationRegistry.switchTo('Finished');
    await render();
    await click('Archive conversation');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'archive', conversationId: 'Finished', scope: 'conversation', revision: 'observed', token: task.token });
  });

  it.each([false, true])('shows and controls a shared task countdown from a sibling, held=%s', async (held) => {
    add('Sibling', 'done', 5, { task });
    conversationRegistry.switchTo('Sibling');
    rotation.snapshot.archives.push({ id: 'countdown', conversationIds: ['Other', 'Sibling'], by: 'Sam', scope: 'task', held, deadline: Date.now() + 12_000 });
    await render();
    expect(document.body.textContent?.replaceAll(/\s+/g, ' ')).toContain('Sam wants to archive the entire task “History export”');
    expect(document.body.textContent).not.toContain('Archive conversation');
    await click(held ? 'Resume' : 'Hold');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'control', id: 'countdown', action: held ? 'resume' : 'hold' });
    await click('Keep open');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'control', id: 'countdown', action: 'cancel' });
    await click('Archive now');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'control', id: 'countdown', action: 'now' });
  });

  it('keeps another conversation’s shared archive separate from the current desktop completion', async () => {
    mobile.mockReturnValue(false);
    add('Current', 'done', 5, { task });
    add('Draft labels', 'done', 4);
    conversationRegistry.switchTo('Current');
    rotation.snapshot.archives.push({ id: 'other', conversationIds: ['Draft labels'], by: 'Maya', scope: 'conversation', held: true, deadline: Date.now() + 10_000 });
    await render();
    const pending = document.querySelector('[aria-label="Pending archive"]')!;
    expect(pending.textContent?.replaceAll(/\s+/g, ' ')).toContain('Maya wants to archive the conversation “Draft labels”');
    expect(pending.textContent).toContain('Paused');
    await click('Keep open');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'control', id: 'other', action: 'cancel' });
    const completion = document.querySelector('[aria-label="Conversation completion"]')!;
    expect(completion.textContent).toContain('Marked done');
    expect(completion.textContent).not.toContain(task.name);
    await click('Archive entire task (2 conversations)');
    expect(rotation.act).toHaveBeenCalledWith(expect.objectContaining({ op: 'archive', scope: 'task', conversationId: 'Current', token: task.token }));
    await click('Resume');
    expect(rotation.act).toHaveBeenLastCalledWith({ op: 'control', id: 'other', action: 'resume' });
  });

  it.each([true, false])('focuses Archive conversation on desktop without stealing focus when a draft is cleared (automatic: %s)', async (automatic) => {
    mobile.mockReturnValue(false);
    add('Reading', 'blocked', 1);
    add('Finished', 'done', 4, { task });
    add('Last', 'done', 6, { task: { ...task, remaining: 1 } });
    conversationRegistry.switchTo('Reading');
    await render();
    const { default: InputBar } = await import('./InputBar.svelte');
    await render(InputBar);
    await tick();

    conversationRegistry.switchTo('Finished', { automatic });
    await tick();
    await tick();
    expect(document.activeElement).toBe(button('Archive conversation'));

    conversationRegistry.switchTo('Last', { automatic });
    await tick();
    await tick();
    expect(document.activeElement).toBe(button('Archive conversation'));
    const composer = document.querySelector<HTMLTextAreaElement>('#conversation-composer')!;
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

  it('offers archive without native compaction when the harness does not support it', async () => {
    add('Finished', 'done', 4);
    conversationRegistry.conversations.Finished.features = [];
    conversationRegistry.switchTo('Finished');
    await render();
    expect(button('Archive conversation')).toBeTruthy();
    expect(document.querySelector('[aria-label="Compact and continue"]')).toBeNull();
  });

  it('focuses Close chat on desktop and lets the user continue the Agent conversation without losing focus', async () => {
    mobile.mockReturnValue(false);
    add('Reading', 'blocked', 1);
    add('Ada', 'done', 2, { durable: true });
    conversationRegistry.conversations.Ada.durable = true;
    conversationRegistry.switchTo('Reading');
    await render();
    await render((await import('./InputBar.svelte')).default);
    conversationRegistry.switchTo('Ada', { automatic: true });
    await tick();
    await tick();
    const close = button('Close chat');
    expect(document.activeElement).toBe(close);
    expect(press(' ')).toBe(false);
    expect(press('Enter')).toBe(true);
    const composer = document.querySelector<HTMLTextAreaElement>('#conversation-composer')!;
    expect(composer.placeholder).toBe('Type to continue…');
    for (const key of ['Tab', 'ArrowDown']) {
      close.focus();
      press(key);
      expect(document.activeElement).toBe(composer);
    }
    composer.value = 'One more thing';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(document.querySelector('[aria-label="Conversation completion"]')).toBeNull();
    composer.value = '';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(button('Close chat')).toBeTruthy();
    expect(document.activeElement).toBe(composer);
    expect(rotation.close).not.toHaveBeenCalled();
  });

  it('blocks native Space activation but leaves Enter active on the Done Archive conversation button', async () => {
    mobile.mockReturnValue(false);
    add('Finished', 'done', 4);
    conversationRegistry.switchTo('Finished');
    await render();
    button('Archive conversation').focus();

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
    conversationRegistry.switchTo('Finished');
    await render();
    await render((await import('./InputBar.svelte')).default);
    const composer = document.getElementById('conversation-composer');
    const actions = ['Archive conversation', 'Archive options', 'Start new conversation', 'Compact and continue'].map((name) => button(name));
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
    conversationRegistry.switchTo('Finished');
    vi.mocked(connection.send).mockImplementation(async (command) => ({
      id: 'ok',
      success: true,
      data: command.type === 'get_change_history_preview' ? { preview: { historyId: 'root', repositories: [{ label: '.', counts: null }] } } : {},
    }));
    await render((await import('../change-history/ConversationChangesButton.svelte')).default);
    await render();
    await render((await import('./InputBar.svelte')).default);
    const composer = document.querySelector<HTMLTextAreaElement>('#conversation-composer')!;
    expect(composer.placeholder).toBe('Type to continue…');
    const review = document.querySelector('[aria-label="Conversation completion"] a');
    expect(review?.textContent).toContain('Review changes');
    expect(review?.getAttribute('href')).toBe('/change-history/Finished/root');
    expect(vi.mocked(connection.send).mock.calls.filter(([command]) => command.type === 'get_change_history_preview')).toHaveLength(1);
    button('Compact and continue').focus();
    press('Tab');
    expect(document.activeElement).toBe(review);
    press('Tab');
    expect(document.activeElement).toBe(composer);
    await click('Compact and continue');
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'compact', conversationId: 'Finished' }));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
    expect(document.querySelector('[aria-label="Conversation completion"]')).toBeNull();
    expect(document.activeElement).toBe(composer);
    expect(composer.placeholder).toBe('Message the agent…');
  });

  it('restores mobile Done actions when compaction is rejected', async ({ onTestFinished }) => {
    connection.ready = true;
    onTestFinished(() => {
      connection.ready = false;
    });
    add('Finished', 'done', 4);
    conversationRegistry.switchTo('Finished');
    await render();
    await render((await import('./InputBar.svelte')).default);
    const composer = document.querySelector<HTMLTextAreaElement>('#conversation-composer')!;
    expect(composer.placeholder).toBe('Type to continue…');
    const pending = Promise.withResolvers<void>();
    vi.mocked(connection.send).mockImplementationOnce(async () => {
      await pending.promise;
      return { id: 'failed', success: false, error: 'Already compacted' };
    });
    await click('Compact and continue');
    expect(document.body.textContent).not.toContain('Marked done');
    pending.resolve();
    await vi.waitFor(() => expect(button('Archive conversation')).toBeTruthy());
    expect(composer.placeholder).toBe('Type to continue…');
  });

  it.for([
    { durable: undefined, action: 'Archive conversation' },
    { durable: true as const, action: 'Close chat' },
  ])('hides $action during a follow-up until the conversation is marked done again', async ({ durable, action }, { onTestFinished }) => {
    connection.ready = true;
    onTestFinished(() => {
      connection.ready = false;
    });
    add('Finished', 'done', 4, { durable });
    conversationRegistry.conversations.Finished.durable = durable;
    conversationRegistry.switchTo('Finished');
    await render();
    await render((await import('./InputBar.svelte')).default);
    const composer = document.querySelector<HTMLTextAreaElement>('#conversation-composer')!;
    composer.value = 'One last edit';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(document.querySelector('[aria-label="Conversation completion"]')).toBeNull();
    composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await tick();
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'One last edit' }));
    expect(composer.value).toBe('');
    expect(document.body.textContent).not.toContain('Marked done');
    expect(document.body.textContent).not.toContain(action);
    add('Other', 'blocked', 1);
    conversationRegistry.switchTo('Other');
    await tick();
    rotation.snapshot.rows[0].revision = 'new-completion';
    conversationRegistry.switchTo('Finished');
    await tick();
    expect(button(action)).toBeTruthy();
  });

  it('restores Done actions when a rejected follow-up is cleared', async ({ onTestFinished }) => {
    connection.ready = true;
    onTestFinished(() => {
      connection.ready = false;
    });
    add('Finished', 'done', 4);
    conversationRegistry.conversations.Finished.chat = { participants: ['Ada'], pending: [] };
    conversationRegistry.switchTo('Finished');
    await render();
    await render((await import('./InputBar.svelte')).default);
    const composer = document.querySelector<HTMLTextAreaElement>('#conversation-composer')!;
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
    expect(button('Archive conversation')).toBeTruthy();
  });

  it('keeps the workspace tree collapsed on hover until navigation is explicitly expanded', async () => {
    mobile.mockReturnValue(false);
    add('Review', 'blocked', 1);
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

  it.each(['Escape', 'ArrowLeft'])('returns from conversation actions with %s without changing the draft or conversation', async (back) => {
    mobile.mockReturnValue(false);
    add('Review', 'blocked', 4);
    add('Recent', 'blocked', 1);
    conversationRegistry.switchTo('Review');
    await render();
    await render((await import('./InputBar.svelte')).default);
    const composer = document.querySelector<HTMLTextAreaElement>('#conversation-composer')!;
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
    expect(document.activeElement).toBe(button('Archive conversation', menu));
    press('ArrowDown');
    expect(document.activeElement).toBe(invite);
    press('ArrowUp');
    expect(document.activeElement).toBe(button('Archive conversation', menu));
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
    add('Review', 'blocked', 1);
    conversationRegistry.goHome();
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

  it('opens the work queue from the Manager draft without switching conversations', async () => {
    mobile.mockReturnValue(false);
    add('Review', 'blocked', 1);
    conversationRegistry.goHome();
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
    add('Reading', 'blocked', 12);
    conversationRegistry.switchTo('Reading');
    await render();
    const queue = document.querySelector('nav[aria-label="Work queue"]')!;
    expect(queue.textContent).toMatch(position === 'top' ? /First.*Recent.*Reading/ : /Reading.*Recent.*First/);
  });

  it.each(['bottom', 'top'] as const)('orders the mobile queue with priority at the %s without changing Next', async (position) => {
    rotation.snapshot.queuePriorityPosition = position;
    add('First', 'done', 4);
    add('Second', 'done', 1);
    add('Reading', 'blocked', 8);
    add('Question', 'blocked', 2);
    add('Idea', 'new', 10);
    await render();
    await swipe('Next: First', 0, -50);
    const sheet = document.querySelector('[role="dialog"]')!;
    expect(sheet.textContent).toMatch(position === 'top' ? /First.*Second.*Reading.*Question.*Idea/ : /Idea.*Question.*Reading.*Second.*First/);
    await click('Next: First');
    expect(rotation.select).toHaveBeenCalledWith('First');
  });

  it('closes a draft directly from the desktop queue without switching conversations', async () => {
    mobile.mockReturnValue(false);
    add('Current', 'blocked', 1);
    add('Idea', 'new', 2);
    conversationRegistry.switchTo('Current');
    await render();

    expect(button('Options for Current')).toBeTruthy();
    expect(document.querySelector('[aria-label="Options for Idea"]')).toBeNull();
    await click('Close conversation: Idea');
    expect(rotation.close).toHaveBeenCalledWith('Idea');
    expect(rotation.select).not.toHaveBeenCalled();
  });

  it('groups the desktop queue, switches child views, and closes a child without closing its parent', async () => {
    mobile.mockReturnValue(false);
    add('Finished', 'done', 20);
    add('Root', 'blocked', 1);
    conversationRegistry.switchTo('Root');
    for (const child of ['scout', 'worker']) {
      attachChild(child);
    }
    await render();
    expect(document.body.textContent).toMatch(/Blocked.*Root.*Done.*Finished/);
    expect(document.body.textContent).not.toMatch(/Active|Parked|New/);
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
    expect(conversationRegistry.getSelectedSubagentPath('Root')).toEqual(['worker']);
    await click('Root');
    expect(conversationRegistry.getSelectedSubagentPath('Root')).toBeNull();
    await click('Close view: scout');
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_close_view', conversationId: 'Root', path: ['scout'] }));
    expect(rotation.close).not.toHaveBeenCalled();
  });

  it('keeps desktop navigation available and targets the current conversation from the floating controls', async () => {
    mobile.mockReturnValue(false);
    add('Review', 'blocked', 1);
    add('Other', 'active', 2);
    conversationRegistry.switchTo('Review');
    await render();
    expect(document.querySelector('[aria-label="Conversation options"]')).toBeNull();

    rotation.snapshot.parkMinutes = 90;
    await render(ConversationRotationControls);
    await click('Lock conversation');
    expect(rotation.act).toHaveBeenCalledWith({ op: 'lock', conversationId: 'Review', locked: true });
    vi.useFakeTimers();
    await click('Park for 1h 30m');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(rotation.act).toHaveBeenCalledWith({ op: 'park', conversationId: 'Review', park: { kind: 'until', at: Date.now() + 90 * 60_000 } });
  });

  it('parks another conversation from its context menu without switching transcripts', async () => {
    vi.useFakeTimers();
    mobile.mockReturnValue(false);
    add('Current', 'blocked', 1);
    add('Review', 'active', 2);
    conversationRegistry.switchTo('Current');
    await render();
    button('Review').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 180 }));
    await tick();
    await click('Park conversation…');
    await click('Park for 30m');
    expect(rotation.act).toHaveBeenCalledExactlyOnceWith({ op: 'park', conversationId: 'Review', park: { kind: 'until', at: Date.now() + 30 * 60_000 } });
    expect(conversationRegistry.viewedConversationId).toBe('Current');
  });

  it('schedules from another row with Enter without switching transcripts', async () => {
    mobile.mockReturnValue(false);
    add('Current', 'blocked', 1);
    add('Source', 'active', 2);
    conversationRegistry.switchTo('Current');
    await render();
    button('Source').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 180 }));
    await tick();
    await click('Schedule follow-up');
    const input = document.querySelector<HTMLTextAreaElement>('[aria-label="Follow-up prompt"]')!;
    input.value = 'Review implementation';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    expect(rotation.act).toHaveBeenCalledWith({ op: 'follow_up', conversationId: 'Source', message: 'Review implementation' });
    expect(conversationRegistry.viewedConversationId).toBe('Current');
    expect(rotation.select).not.toHaveBeenCalled();
  });

  it('copies a Pi session file from its desktop menu', async () => {
    mobile.mockReturnValue(false);
    add('Root', 'active', 4);
    conversationRegistry.conversations.Root.sessionFile = '/w/root.jsonl';
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await render();
    button('Root').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 180 }));
    await tick();
    expect(document.querySelector('[data-dialog-overlay]')).toBeNull();
    await click('Copy Pi session file');
    expect(writeText).toHaveBeenCalledWith('/w/root.jsonl');
  });

  it.each(['desktop', 'mobile'])('returns directly to the live overview from a working conversation on %s', async (screen) => {
    mobile.mockReturnValue(screen === 'mobile');
    add('Busy', 'active', 2);
    conversationRegistry.switchTo('Busy');
    await render(screen === 'mobile' ? ActiveConversationBar : RotationRail);
    await click('Live overview');
    expect(rotation.openOverview).toHaveBeenCalledOnce();
    expect(rotation.act).not.toHaveBeenCalled();
  });

  it('keeps Settings accessible on both the expanded navigation and the collapsed rail', async () => {
    mobile.mockReturnValue(false);
    conversationRegistry.goHome();
    const load = vi.spyOn(globalSettingsStore, 'loadManifest').mockResolvedValue(undefined);
    await render(RotationRail);
    await click('Open Settings');
    await click('Expand navigation');
    await click('Open Settings');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('offers all three creation actions in the workspace pane after returning to Manager', async () => {
    mobile.mockReturnValue(false);
    add('Review', 'blocked', 2);
    conversationRegistry.switchTo('Review');
    await render(RotationRail);
    await click('Ask Manager');
    expect(conversationRegistry.viewedConversationId).toBeNull();
    await click('New');
    await vi.waitFor(() => expect(button('Create workspace')).toBeDefined());
    expect(button('New task…')).toBeDefined();
    await click('New conversation…');
    expect(launcher).toHaveBeenCalledOnce();
    await click('Live overview');
    expect(rotation.openOverview).toHaveBeenCalledOnce();
    expect(rotation.select).not.toHaveBeenCalled();
  });

  it('opens mobile Home directly on the workspace tree', async () => {
    add('Review', 'blocked', 2);
    await render((await import('../../routes/+page.svelte')).default);
    expect(document.querySelector('[aria-label="Search workspaces"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="Navigation view"], [aria-label="Expand navigation"], [aria-label="Message Manager"]')).toBeNull();
    expect(button('Next: Review')).toBeDefined();
    connection.managerRoot = '/manager';
    connection.ready = true;
    await tick();
    vi.mocked(connection.send).mockImplementation(async (command) => ({
      id: 'test',
      success: true,
      data: command.type === 'open_conversation' ? { conversationId: 'manager' } : {},
    }));
    await click('Ask Manager');
    await vi.waitFor(() => expect(conversationRegistry.viewedConversationId).toBe('manager'));
    connection.managerRoot = null;
    connection.ready = false;
  });

  it('shows the full mobile queue on Home without a current conversation or lock', async () => {
    add('Review', 'blocked', 2, { locked: true });
    add('Busy', 'active', 1);
    add('Finished', 'done', 3);
    conversationRegistry.goHome();
    await render();
    expect(document.querySelector('[aria-label="Lock conversation"], [aria-label="Unlock conversation"]')).toBeNull();
    expect(button('Next: Finished').textContent).toContain('1 Done');
    expect(button('Live overview').textContent).toContain('1');
    await swipe('Next: Finished', 0, -50);
    expect(button('Review').hasAttribute('aria-current')).toBe(false);
    expect(rotation.select).not.toHaveBeenCalled();
    await click('Dismiss');
    await click('Live overview');
    expect(rotation.openOverview).toHaveBeenCalledOnce();
  });

  it('keeps the working count on the mobile overview without reopening it', async () => {
    add('Busy', 'active', 2);
    rotation.idle = true;
    await render();
    await click('Live overview');
    expect(button('Live overview').textContent).toContain('1');
    expect(rotation.openOverview).not.toHaveBeenCalled();
  });

  it('opens workspace search alongside the queue without leaving the current conversation', async () => {
    mobile.mockReturnValue(false);
    add('Review', 'blocked', 2);
    conversationRegistry.switchTo('Review');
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
    expect(conversationRegistry.viewedConversationId).toBe('Review');
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_conversation' }));
  });

  it('opens and minimizes the work queue without leaving desktop Live', async () => {
    mobile.mockReturnValue(false);
    add('Ready', 'blocked', 2);
    rotation.idle = true;
    await render(RotationRail);
    await render((await import('../../routes/conversations/+page.svelte')).default);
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
    const navigation = document.querySelector('[data-mobile-conversation-navigation]')!;
    expect(button('Back to workspaces', navigation)).toBeDefined();
    expect(document.body.textContent).toContain('You’re caught up');
    expect(navigation.textContent).not.toContain('You’re caught up');
    expect(navigation.contains(button('New…'))).toBe(false);
    await click('New…');
    expect(launcher).toHaveBeenCalledOnce();
  });

  it('omits parked conversations and duplicate queue actions from mobile Live', async () => {
    add('Busy', 'active', 8);
    add('Later', 'blocked', 2, { park: { kind: 'manual' } });
    await render((await import('./RotationIdle.svelte')).default);
    const header = document.querySelector('header')!;
    expect(header.textContent).toContain('You’re caught up');
    expect(header.textContent).not.toContain('New…');
    expect(document.body.textContent).toMatch(/1\s+conversation\b/);
    expect(document.body.textContent).not.toMatch(/Parked|Later/);
    const home = vi.spyOn(conversationRegistry, 'goHome');
    button('Back to workspaces', header).click();
    expect(home).toHaveBeenCalledOnce();
  });

  it('leaves Open next to the queue bar while monitoring work on mobile', async () => {
    add('Busy', 'active', 8);
    add('Ready', 'blocked', 2);
    await render((await import('./RotationIdle.svelte')).default);
    expect(document.body.textContent).toContain('Your queue');
    expect(document.body.textContent).not.toContain('Open next');
  });

  it('invites a connected user from a row context menu, not from the selected conversation', async () => {
    add('Busy', 'done', 3);
    add('Review', 'blocked', 2);
    conversationRegistry.switchTo('Review');
    await render();
    await swipe('Next: Busy', 0, -50);
    button('Busy').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    await vi.waitFor(() => expect(document.body.textContent).toContain('Invite to chat'));
    await click('Invite to chat');
    await click('Invite Ada');
    expect(connection.send).toHaveBeenCalledWith({ type: 'invite_to_conversation', conversationId: 'Busy', user: 'Ada' });
  });
});
