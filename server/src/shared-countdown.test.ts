import { describe, expect, it } from 'vitest';
import { contributionDeadline } from './shared-countdown.js';

describe('shared contribution countdown', () => {
  it.each([
    [0, 2400],
    [4, 3600],
    [100, 32_400],
    [200, 60_000],
  ])('allows %i words a %i ms reading window', (words, waitMs) => {
    const now = 10_000;
    expect(contributionDeadline(now, words)).toBe(now + waitMs);
  });

  it('caps added reading time at 60 seconds remaining', () => {
    const now = 10_000;
    expect(contributionDeadline(now, 20, now + 59_000)).toBe(now + 60_000);
  });
});
