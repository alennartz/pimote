import { describe, expect, it } from 'vitest';
import { ConfigRuntime } from './config-runtime.js';
import { parseConfig } from './config.js';
import type { PimoteConfig } from './config.js';

const base: PimoteConfig = {
  roots: ['/workspace'],
  managerRoot: '/workspace/manager',
  port: 3000,
  idleTimeout: 1000,
  bufferSize: 100,
};

describe('native theme configuration', () => {
  it('defaults the native theme to Pimote Dark', () => {
    expect(parseConfig('{"roots":["/workspace"]}', '/tmp/config.json', '/home/user').defaultTheme).toBe('pimote/dark');
  });

  it('honors an explicit Pimote Light default', () => {
    expect(parseConfig('{"roots":["/workspace"],"defaultTheme":"pimote/light"}', '/tmp/config.json', '/home/user').defaultTheme).toBe('pimote/light');
  });

  it('migrates a legacy built-in default theme ID', () => {
    expect(parseConfig('{"roots":["/workspace"],"defaultTheme":"nord/nord"}', '/tmp/config.json', '/home/user').defaultTheme).toBe('pimote/nord');
  });

  it('keeps the live default theme when unrelated native fields reload', () => {
    const runtime = new ConfigRuntime({ configPath: '/tmp/config.json', config: { ...base, defaultTheme: 'pimote/light' } });

    runtime.apply({ ...base, defaultTheme: 'pimote/nord', tagSnippets: ['context'] });

    expect(runtime.snapshot().defaultTheme).toBe('pimote/nord');
  });
});
