import { describe, expect, it } from 'vitest';
import { contributionDeadline } from './shared-countdown.js';

describe('shared contribution countdown', () => {
  it.each([
    [0, 2400],
    [4, 3600],
    [100, 24_000],
  ])('allows %i words a %i ms reading window', (words, waitMs) => {
    const now = 10_000;
    expect(contributionDeadline(now, words)).toBe(now + waitMs);
  });

  it('caps added reading time at 24 seconds remaining', () => {
    const now = 10_000;
    expect(contributionDeadline(now, 20, now + 23_000)).toBe(now + 24_000);
  });
});
