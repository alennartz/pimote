import { describe, expect, it } from 'vitest';
import { extractWriteContent } from './write-content.js';
import type { WriteArgs } from './write-content.js';

describe('extractWriteContent', () => {
  it('returns the content string from finalized args', () => {
    const args: WriteArgs = { path: '/x.ts', content: 'const x = 1;\n' };
    expect(extractWriteContent(args)).toBe('const x = 1;\n');
  });

  it('returns an empty string for the empty content field', () => {
    expect(extractWriteContent({ path: '/x.ts', content: '' })).toBe('');
  });

  it('returns an empty string when content is missing', () => {
    expect(extractWriteContent({ path: '/x.ts' })).toBe('');
  });

  it('returns an empty string when content is not a string', () => {
    expect(extractWriteContent({ path: '/x.ts', content: 123 })).toBe('');
  });

  it('returns an empty string for null, undefined, and non-objects', () => {
    expect(extractWriteContent(null)).toBe('');
    expect(extractWriteContent(undefined)).toBe('');
    expect(extractWriteContent('content')).toBe('');
    expect(extractWriteContent(42)).toBe('');
  });
});
