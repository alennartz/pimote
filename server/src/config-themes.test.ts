import { describe, expect, it } from 'vitest';
import { parseConfig } from './config.js';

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
});
