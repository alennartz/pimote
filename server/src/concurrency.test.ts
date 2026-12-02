import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import { raceSignal } from './concurrency.js';

describe('raceSignal', () => {
  it('releases the abort listener when the work succeeds or fails', async () => {
    const { signal } = new AbortController();
    await expect(raceSignal(Promise.resolve('done'), signal)).resolves.toBe('done');
    await expect(raceSignal(Promise.reject(new Error('failed')), signal)).rejects.toThrow('failed');
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('returns the abort reason even if the work already failed before the call', async () => {
    const reason = new Error('cancelled');
    await expect(raceSignal(Promise.reject(new Error('background failure')), AbortSignal.abort(reason))).rejects.toBe(reason);
  });
});
