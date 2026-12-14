// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import ChangeHistoryReview from './ChangeHistoryReview.svelte';
import Transcript from './Transcript.svelte';
import { ChangeHistoryReview as ReviewModel } from './review.svelte.js';
import { history, transport } from './fixtures.test-support.js';
import { showTranscript as navigateToTranscript } from './route.js';
import type { PendingTranscriptJump } from '#lib/transcript-navigation.js';
import { StubResizeObserver } from '../../test/dom-fixtures.js';

const transcriptConnection = vi.hoisted(() => ({ status: 'connected', send: vi.fn() }));
vi.mock('#lib/stores/connection.svelte.js', () => ({
  connection: new Proxy(transcriptConnection, {
    get(target, property) {
      return property in target ? target[property as keyof typeof target] : vi.fn();
    },
  }),
}));

let component: ReturnType<typeof mount> | undefined;
let review: ReviewModel;
let target: HTMLDivElement;
let showTranscript: ReturnType<typeof vi.fn>;

async function mountReview(wire = transport()): Promise<void> {
  review = new ReviewModel(wire.port, { sessionId: 'session', historyId: 'root' });
  await review.setConnectionState(true);
  component = mount(ChangeHistoryReview, { target, props: { review, scrollContainer: target, onShowTranscript: showTranscript } as never });
  await tick();
}

beforeEach(async () => {
  target = document.createElement('div');
  document.body.append(target);
  showTranscript = vi.fn();
  transcriptConnection.send.mockReset();
  await mountReview();
});

afterEach(async () => {
  vi.useRealTimers();
  if (component) {
    await unmount(component);
  }
  component = undefined;
  review.dispose();
  document.body.replaceChildren();
});

function button(name: string): HTMLButtonElement {
  const result = [...target.querySelectorAll('button')].find(
    (item) => item.getAttribute('aria-label') === name || item.getAttribute('title') === name || item.textContent?.trim() === name,
  );
  expect(result, `button ${name}`).toBeDefined();
  return result!;
}

async function explore(): Promise<void> {
  button('Browse changes').click();
  await vi.waitFor(() => expect(target.textContent).toContain('Change 1 of 5'));
}

function marker(id: number): HTMLButtonElement {
  const result = target.querySelector<HTMLButtonElement>(`button[data-point-id="${id}"]`);
  expect(result, `marker ${id}`).not.toBeNull();
  return result!;
}

function context(element: HTMLElement): void {
  element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
}

function pointer(element: HTMLElement, type: string, x = 0, y = 0): void {
  element.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, pointerType: 'touch', button: 0, clientX: x, clientY: y }));
}

describe('transcript actions', () => {
  it('opens the selected range endpoint from the mobile transcript button', async () => {
    const previous = window.matchMedia;
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    try {
      await unmount(component!);
      review.dispose();
      target.replaceChildren();
      await mountReview();
      await review.explore();
      await review.seek(13);
      await review.pinRange();
      await review.seek(11);
      await tick();
      button('Transcript').click();
      expect(showTranscript).toHaveBeenCalledWith(11);
      await review.seek(10);
      await tick();
      expect(button('Transcript').disabled).toBe(true);
    } finally {
      window.matchMedia = previous;
    }
  });

  it('offers the summary patch action for the actual latest capture', async () => {
    await vi.waitFor(() => expect(target.textContent).toContain('root:10>18:a:file-a'));
    button('Patch options').click();
    await tick();
    button('Show in transcript').click();
    expect(showTranscript).toHaveBeenCalledWith(18);
  });

  it('targets the reverse range end but uses a marker’s own capture for its context menu', async () => {
    await explore();
    marker(13).click();
    await vi.waitFor(() => expect(review.state.to).toBe(13));
    button('Start range here').click();
    await tick();
    marker(11).click();
    await vi.waitFor(() => expect(review.state.to).toBe(11));
    expect(review.state.from).toBe(13);
    button('More options').click();
    await tick();
    button('Show in transcript').click();
    expect(showTranscript).toHaveBeenLastCalledWith(11);
    context(marker(13));
    await tick();
    button('Show in transcript').click();
    expect(showTranscript).toHaveBeenLastCalledWith(13);
  });

  it('keeps the unchanged latest endpoint distinct from the marker sharing its position', async () => {
    await explore();
    button('Start range here').click();
    await tick();
    button('End at latest').click();
    await vi.waitFor(() => expect(review.state.to).toBe(18));
    button('More options').click();
    await tick();
    button('Show in transcript').click();
    expect(showTranscript).toHaveBeenLastCalledWith(18);
    context(marker(17));
    await tick();
    button('Show in transcript').click();
    expect(showTranscript).toHaveBeenLastCalledWith(17);
  });

  it('opens the keyboard context menu and restores focus on Escape', async () => {
    await explore();
    const point = marker(13);
    point.focus();
    point.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
    await tick();
    expect(button('Show in transcript')).toBeDefined();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();
    expect([...target.querySelectorAll('button')].some((item) => item.textContent?.trim() === 'Show in transcript')).toBe(false);
    expect(document.activeElement).toBe(point);
    context(point);
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', isPrimary: true }));
    await tick();
    expect([...target.querySelectorAll('button')].some((item) => item.textContent?.trim() === 'Show in transcript')).toBe(false);
  });

  it('does not offer unavailable or baseline anchors', async () => {
    if (component) {
      await unmount(component);
    }
    review.dispose();
    const recorded = history('root');
    const points = recorded.points.map((point) => (point.id === 18 ? { ...point, anchor: { kind: 'unavailable' as const } } : point));
    await mountReview(transport((command) => (command.type === 'get_change_history' ? { id: 'history', success: true, data: { history: { ...recorded, points } } } : undefined)));
    expect([...target.querySelectorAll('button')].some((item) => item.getAttribute('aria-label') === 'Patch options')).toBe(false);
    await explore();
    button('More options').click();
    await tick();
    expect(button('Show in transcript')).toBeDefined();
    button('Show in transcript').click();
    expect(showTranscript).toHaveBeenCalledWith(11);
    button('Start range here').click();
    await tick();
    context(marker(10));
    expect([...target.querySelectorAll('button')].some((item) => item.textContent?.trim() === 'Show in transcript')).toBe(false);
    button('End at latest').click();
    await vi.waitFor(() => expect(review.state.to).toBe(18));
    expect([...target.querySelectorAll('button')].some((item) => item.getAttribute('aria-label') === 'More options')).toBe(false);
  });

  it('dismisses an open action when a refresh makes its anchor unavailable', async () => {
    if (component) {
      await unmount(component);
    }
    review.dispose();
    const recorded = { value: history('root') };
    const wire = transport((command) => (command.type === 'get_change_history' ? { id: 'history', success: true, data: { history: recorded.value } } : undefined));
    await mountReview(wire);
    await explore();
    button('More options').click();
    await tick();
    expect(button('Show in transcript')).toBeDefined();
    recorded.value = { ...recorded.value, points: recorded.value.points.map((point) => (point.id === 11 ? { ...point, anchor: { kind: 'unavailable' } } : point)) };
    wire.emit({ type: 'change_history_changed', sessionId: 'session', historyId: 'root' });
    await vi.waitFor(() => {
      expect(review.state.history?.points.find((point) => point.id === 11)?.anchor.kind).toBe('unavailable');
      expect([...target.querySelectorAll('button')].some((item) => item.textContent?.trim() === 'Show in transcript')).toBe(false);
    });
  });

  it.each(['movement', 'scroll', 'pointer cancellation'] as const)('cancels a pending long press on %s', async (cancellation) => {
    await explore();
    const point = marker(13);
    vi.useFakeTimers();
    pointer(point, 'pointerdown');
    if (cancellation === 'movement') {
      pointer(point, 'pointermove', 20, 0);
    } else if (cancellation === 'scroll') {
      target.querySelector('.canvas')!.dispatchEvent(new Event('scroll'));
    } else {
      pointer(point, 'pointercancel');
    }
    vi.advanceTimersByTime(600);
    await tick();
    expect([...target.querySelectorAll('button')].some((item) => item.textContent?.trim() === 'Show in transcript')).toBe(false);
    pointer(point, 'pointerup');
    pointer(point, 'pointerdown');
    vi.advanceTimersByTime(600);
    await tick();
    expect(button('Show in transcript')).toBeDefined();
  });

  it('does not treat a native touch context event as a completed long press', async () => {
    await explore();
    const point = marker(13);
    vi.useFakeTimers();
    pointer(point, 'pointerdown');
    point.dispatchEvent(new PointerEvent('contextmenu', { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'touch', isPrimary: true }));
    await tick();
    expect([...target.querySelectorAll('button')].some((item) => item.textContent?.trim() === 'Show in transcript')).toBe(false);
    pointer(point, 'pointermove', 20, 0);
    vi.advanceTimersByTime(600);
    await tick();
    expect([...target.querySelectorAll('button')].some((item) => item.textContent?.trim() === 'Show in transcript')).toBe(false);
  });

  it('opens a marker menu on long press without seeking when the press ends', async () => {
    await explore();
    const point = marker(13);
    vi.useFakeTimers();
    pointer(point, 'pointerdown');
    vi.advanceTimersByTime(600);
    await tick();
    expect(button('Show in transcript')).toBeDefined();
    pointer(point, 'pointerup');
    point.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    await tick();
    expect(review.state.to).toBe(11);
    button('Show in transcript').click();
    expect(showTranscript).toHaveBeenCalledWith(13);
  });

  it('restores focus to the selected patch that opened a transcript action', async () => {
    await explore();
    await vi.waitFor(() => expect(target.querySelector('[aria-label="Selected patch"]')).not.toBeNull());
    const opener = target.querySelector<HTMLElement>('[aria-label="Selected patch"]')!;
    opener.focus();
    opener.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true }));
    await tick();
    button('Show in transcript').click();
    const snapshot = (component as unknown as ReturnType<typeof ChangeHistoryReview>).capture();
    await unmount(component!);
    component = undefined;
    review.dispose();
    target.replaceChildren();
    review = new ReviewModel(transport().port, { sessionId: 'session', historyId: 'root' });
    component = mount(ChangeHistoryReview, { target, props: { review, scrollContainer: target, onShowTranscript: showTranscript } as never });
    (component as unknown as ReturnType<typeof ChangeHistoryReview>).restore(snapshot);
    await review.setConnectionState(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(target.querySelector('[aria-label="Selected patch"]')));
  });

  it('restores the filtered reverse range, selected file, scroll, and menu opener on return', async () => {
    const filters = [...target.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    filters[1].checked = false;
    filters[1].dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(review.state.repoIds).toEqual(['a']);
      expect(review.state.comparing).toBe(false);
      expect(review.state.comparison?.repositories.map((repo) => repo.checkoutId)).toEqual(['a']);
      expect(target.querySelector('button[title="a.txt"]')).not.toBeNull();
    });
    button('a.txt').click();
    await vi.waitFor(() => expect(review.state.selectedFile?.fileKey).toBe('file-a'));
    button('Browse changes').click();
    await vi.waitFor(() => expect(review.state.mode).toBe('seek'));
    marker(13).click();
    await vi.waitFor(() => expect(review.state.to).toBe(13));
    button('Start range here').click();
    await tick();
    marker(11).click();
    await vi.waitFor(() => {
      expect(review.state.to).toBe(11);
      expect(target.textContent).toContain('root:13>11:a:file-a');
    });
    button('Unified').click();
    const search = target.querySelector<HTMLInputElement>('[aria-label="Search changed files"]')!;
    search.value = 'a.txt';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    const canvas = target.querySelector<HTMLElement>('[aria-label="Selected patch"]')!;
    const rail = target.querySelector<HTMLElement>('[aria-label="Change timeline"]')!;
    target.scrollTop = 160;
    canvas.scrollTop = 85;
    rail.scrollLeft = 64;
    target.querySelector<HTMLElement>('[aria-label="Patch hunks"]')!.scrollLeft = 125;
    button('More options').click();
    await tick();
    button('Show in transcript').click();
    expect(showTranscript).toHaveBeenCalledWith(11);
    const view = component as unknown as ReturnType<typeof ChangeHistoryReview>;
    const snapshot = view.capture();
    target.scrollTop = 0;
    await unmount(component!);
    component = undefined;
    review.dispose();
    target.replaceChildren();

    review = new ReviewModel(transport().port, { sessionId: 'session', historyId: 'root' });
    component = mount(ChangeHistoryReview, { target, props: { review, scrollContainer: target, onShowTranscript: showTranscript } as never });
    (component as unknown as ReturnType<typeof ChangeHistoryReview>).restore(snapshot);
    await review.setConnectionState(true);
    await vi.waitFor(() => {
      expect(review.state.mode).toBe('range');
      expect(target.scrollTop).toBe(160);
      expect(review.state.repoIds).toEqual(['a']);
      expect(review.state.from).toBe(13);
      expect(review.state.to).toBe(11);
      expect(target.textContent).toContain('root:13>11:a:file-a');
      expect(target.querySelector<HTMLInputElement>('[aria-label="Search changed files"]')?.value).toBe('a.txt');
      expect(button('Unified').getAttribute('aria-pressed')).toBe('true');
      expect(target.querySelector<HTMLElement>('[aria-label="Selected patch"]')?.scrollTop).toBe(85);
      expect(target.querySelector<HTMLElement>('[aria-label="Change timeline"]')?.scrollLeft).toBe(64);
      expect(target.querySelector<HTMLElement>('[aria-label="Patch hunks"]')?.scrollLeft).toBe(125);
      expect(document.activeElement).toBe(button('More options'));
    });
  });
});

async function mountDetached(onReturn: () => void): Promise<void> {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  review.dispose();
  target.replaceChildren();
  component = mount(Transcript, { target, props: { sessionId: 'root', historyId: 'checkout-history', pointId: 42, onReturn } });
  await tick();
}

describe('transcript navigation', () => {
  it('uses a matching mounted transcript without routing or opening a session', () => {
    const showEntry = vi.fn((_sessionId: string, _entryId: string, _endId: string, jump: PendingTranscriptJump) => {
      jump.settled();
      return true;
    });
    const navigate = vi.fn();
    navigateToTranscript(
      { sessionId: 'root', historyId: 'history', pointId: 42, anchor: { kind: 'available', sessionId: 'child', entryId: 'answer', turnEndEntryId: 'result', branch: 'current' } },
      { showEntry, navigate },
    );
    expect(showEntry).toHaveBeenCalledWith('child', 'answer', 'result', expect.any(Object));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('routes an unmounted source to its read-only history with encoded identities', () => {
    const navigate = vi.fn();
    navigateToTranscript(
      { sessionId: 'root /?', historyId: 'checkout #1', pointId: 42, anchor: { kind: 'available', sessionId: 'child', entryId: 'answer', branch: 'abandoned' } },
      { showEntry: () => false, navigate },
    );
    expect(navigate).toHaveBeenCalledWith('/change-history/root%20%2F%3F/checkout%20%231/transcript/42');
  });

  it('routes detached if the mounted transcript no longer has the recorded turn end', () => {
    const showEntry = vi.fn(() => false);
    const navigate = vi.fn();
    navigateToTranscript(
      { sessionId: 'root', historyId: 'history', pointId: 42, anchor: { kind: 'available', sessionId: 'child', entryId: 'answer', turnEndEntryId: 'result', branch: 'current' } },
      { showEntry, navigate },
    );
    expect(showEntry).toHaveBeenCalledWith('child', 'answer', 'result', expect.any(Object));
    expect(navigate).toHaveBeenCalledWith('/change-history/root/history/transcript/42');
  });

  it('does not route an invalidated jump after the review route changes', () => {
    type JumpState = { current: boolean; jump?: PendingTranscriptJump };
    const state: JumpState = { current: true };
    const navigate = vi.fn();
    navigateToTranscript(
      { sessionId: 'root', historyId: 'history', pointId: 42, anchor: { kind: 'available', sessionId: 'child', entryId: 'answer', turnEndEntryId: 'result', branch: 'current' } },
      {
        showEntry: (_sessionId, _entryId, _endId, jump) => {
          state.jump = jump;
          return true;
        },
        navigate,
        isCurrent: () => state.current,
      },
    );
    state.current = false;
    state.jump?.invalidated();
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'available', sessionId: 'child', entryId: 'answer', branch: 'current' },
    { kind: 'available', sessionId: 'child', entryId: 'answer', turnEndEntryId: 'result', branch: 'abandoned' },
  ] as const)('routes detached when the current completed branch is not established', (anchor) => {
    const showEntry = vi.fn(() => true);
    const navigate = vi.fn();
    navigateToTranscript({ sessionId: 'root', historyId: 'history', pointId: 42, anchor }, { showEntry, navigate });
    expect(showEntry).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/change-history/root/history/transcript/42');
  });

  it('does not navigate or inspect a baseline or unavailable anchor', () => {
    const showEntry = vi.fn(() => true);
    const navigate = vi.fn();
    for (const kind of ['none', 'unavailable'] as const) {
      navigateToTranscript({ sessionId: 'root', historyId: 'history', pointId: 1, anchor: { kind } }, { showEntry, navigate });
    }
    expect(showEntry).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('read-only transcript route', () => {
  it.each([
    ['root', 'abandoned'],
    ['child', 'current'],
  ] as const)('shows and focuses the persisted %s %s anchor without opening a session', async (sessionId, branch) => {
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    const messages = Array.from({ length: 150 }, (_, index) => ({
      role: 'assistant' as const,
      entryId: `entry-${index}`,
      content: [{ type: 'text' as const, text: `Persisted answer ${index}` }],
    }));
    transcriptConnection.send.mockResolvedValue({ id: 'transcript', success: true, data: { kind: 'available', sessionId, entryId: 'entry-5', branch, messages } });
    const returnToReview = vi.fn();
    try {
      await mountDetached(returnToReview);
      await vi.waitFor(() => {
        expect(document.activeElement).not.toBe(document.body);
        expect(target.contains(document.activeElement)).toBe(true);
        expect(document.activeElement?.textContent).toContain('Persisted answer 5');
      });
      expect(transcriptConnection.send).toHaveBeenCalledWith({ type: 'get_change_transcript', sessionId: 'root', historyId: 'checkout-history', pointId: 42 });
      expect(target.querySelector('textarea')).toBeNull();
      expect(target.querySelector('button[title="Redo from here"]')).toBeNull();
      expect(target.querySelector('button[aria-label="Fork from this message"]')).toBeNull();
      if (branch === 'abandoned') {
        expect(target.textContent).toContain('Abandoned');
      }
      button('Return to review').click();
      expect(returnToReview).toHaveBeenCalledOnce();
      expect(transcriptConnection.send.mock.calls.map(([command]) => command.type)).toEqual(['get_change_transcript']);
    } finally {
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it('renders persisted tool outputs and errors on the anchored assistant message', async () => {
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    const stylesheet = document.createElement('style');
    stylesheet.textContent = '.pointer-events-none { pointer-events: none; }';
    document.head.append(stylesheet);
    const messages = [
      {
        role: 'assistant',
        entryId: 'anchor',
        content: [
          { type: 'text', text: 'Inspecting files' },
          { type: 'tool_call', toolCallId: 'read-1', toolName: 'read', args: { path: 'file.txt' } },
          { type: 'tool_call', toolCallId: 'bash-1', toolName: 'bash', args: { command: 'false' } },
        ],
      },
      { role: 'toolResult', entryId: 'read-result', content: [{ type: 'tool_result', toolCallId: 'read-1', toolName: 'read', result: 'original file' }] },
      { role: 'toolResult', entryId: 'bash-result', content: [{ type: 'tool_result', toolCallId: 'bash-1', toolName: 'bash', result: 'command failed', isError: true }] },
    ];
    transcriptConnection.send.mockResolvedValue({ success: true, data: { kind: 'available', sessionId: 'child', entryId: 'anchor', branch: 'abandoned', messages } });
    try {
      await mountDetached(vi.fn());
      await vi.waitFor(() => {
        expect(target.querySelectorAll('.tool-header')).toHaveLength(2);
        expect(document.activeElement?.textContent).toContain('Inspecting files');
      });
      const headers = [...target.querySelectorAll<HTMLButtonElement>('.tool-header')];
      expect(headers[0].textContent).toContain('completed');
      expect(headers[1].textContent).toContain('Error');
      expect(getComputedStyle(headers[0]).pointerEvents).not.toBe('none');
      expect(headers[1].closest('.tool-error')).not.toBeNull();
      headers.forEach((header) => header.click());
      await vi.waitFor(() => {
        expect(target.textContent).toContain('original file');
        expect(target.textContent).toContain('command failed');
      });
      expect(target.querySelector('textarea')).toBeNull();
      expect(target.querySelector('button[title="Redo from here"]')).toBeNull();
      expect(target.querySelector('button[aria-label="Fork from this message"]')).toBeNull();
    } finally {
      if (component) {
        await unmount(component);
      }
      component = undefined;
      await tick();
      stylesheet.remove();
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it('keeps reused tool results with their own assistant rows, including an image-only error and a missing result', async () => {
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    const firstImage = `/i/${'b'.repeat(64)}`;
    const secondImage = `/i/${'c'.repeat(64)}`;
    const usage = (cost: number) => ({
      input: 1,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1,
      cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
    });
    const messages = [
      {
        role: 'assistant',
        entryId: 'first',
        content: [
          { type: 'text', text: 'First turn' },
          { type: 'tool_call', toolCallId: 'reused', toolName: 'ssh_read', args: {} },
        ],
      },
      { role: 'user', entryId: 'chat-post', submissionId: 'queued-post', username: 'Ada', content: [{ type: 'text', text: 'Queued chat post' }] },
      {
        role: 'toolResult',
        entryId: 'first-result',
        usage: usage(0.1),
        content: [{ type: 'tool_result', toolCallId: 'reused', toolName: 'ssh_read', images: [{ url: firstImage, mimeType: 'image/png' }], isError: true }],
      },
      {
        role: 'assistant',
        entryId: 'second',
        content: [
          { type: 'text', text: 'Second turn' },
          { type: 'tool_call', toolCallId: 'reused', toolName: 'ssh_read', args: {} },
        ],
      },
      {
        role: 'toolResult',
        entryId: 'second-result',
        usage: usage(0.2),
        content: [{ type: 'tool_result', toolCallId: 'reused', toolName: 'ssh_read', result: 'Second output', images: [{ url: secondImage, mimeType: 'image/png' }] }],
      },
      {
        role: 'assistant',
        entryId: 'anchor',
        content: [
          { type: 'text', text: 'Unfinished turn' },
          { type: 'tool_call', toolCallId: 'reused', toolName: 'ssh_read', args: {} },
        ],
      },
    ];
    transcriptConnection.send.mockResolvedValue({ success: true, data: { kind: 'available', sessionId: 'child', entryId: 'anchor', branch: 'abandoned', messages } });
    try {
      await mountDetached(vi.fn());
      await vi.waitFor(() => {
        expect(document.activeElement?.textContent).toContain('Unfinished turn');
        expect(target.querySelectorAll('.tool-header')).toHaveLength(3);
      });
      const rows = [...target.querySelectorAll<HTMLElement>('.transcript-row')].filter((row) => row.querySelector('.tool-header'));
      rows.forEach((row) => row.querySelector<HTMLButtonElement>('.tool-header')!.click());
      await tick();
      expect(rows[0].querySelector<HTMLImageElement>('img')?.getAttribute('src')).toBe(firstImage);
      expect(rows[0].querySelector('.tool-error')).not.toBeNull();
      expect(rows[0].textContent).toContain('Error');
      expect(rows[0].querySelector('.assistant-cost')?.textContent).toContain('$0.10');
      expect(rows[0].textContent).not.toContain('Second output');
      expect(rows[1].querySelector<HTMLImageElement>('img')?.getAttribute('src')).toBe(secondImage);
      expect(rows[1].textContent).toContain('Second output');
      expect(rows[1].querySelector('.assistant-cost')?.textContent).toContain('$0.20');
      expect(rows[1].querySelector('.tool-error')).toBeNull();
      expect(rows[2].querySelector('img')).toBeNull();
      expect(rows[2].querySelector('.assistant-cost')).toBeNull();
      expect(rows[2].textContent).not.toContain('Second output');
      expect(rows[2].textContent).not.toContain('completed');
      expect(target.querySelector('textarea')).toBeNull();
      expect(target.querySelector('button[title="Redo from here"]')).toBeNull();
      expect(target.querySelector('button[aria-label="Fork from this message"]')).toBeNull();
      expect(transcriptConnection.send.mock.calls.map(([command]) => command.type)).toEqual(['get_change_transcript']);
    } finally {
      if (component) {
        await unmount(component);
      }
      component = undefined;
      await tick();
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it.each(['ssh_read', 'codemode'])('does not assign an ambiguous result to duplicate %s calls in one assistant row', async (toolName) => {
    vi.stubGlobal('ResizeObserver', StubResizeObserver);
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    const call = { type: 'tool_call', toolCallId: 'reused', toolName, args: {} };
    const messages = [
      { role: 'assistant', entryId: 'anchor', content: [{ type: 'text', text: 'Duplicate calls' }, call, { ...call }] },
      { role: 'toolResult', entryId: 'result', content: [{ type: 'tool_result', toolCallId: 'reused', toolName, result: 'Ambiguous output' }] },
    ];
    transcriptConnection.send.mockResolvedValue({ success: true, data: { kind: 'available', sessionId: 'root', entryId: 'anchor', branch: 'current', messages } });
    try {
      await mountDetached(vi.fn());
      await vi.waitFor(() => expect(document.activeElement?.textContent).toContain('Duplicate calls'));
      target.querySelectorAll<HTMLButtonElement>('.tool-header').forEach((header) => header.click());
      await tick();
      expect(target.textContent).not.toContain('Ambiguous output');
    } finally {
      if (component) {
        await unmount(component);
      }
      component = undefined;
      await tick();
      vi.unstubAllGlobals();
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it.each(['__proto__', 'constructor', 'toString'])('renders the reserved tool ID %s without changing built-in objects', async (toolCallId) => {
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    const builtins = [Object.prototype, Object, Object.prototype.toString];
    const properties = ['status', 'result', 'data', 'images', 'isError', 'durationMs'];
    const descriptors = builtins.map((value) => properties.map((property) => Object.getOwnPropertyDescriptor(value, property)));
    const messages = [
      {
        role: 'assistant',
        entryId: 'anchor',
        content: [
          { type: 'text', text: 'Reserved ID' },
          { type: 'tool_call', toolCallId, toolName: 'ssh_read', args: {} },
        ],
      },
      { role: 'toolResult', entryId: 'result', content: [{ type: 'tool_result', toolCallId, toolName: 'ssh_read', result: 'Safe result' }] },
    ];
    transcriptConnection.send.mockResolvedValue({ success: true, data: { kind: 'available', sessionId: 'root', entryId: 'anchor', branch: 'current', messages } });
    try {
      await mountDetached(vi.fn());
      await vi.waitFor(() => expect(document.activeElement?.textContent).toContain('Reserved ID'));
      target.querySelector<HTMLButtonElement>('.tool-header')!.click();
      await tick();
      expect(target.textContent).toContain('Safe result');
      for (const [index, builtin] of builtins.entries()) {
        for (const [propertyIndex, property] of properties.entries()) {
          expect(Object.getOwnPropertyDescriptor(builtin, property)).toEqual(descriptors[index][propertyIndex]);
        }
      }
    } finally {
      if (component) {
        await unmount(component);
      }
      component = undefined;
      await tick();
      for (const [index, builtin] of builtins.entries()) {
        for (const [propertyIndex, property] of properties.entries()) {
          const descriptor = descriptors[index][propertyIndex];
          if (descriptor) {
            Object.defineProperty(builtin, property, descriptor);
          } else {
            Reflect.deleteProperty(builtin, property);
          }
        }
      }
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it('shows saved codemode call summaries and output in a detached transcript', async () => {
    vi.stubGlobal('ResizeObserver', StubResizeObserver);
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    const messages = [
      { role: 'assistant', entryId: 'anchor', content: [{ type: 'tool_call', toolCallId: 'script', toolName: 'codemode', args: { code: 'text(1)' } }] },
      {
        role: 'toolResult',
        entryId: 'result',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'script',
            toolName: 'codemode',
            result: 'Saved final output',
            data: { calls: [{ id: 'nested', name: 'read', args: '{"path":"saved.txt"}', status: 'error' }] },
            images: [{ url: `/i/${'a'.repeat(64)}`, mimeType: 'image/png' }],
          },
        ],
      },
    ];
    transcriptConnection.send.mockResolvedValue({ success: true, data: { kind: 'available', sessionId: 'root', entryId: 'anchor', branch: 'current', messages } });
    try {
      await mountDetached(vi.fn());
      await vi.waitFor(() => {
        expect(target.textContent).toContain('saved.txt');
        expect(target.textContent).toContain('Saved final output');
        expect(target.querySelector('img[alt="Codemode output image 1"]')?.getAttribute('src')).toBe(`/i/${'a'.repeat(64)}`);
        expect(document.activeElement?.textContent).toContain('codemode');
      });
      expect(target.textContent).toContain('Error');
      expect(target.querySelector('button[title="Redo from here"]')).toBeNull();
    } finally {
      if (component) {
        await unmount(component);
      }
      component = undefined;
      await tick();
      vi.unstubAllGlobals();
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it('keeps reused codemode results and saved call summaries on their own rows', async () => {
    vi.stubGlobal('ResizeObserver', StubResizeObserver);
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    const assistant = (entryId: string) => ({
      role: 'assistant',
      entryId,
      content: [{ type: 'tool_call', toolCallId: 'script', toolName: 'codemode', args: { code: 'text(1)' } }],
    });
    const result = (entryId: string, label: string) => ({
      role: 'toolResult',
      entryId,
      content: [
        {
          type: 'tool_result',
          toolCallId: 'script',
          toolName: 'codemode',
          result: `${label} output`,
          data: { calls: [{ id: `${label}-read`, name: 'read', args: `{"path":"${label}.txt"}`, status: 'ok' }] },
        },
      ],
    });
    const messages = [assistant('first'), result('first-result', 'first'), assistant('anchor'), result('second-result', 'second')];
    transcriptConnection.send.mockResolvedValue({ success: true, data: { kind: 'available', sessionId: 'root', entryId: 'anchor', branch: 'current', messages } });
    try {
      await mountDetached(vi.fn());
      await vi.waitFor(() => expect(target.textContent).toContain('second.txt'));
      const rows = [...target.querySelectorAll<HTMLElement>('.transcript-row')].filter((row) => row.querySelector('.tool-header'));
      expect(rows).toHaveLength(2);
      expect(rows[0].textContent).toContain('first.txt');
      expect(rows[0].textContent).toContain('first output');
      expect(rows[0].textContent).not.toContain('second output');
      expect(rows[1].textContent).toContain('second.txt');
      expect(rows[1].textContent).toContain('second output');
      expect(rows[1].textContent).not.toContain('first output');
    } finally {
      if (component) {
        await unmount(component);
      }
      component = undefined;
      await tick();
      vi.unstubAllGlobals();
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it.each([
    { kind: 'unavailable' },
    {
      kind: 'available',
      sessionId: 'root',
      entryId: 'missing',
      branch: 'current',
      messages: [{ role: 'assistant', entryId: 'other', content: [{ type: 'text', text: 'Other entry' }] }],
    },
  ])('shows unavailable when the requested anchor cannot be rendered', async (data) => {
    transcriptConnection.send.mockResolvedValue({ id: 'transcript', success: true, data });
    await mountDetached(vi.fn());
    await vi.waitFor(() => expect(target.textContent?.toLowerCase()).toContain('unavailable'));
    expect(target.textContent).not.toContain('Other entry');
    expect(transcriptConnection.send.mock.calls.map(([command]) => command.type)).toEqual(['get_change_transcript']);
  });
});
