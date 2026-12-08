import { describe, expect, it } from 'vitest';
import { extractCodemodeCode } from './codemode-content.js';
import type { CodemodeArgs } from './codemode-content.js';

describe('extractCodemodeCode', () => {
  it('returns the code string from finalized args', () => {
    const args: CodemodeArgs = { code: 'return text("hi");\n' };
    expect(extractCodemodeCode(args)).toBe('return text("hi");\n');
  });

  it('returns an empty string for the empty code field', () => {
    expect(extractCodemodeCode({ code: '' })).toBe('');
  });

  it('returns an empty string when code is missing', () => {
    expect(extractCodemodeCode({})).toBe('');
  });

  it('returns an empty string when code is not a string', () => {
    expect(extractCodemodeCode({ code: 123 })).toBe('');
  });

  it('returns an empty string for null, undefined, and non-objects', () => {
    expect(extractCodemodeCode(null)).toBe('');
    expect(extractCodemodeCode(undefined)).toBe('');
    expect(extractCodemodeCode('code')).toBe('');
    expect(extractCodemodeCode(42)).toBe('');
  });
});
