import { describe, expect, it } from 'vitest';
import { isFileGetData, isConversationChatSnapshot } from './wire-guards.js';

describe('isConversationChatSnapshot', () => {
  const kickoff = { startedAtMs: 10, deadlineMs: 30, held: true };
  const chat = { participants: ['Ada'], pending: [] };

  it.each([
    chat,
    { ...chat, kickoff },
    { ...chat, typingUsers: ['Ada', 'Bob'], kickoff: { ...kickoff, manualHeld: true, heldBy: 'Bob', autoHeld: true, pausedAtMs: 20 } },
    { ...chat, typingUsers: undefined, kickoff: { ...kickoff, manualHeld: undefined, heldBy: undefined, autoHeld: undefined, pausedAtMs: undefined } },
  ])('accepts compatible chat activity snapshots', (snapshot) => {
    expect(isConversationChatSnapshot(snapshot)).toBe(true);
  });

  it.each([
    { ...chat, typingUsers: 'Ada' },
    { ...chat, typingUsers: [1] },
    ...[{ manualHeld: 'yes' }, { heldBy: 1 }, { autoHeld: 1 }, { pausedAtMs: '20' }, { pausedAtMs: Number.NaN }, { pausedAtMs: Infinity }].map((invalid) => ({
      ...chat,
      kickoff: { ...kickoff, ...invalid },
    })),
  ])('rejects malformed chat activity snapshots', (snapshot) => {
    expect(isConversationChatSnapshot(snapshot)).toBe(false);
  });
});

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
