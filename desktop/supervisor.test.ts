import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openLocal } from './supervisor';

test('bundled server boots without a terminal, reports idle and releases its state on stop', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pimote-supervisor-'));
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    XDG_STATE_HOME: home,
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEMP: tmpdir(),
    TMP: tmpdir(),
  };
  try {
    for (const _ of [1, 2]) {
      const backend = await openLocal(join(home, 'pimote'), resolve(import.meta.dir, '../bin/pimote.js'), env);
      if (backend.kind !== 'owned') {
        throw new Error('Expected owned server');
      }
      try {
        expect(new URL(backend.url).hostname).toBe('127.0.0.1');
        expect(await backend.hasActiveWork()).toBe(false);
        const response = await fetch(backend.url, { redirect: 'manual' });
        expect(response.headers.get('set-cookie')).toContain('HttpOnly');
      } finally {
        await backend.stop();
      }
      expect(await backend.exited).toBe(0);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 40_000);
