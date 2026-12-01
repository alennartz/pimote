import { describe, expect, it } from 'vitest';
import { isFileGetData } from './wire-guards.js';

describe('isFileGetData', () => {
  it.each([
    ['an existing file', { path: '/file', exists: true, content: 'text' }],
    ['empty strings and a missing file', { path: '', exists: false, content: '' }],
    ['extra fields and nonempty content for a missing file', { path: '/file', exists: false, content: 'text', extra: 1 }],
    ['inherited fields', Object.setPrototypeOf({}, { path: '/file', exists: true, content: 'text' })],
  ])('accepts %s', (_description, data) => {
    expect(isFileGetData(data)).toBe(true);
  });

  it.each([
    ['null', null],
    ['a primitive', 'file'],
    ['an array with file fields', Object.assign([], { path: '/file', exists: true, content: 'text' })],
    ['a function with file fields', Object.assign(() => {}, { path: '/file', exists: true, content: 'text' })],
    ['a missing path', { exists: true, content: 'text' }],
    ['a non-string path', { path: 1, exists: true, content: 'text' }],
    ['a missing exists field', { path: '/file', content: 'text' }],
    ['a non-boolean exists field', { path: '/file', exists: 'true', content: 'text' }],
    ['missing content', { path: '/file', exists: true }],
    ['non-string content', { path: '/file', exists: true, content: null }],
  ])('rejects %s', (_description, data) => {
    expect(isFileGetData(data)).toBe(false);
  });
});
