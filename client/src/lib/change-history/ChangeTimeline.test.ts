// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import ChangeTimeline from './ChangeTimeline.svelte';
import { ChangeHistoryReview } from './review.svelte.js';
import { history, transport } from './fixtures.test-support.js';

let component: ReturnType<typeof mount>;
let review: ChangeHistoryReview;
let target: HTMLDivElement;
let recorded: ReturnType<typeof history>;
const transcript = vi.fn();

beforeEach(async () => {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
  recorded = history();
  const fixture = transport((command) => (command.type === 'get_change_history' ? { id: 'history', success: true, data: { history: recorded } } : undefined));
  review = new ChangeHistoryReview(fixture.port, { conversationId: 'conversation', historyId: 'root' });
  await review.setConnectionState(true);
  target = document.createElement('div');
  document.body.append(target);
  component = mount(ChangeTimeline, { target, props: { review, onShowTranscript: transcript } });
  await tick();
});

afterEach(async () => {
  await unmount(component);
  review.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function button(name: string, inDialog = !!target.querySelector('dialog')): HTMLButtonElement {
  const scope = inDialog ? target.querySelector('dialog')! : target;
  const result = [...scope.querySelectorAll('button')].find((item) => (item.ariaLabel ?? item.textContent.trim()).startsWith(name));
  expect(result, name).toBeDefined();
  return result!;
}

async function click(name: string): Promise<void> {
  button(name).click();
  await tick();
}

async function key(key: string, control: HTMLElement = target.querySelector('[aria-label="Change timeline"]')!): Promise<void> {
  control.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  await tick();
}

describe('compact timeline', () => {
  it('starts at all changes and seeks through recorded changes, not empty captures, by marker, buttons and keyboard', async () => {
    await review.selectFile('a', 'file-a');
    expect(button('Browse timeline').textContent).toContain('All changes');
    expect(target.textContent).not.toContain('Explore timeline');
    expect(target.textContent).toContain('2 unavailable captures');
    await click('Change 2 ·');
    await vi.waitFor(() => expect(review.state.patch).toMatchObject({ patch: expect.stringContaining('11>12:a:file-a') }));
    expect(button('Browse timeline').textContent).toContain('2 of 5');
    await click('Next change');
    expect(review.state.to).toBe(13);
    await key('Home');
    expect(review.state.to).toBe(11);
    expect(button('Previous change').disabled).toBe(true);
    await key('ArrowRight');
    expect(review.state.to).toBe(12);
    await key('ArrowLeft');
    expect(review.state.to).toBe(11);
    await key('End');
    expect(review.state.to).toBe(17);
    expect(button('Next change').disabled).toBe(true);
    await click('Baseline ·');
    expect(review.state).toMatchObject({ mode: 'summary', from: 10, to: 18 });
  });

  it('steps back from the summary to the most recent change even when it ends at the latest snapshot', async () => {
    recorded = { ...recorded, points: recorded.points.slice(0, 3) };
    await review.refresh();
    await tick();
    await click('Previous change');
    expect(review.state).toMatchObject({ mode: 'seek', from: 11, to: 12 });
  });

  it('distinguishes snapshots in the same minute and omits redundant captures without hiding selected endpoints or gaps', async () => {
    recorded = { ...recorded, points: recorded.points.map((point) => ({ ...point, timestamp: recorded.points[0].timestamp })) };
    await review.refresh();
    await tick();
    expect(button('Change 2 ·').textContent).toContain('S12');
    await click('Compare snapshots');
    expect(target.querySelector('dialog [aria-label^="Capture 15 ·"]')).toBeNull();
    expect(button('Capture 16 ·').textContent).toContain('Capture unavailable');
    await click('Change 2 ·');
    await click('Only this change');
    await click('Compare S11 to S12');
    expect(review.state).toMatchObject({ from: 11, to: 12 });
    await review.compareRange(12, 15);
    await click('Compare snapshots');
    expect(button('Capture 15 ·').textContent).toContain('No changes');
  });

  it('preserves exact pinned captures across checkout changes and uses the filtered stops for navigation', async () => {
    await review.compareRange(11, 15);
    await review.setRepositories(['b']);
    await tick();
    expect(button('Capture 11 ·').title).toContain('No changes');
    expect(button('Capture 15 ·').ariaPressed).toBe('true');
    expect(button('Compare snapshots').title).toContain('Snapshot 11 → snapshot 15');
    await click('Previous change');
    expect(review.state).toMatchObject({ mode: 'seek', from: 12, to: 13 });
    expect(button('Browse timeline').textContent).toContain('2 of 2');
  });

  it('reports a partial change and distinguishes unknown deltas from unavailable captures', async () => {
    const [baseline, first, second] = recorded.points;
    const unavailable = { kind: 'unavailable' as const, checkoutId: 'b' };
    recorded = {
      ...recorded,
      points: [
        baseline,
        { ...first, availability: { ...first.availability, b: 'unavailable' }, deltas: { ...first.deltas, b: unavailable } },
        { ...second, deltas: { ...second.deltas, b: unavailable } },
      ],
    };
    await review.refresh();
    await tick();
    expect(button('Change 1 ·').textContent).toContain('1 known file +1? −0?');
    await review.setRepositories(['b']);
    await tick();
    expect(target.textContent).toContain('1 unavailable capture');
    expect(button('Previous change').disabled).toBe(true);
    await click('Compare snapshots');
    expect(button('Capture 11 ·').textContent).toContain('Capture unavailable');
    expect(button('Capture 12 ·').textContent).toContain('Changes unknown');
    await click('Capture 11 ·');
    await click('Start here');
    await click('Compare ');
    expect(review.state).toMatchObject({ mode: 'range', from: 11, to: 12 });
    recorded = { ...recorded, points: [baseline, { ...second, deltas: { ...second.deltas, b: unavailable } }] };
    await review.showSummary();
    await review.refresh();
    await tick();
    expect(target.textContent).toContain('Some timeline changes are unknown');
  });
});

describe('snapshot picker', () => {
  it('compares a draft only after applying, resets to the whole conversation, and dismisses without changing the comparison', async () => {
    await click('Compare snapshots');
    await click('Change 2 ·');
    await click('Start here');
    await click('Change 4 ·');
    await click('End here');
    await vi.waitFor(() => expect(target.querySelector('footer')?.textContent).toContain('2 files'));
    expect(target.querySelector('footer')?.textContent).toContain('Read only');
    expect(review.state.comparison).toMatchObject({ from: 10, to: 18 });
    await click('Compare ');
    expect(review.state).toMatchObject({ mode: 'range', from: 12, to: 14 });
    await click('Compare snapshots');
    await click('All changes');
    await click('Close');
    expect(review.state).toMatchObject({ mode: 'range', from: 12, to: 14 });
    await click('Browse timeline');
    await click('All changes');
    await click('Compare ');
    expect(review.state).toMatchObject({ mode: 'summary', from: 10, to: 18 });
  });

  it('opens the mobile picker without Explore and uses the projected comparison rather than the preceding raw capture', async () => {
    await unmount(component);
    component = mount(ChangeTimeline, { target, props: { review, compact: true, onShowTranscript: transcript } });
    await tick();
    expect(target.querySelector('[data-point-id]')).toBeNull();
    await click('Compare snapshots');
    await click('Change 5 ·');
    await click('Only this change');
    await click('Compare ');
    expect(review.state).toMatchObject({ mode: 'seek', from: 14, to: 17 });
    await click('Browse timeline');
    await click('Change 2 ·');
    await click('Show in transcript');
    expect(transcript).toHaveBeenCalledWith(12);
    expect(review.state.to).toBe(17);
  });

  it('supports keyboard and tap moves, keeping the two endpoints ordered', async () => {
    await click('Compare snapshots');
    await key('ArrowDown', button('Move start'));
    await click('Move end');
    expect(button('Change 1 ·').disabled).toBe(true);
    await click('Change 3 ·');
    await key('End', button('Move start'));
    await click('Move start');
    expect(button('Change 3 ·').disabled).toBe(true);
    target.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }));
    await tick();
    await click('Compare ');
    expect(review.state).toMatchObject({ from: 12, to: 13 });
  });

  it('rolls back a cancelled drag and applies a completed drag', async () => {
    await click('Compare snapshots');
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, 400, this.contains(button('Change 2 ·')) ? 360 : 40);
    });
    const pointer = (type: string, y: number) =>
      button('Move start').dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 3, isPrimary: true, button: 0, pointerType: 'touch', clientY: y }));
    pointer('pointerdown', 20);
    pointer('pointermove', 100);
    await tick();
    expect(target.querySelector('footer')?.textContent).toContain('Pick a new start');
    pointer('pointercancel', 100);
    await tick();
    await click('Compare ');
    expect(review.state.from).toBe(10);
    await click('Compare snapshots');
    pointer('pointerdown', 20);
    pointer('pointermove', 100);
    pointer('pointerup', 100);
    await tick();
    await click('Compare ');
    expect(review.state).toMatchObject({ from: 12, to: 18 });
  });
});
