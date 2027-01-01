import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { PersistedConversation } from './persistence.js';
import { createMockStorage } from '../../test/storage-fixtures.js';

// Storage mocks — Node v25 has a built-in localStorage that shadows jsdom's,
// but it's non-functional without --localstorage-file. We provide our own
// Map-backed mocks on globalThis to test the persistence module. localStorage
// and sessionStorage get separate maps, so tests can pin which storage a
// value lands in.

let mockLocalStorage: Storage;
let mockSessionStorage: Storage;

beforeEach(() => {
  mockLocalStorage = createMockStorage();
  mockSessionStorage = createMockStorage();
  vi.stubGlobal('localStorage', mockLocalStorage);
  vi.stubGlobal('sessionStorage', mockSessionStorage);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// Dynamic import to pick up the stubbed localStorage each time.
// The module is pure functions that reference `localStorage` at call time,
// so a static import works fine.
const {
  getClientId,
  setClientId,
  getActiveConversations,
  setActiveConversations,
  clearActiveConversations,
  getUser,
  setUser,
  getShowArchived,
  setShowArchived,
  getConversationDraft,
  setConversationDraft,
  clearConversationDraft,
} = await import('./persistence.js');

describe('Persistence — Client ID', () => {
  it('returns null when no clientId has been stored', () => {
    expect(getClientId()).toBeNull();
  });

  it('round-trips a clientId through set and get', () => {
    setClientId('abc-123');
    expect(getClientId()).toBe('abc-123');
  });

  it('overwrites a previously stored clientId', () => {
    setClientId('first');
    setClientId('second');
    expect(getClientId()).toBe('second');
  });

  it('keeps the client id out of localStorage — tabs must not share it', () => {
    setClientId('tab-local');
    expect(mockSessionStorage.getItem('pimote:clientId')).toBe('tab-local');
    expect(mockLocalStorage.getItem('pimote:clientId')).toBeNull();
  });

  it('returns null when sessionStorage.getItem throws', () => {
    vi.spyOn(mockSessionStorage, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    expect(getClientId()).toBeNull();
  });

  it('silently swallows errors on setClientId', () => {
    vi.spyOn(mockSessionStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(() => setClientId('abc')).not.toThrow();
  });
});

describe('Persistence — User', () => {
  it('returns null before any user has been set', () => {
    expect(getUser()).toBeNull();
  });

  it('round-trips the user name through set and get', () => {
    setUser('alenna');
    expect(getUser()).toBe('alenna');
  });

  it('overwrites a previously stored user', () => {
    setUser('alenna');
    setUser('default');
    expect(getUser()).toBe('default');
  });

  it('normalizes the stored name to the server-side profile key rule', () => {
    setUser('  alenna  ');
    expect(getUser()).toBe('alenna');
    setUser('a'.repeat(100));
    expect(getUser()).toBe('a'.repeat(64));
  });
});

describe('Persistence — Active Conversations', () => {
  it('returns an empty array when nothing is stored', () => {
    expect(getActiveConversations()).toEqual([]);
  });

  it('round-trips a list of conversations through set and get', () => {
    const conversations: Array<PersistedConversation> = [
      { conversationId: 's1', workspacePath: '/home/user/project-a' },
      { conversationId: 's2', workspacePath: '/home/user/project-b' },
    ];
    setActiveConversations(conversations);
    expect(getActiveConversations()).toEqual(conversations);
  });

  it('returns an empty array for an empty stored list', () => {
    setActiveConversations([]);
    expect(getActiveConversations()).toEqual([]);
  });

  it('filters out entries with missing conversationId', () => {
    mockLocalStorage.setItem('pimote:activeConversations', JSON.stringify([{ conversationId: 's1', workspacePath: '/path' }, { workspacePath: '/no-conversation-id' }]));
    const result = getActiveConversations();
    expect(result).toEqual([{ conversationId: 's1', workspacePath: '/path' }]);
  });

  it('filters out entries with missing workspacePath', () => {
    mockLocalStorage.setItem('pimote:activeConversations', JSON.stringify([{ conversationId: 's1' }, { conversationId: 's2', workspacePath: '/path' }]));
    const result = getActiveConversations();
    expect(result).toEqual([{ conversationId: 's2', workspacePath: '/path' }]);
  });

  it('filters out non-object entries', () => {
    mockLocalStorage.setItem('pimote:activeConversations', JSON.stringify(['not-an-object', 42, null]));
    expect(getActiveConversations()).toEqual([]);
  });

  it('returns an empty array when stored value is not a JSON array', () => {
    mockLocalStorage.setItem('pimote:activeConversations', '"just a string"');
    expect(getActiveConversations()).toEqual([]);
  });

  it('returns an empty array when stored value is invalid JSON', () => {
    mockLocalStorage.setItem('pimote:activeConversations', '{broken json');
    expect(getActiveConversations()).toEqual([]);
  });

  it('returns an empty array when localStorage.getItem throws', () => {
    vi.spyOn(mockLocalStorage, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    expect(getActiveConversations()).toEqual([]);
  });

  it('silently swallows errors on setActiveConversations', () => {
    vi.spyOn(mockLocalStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(() => setActiveConversations([{ conversationId: 's1', workspacePath: '/p' }])).not.toThrow();
  });

  it('empties the active-conversation list on clearActiveConversations', () => {
    setActiveConversations([
      { conversationId: 's1', workspacePath: '/home/user/project-a' },
      { conversationId: 's2', workspacePath: '/home/user/project-b' },
    ]);

    clearActiveConversations();

    expect(getActiveConversations()).toEqual([]);
    expect(mockLocalStorage.getItem('pimote:activeConversations')).toBeNull();
  });
});

describe('Persistence — Conversation drafts', () => {
  it('round-trips text through per-tab sessionStorage', () => {
    setConversationDraft('s1', { text: 'unsent prompt' });

    expect(getConversationDraft('s1')).toEqual({ text: 'unsent prompt' });
    expect(mockLocalStorage.getItem('pimote:conversationDrafts')).toBeNull();
  });

  it('keeps drafts isolated by conversation id and user profile', () => {
    setConversationDraft('s1', { text: 'first' });
    setUser('other');

    expect(getConversationDraft('s2')).toEqual({ text: '' });
    expect(getConversationDraft('s1')).toEqual({ text: '' });
  });

  it('restores a legacy draft only for the local origin and does not resurrect it after sending', () => {
    setConversationDraft('same', { text: 'unsent' });
    expect(getConversationDraft('office~same', 'home').text).toBe('');
    expect(getConversationDraft('home~same', 'home').text).toBe('unsent');
    clearConversationDraft('home~same');
    expect(getConversationDraft('home~same', 'home').text).toBe('');
  });

  it('clears one conversation draft without touching another', () => {
    setConversationDraft('s1', { text: 'first' });
    setConversationDraft('s2', { text: 'second' });

    clearConversationDraft('s1');

    expect(getConversationDraft('s1')).toEqual({ text: '' });
    expect(getConversationDraft('s2')).toEqual({ text: 'second' });
  });
});

describe('Persistence — Sidebar Preferences', () => {
  it('defaults showArchived to false', () => {
    expect(getShowArchived()).toBe(false);
  });

  it('round-trips showArchived through localStorage', () => {
    setShowArchived(true);
    expect(getShowArchived()).toBe(true);
    setShowArchived(false);
    expect(getShowArchived()).toBe(false);
  });
});
