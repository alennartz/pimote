import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drive } from './harness.js';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('roundtrip clock driver', () => {
  it('waits for real I/O after a long simulated delay', async () => {
    const operation = new Promise<void>((resolve) => {
      setTimeout(resolve, 60_000);
    }).then(async () => {
      await readFile(new URL(import.meta.url));
      return 'complete';
    });

    await expect(drive(operation, 'mixed timer and I/O work')).resolves.toBe('complete');
  });
});
