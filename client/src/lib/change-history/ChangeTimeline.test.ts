// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import ChangeTimeline from './ChangeTimeline.svelte';
import { ChangeHistoryReview } from './review.svelte.js';
import { transport } from './fixtures.test-support.js';

let component: ReturnType<typeof mount>;
let review: ChangeHistoryReview;
let target: HTMLDivElement;

beforeEach(async () => {
  review = new ChangeHistoryReview(transport().port, { sessionId: 'session', historyId: 'root' });
  await review.setConnectionState(true);
  await review.explore();
  target = document.createElement('div');
  document.body.append(target);
  component = mount(ChangeTimeline, { target, props: { review } });
  await tick();
});

afterEach(async () => {
  await unmount(component);
  review.dispose();
  document.body.replaceChildren();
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
