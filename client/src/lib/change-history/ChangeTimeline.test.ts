// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import ChangeTimeline from './ChangeTimeline.svelte';
import { ChangeHistoryReview } from './review.svelte.js';
import { history, transport } from './fixtures.test-support.js';

let component: ReturnType<typeof mount>;
let review: ChangeHistoryReview;
let target: HTMLDivElement;
let fixtureHistory: ReturnType<typeof history>;

beforeEach(async () => {
  fixtureHistory = history();
  const fixture = transport((command) => {
    if (command.type === 'get_change_history') {
      return { id: 'history', success: true, data: { history: structuredClone(fixtureHistory) } };
    }
    return undefined;
  });
  review = new ChangeHistoryReview(fixture.port, { sessionId: 'session', historyId: 'root' });
  await review.setConnectionState(true);
  await review.explore();
  target = document.createElement('div');
  document.body.append(target);
  component = mount(ChangeTimeline, { target, props: { review, compact: true } });
  await tick();
});

afterEach(async () => {
  await unmount(component);
  review.dispose();
  document.body.replaceChildren();
});

describe('timeline selection', () => {
  it('keeps desktop browsing and floor-index range transport unchanged', async () => {
    await unmount(component);
    component = mount(ChangeTimeline, { target, props: { review } });
    await tick();
    expect(target.querySelector('button[aria-label^="Baseline ·"]')).toBeNull();

    await review.pinRange();
    await review.endAtLatest();
    await tick();
    expect(target.querySelector('button[aria-label^="Capture 18 ·"]')).toBeNull();
    expect(target.querySelector<HTMLButtonElement>('[aria-label="Next change"]')!.disabled).toBe(true);
    target.querySelector<HTMLButtonElement>('[aria-label="Previous change"]')!.click();
    await vi.waitFor(() => expect(review.state.to).toBe(14));
  });

  it('shows the compared interval and skips the disabled baseline when browsing', async () => {
    const baseline = target.querySelector<HTMLButtonElement>('button[aria-label^="Baseline ·"]')!;
    expect(baseline.disabled).toBe(true);
    expect(target.querySelector('[aria-label="Selected interval: snapshot 10 to snapshot 11"]')).not.toBeNull();

    target.querySelector<HTMLButtonElement>('[aria-label="Next change"]')!.click();
    await vi.waitFor(() => expect(review.state.to).toBe(12));
    expect(target.querySelector('[aria-label="Selected interval: snapshot 11 to snapshot 12"]')).not.toBeNull();

    const rail = target.querySelector<HTMLElement>('[aria-label="Change timeline"]')!;
    rail.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    await vi.waitFor(() => expect(review.state.to).toBe(11));
    expect(target.querySelector<HTMLButtonElement>('[aria-label="Previous change"]')!.disabled).toBe(true);
    rail.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await vi.waitFor(() => expect(review.state.to).toBe(12));
    rail.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await vi.waitFor(() => expect(review.state.to).toBe(11));
    rail.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    await vi.waitFor(() => expect(review.state.to).toBe(17));
  });

  it('shows an exact range endpoint even when it is not a change stop', async () => {
    await review.pinRange();
    await review.seek(15);
    await tick();
    expect(target.querySelector('[aria-label="Selected interval: snapshot 11 to snapshot 15"]')).not.toBeNull();
    expect(target.querySelector<HTMLButtonElement>('button[aria-label^="Capture 15 ·"]')!.getAttribute('aria-pressed')).toBe('true');
    expect(target.querySelector('.selection-detail')!.textContent).toContain('Snapshot 15');
    expect(target.querySelector('.selection-detail')!.textContent).toContain('No changes');

    await review.seek(10);
    await tick();
    expect(target.querySelector('[aria-label="Selected interval: snapshot 11 to snapshot 10"]')).not.toBeNull();
    expect(target.querySelector<HTMLButtonElement>('button[aria-label^="Baseline ·"]')!.disabled).toBe(false);
  });

  it('returns to the starting snapshot when a range swipe ends where it began', async () => {
    await review.pinRange();
    await review.endAtLatest();
    await tick();
    const geometry = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ left: 0, right: 624, top: 0, bottom: 76, x: 0, y: 0, width: 624, height: 76, toJSON: () => ({}) });
    const touch = (type: string, x: number) =>
      target
        .querySelector<HTMLButtonElement>('button[aria-pressed="true"]')!
        .dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, pointerType: 'touch', button: 0, clientX: x, clientY: 20 }));
    try {
      touch('pointerdown', 300);
      touch('pointermove', 410);
      await vi.waitFor(() => expect(review.state.to).not.toBe(18));
      await tick();
      touch('pointermove', 300);
      await tick();
      touch('pointerup', 300);
      await vi.waitFor(() => expect(review.state.to).toBe(18));
    } finally {
      geometry.mockRestore();
    }
  });

  it('distinguishes unknown changes from an unavailable endpoint capture', async () => {
    fixtureHistory = {
      ...fixtureHistory,
      points: fixtureHistory.points.map((point) => (point.id === 15 ? { ...point, deltas: { ...point.deltas, a: { kind: 'unavailable' as const, checkoutId: 'a' } } } : point)),
    };
    await review.refresh();
    await review.pinRange();
    await review.seek(15);
    await tick();
    expect(target.querySelector('.selection-detail')!.textContent).toContain('Changes unknown');

    await review.seek(16);
    await tick();
    expect(target.querySelector('.selection-detail')!.textContent).toContain('Capture unavailable');
    await review.setRepositories(['b']);
    await tick();
    expect(target.querySelector('.selection-detail')!.textContent).toContain('No changes');
  });
});

describe('timeline range options', () => {
  it('keeps range actions available through the compact disclosure', async () => {
    target.querySelector<HTMLElement>('[aria-label="Range options"]')!.click();
    const actions = target.querySelector('[aria-label="Range actions"]')!;

    function choose(name: string): void {
      const button = [...actions.querySelectorAll('button')].find((item) => item.textContent?.trim() === name);
      expect(button).toBeDefined();
      button!.click();
    }

    choose('Start range here');
    await vi.waitFor(() => expect(review.state.mode).toBe('range'));
    expect([review.state.from, review.state.to]).toEqual([11, 11]);

    choose('Start at baseline');
    await vi.waitFor(() => expect(review.state.from).toBe(10));
    choose('End at latest');
    await vi.waitFor(() => expect(review.state.to).toBe(18));

    choose('Browse changes');
    await vi.waitFor(() => expect(review.state.mode).toBe('seek'));
    expect(target.querySelector('[aria-label="More options"][data-transcript-options]')).not.toBeNull();
  });
});
