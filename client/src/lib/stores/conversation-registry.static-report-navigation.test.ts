/**
 * @vitest-environment jsdom
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localActivity } from '../local-activity.svelte.js';
import { panelStore } from './panel-store.svelte.js';

const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport: () => viewport.mobile }));
const { ConversationRegistry } = await import('./conversation-registry.svelte.js');

const report = { type: 'pimote_navigate', conversationId: 's1', url: '/s/report/' } as const;
const open = vi.fn();
const assign = vi.fn();
const inputs = new EventEmitter();
let stop: () => void;
let registry: InstanceType<typeof ConversationRegistry>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('window', {
    location: { origin: 'https://pimote.example', assign },
    open,
    addEventListener: inputs.on.bind(inputs),
    removeEventListener: inputs.off.bind(inputs),
  });
  viewport.mobile = false;
  stop = localActivity.start();
  registry = new ConversationRegistry();
  registry.addConversation('s1', '/workspace', 'workspace');
  registry.viewedConversationId = 's1';
});

afterEach(() => {
  stop();
  panelStore.reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
});

function expectNoNavigation(): void {
  expect(assign).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
}

describe('static report publish navigation', () => {
  it('navigates the current tab after a touch on mobile', () => {
    viewport.mobile = true;
    inputs.emit('touchstart', { isTrusted: true });
    registry.handleEvent(report);

    expect(assign).toHaveBeenCalledWith(report.url);
    expect(open).not.toHaveBeenCalled();
  });

  it.each(['keydown', 'pointerdown', 'wheel'])('opens a new tab on desktop after %s', (type) => {
    inputs.emit(type, { isTrusted: true });
    registry.handleEvent(report);

    expect(open).toHaveBeenCalledWith(report.url, '_blank', 'noopener,noreferrer');
    expect(assign).not.toHaveBeenCalled();
  });

  it('ignores a background conversation even during local activity', () => {
    registry.addConversation('s2', '/workspace', 'workspace');
    inputs.emit('pointerdown', { isTrusted: true });
    registry.handleEvent({ ...report, conversationId: 's2' });
    expectNoNavigation();
  });

  it('keeps the panel card without opening or deferring a report before the first local input', () => {
    viewport.mobile = true;
    registry.handleEvent(report);
    const card = { id: 'report', header: { title: 'Report' }, href: report.url };
    registry.handleEvent({ type: 'panel_update', conversationId: 's1', cards: [card] });
    inputs.emit('touchstart', { isTrusted: true });
    vi.advanceTimersByTime(1000);

    expectNoNavigation();
    expect(panelStore.cards).toEqual([card]);
  });

  it('checks focus and visibility at publication, not just at the time of input', () => {
    inputs.emit('keydown', { isTrusted: true });
    vi.mocked(document.hasFocus).mockReturnValue(false);
    registry.handleEvent(report);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    registry.handleEvent(report);
    expectNoNavigation();
  });

  it('expires after five minutes and ignores synthetic inputs, focus and programmatic scrolling', () => {
    inputs.emit('keydown', { isTrusted: true });
    vi.advanceTimersByTime(5 * 60_000 - 1);
    registry.handleEvent(report);
    expect(open).toHaveBeenCalledOnce();
    open.mockClear();
    vi.advanceTimersByTime(1);
    for (const type of ['keydown', 'pointerdown', 'touchstart', 'wheel']) {
      inputs.emit(type, { isTrusted: false });
    }
    inputs.emit('focus', { isTrusted: true });
    inputs.emit('scroll', { isTrusted: true });
    registry.handleEvent(report);
    expectNoNavigation();

    inputs.emit('wheel', { isTrusted: true });
    registry.handleEvent(report);
    expect(open).toHaveBeenCalledOnce();
  });

  it('does not carry activity or capture input while unmounted', () => {
    inputs.emit('pointerdown', { isTrusted: true });
    stop();
    inputs.emit('pointerdown', { isTrusted: true });
    stop = localActivity.start();
    registry.handleEvent(report);
    expectNoNavigation();
  });

  it('keeps non-report surfaces in a new tab on mobile without requiring input', () => {
    viewport.mobile = true;
    registry.handleEvent({ ...report, url: '/other/' });
    expect(open).toHaveBeenCalledWith('/other/', '_blank', 'noopener,noreferrer');
    expect(assign).not.toHaveBeenCalled();
  });
});
