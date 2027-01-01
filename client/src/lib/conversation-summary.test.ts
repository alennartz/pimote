import { describe, it, expect } from 'vitest';
import { getWorkingDirectoryName } from './conversation-summary.js';

describe('getWorkingDirectoryName', () => {
  it('shows the last directory in an absolute path', () => {
    expect(getWorkingDirectoryName('/work/app/api')).toBe('api');
    expect(getWorkingDirectoryName('/work/app/api/')).toBe('api');
    expect(getWorkingDirectoryName('C:\\work\\api\\')).toBe('api');
    expect(getWorkingDirectoryName(String.raw`/work/has\backslash`)).toBe(String.raw`has\backslash`);
  });

  it('preserves filesystem roots and hides an unknown directory', () => {
    expect(getWorkingDirectoryName('/')).toBe('/');
    expect(getWorkingDirectoryName('C:\\')).toBe('C:\\');
    expect(getWorkingDirectoryName(null)).toBeNull();
    expect(getWorkingDirectoryName('')).toBeNull();
  });
});
