// Persistence — browser-storage helpers for client conversation state.
// Per-tab state lives in sessionStorage and survives a page reload. Shared
// preferences and the migration seed live in localStorage.
// All setters silently swallow errors (quota exceeded, private browsing, etc.).
// Getters return null / empty values on missing or corrupted data.

import { resolveUserName } from '@pimote/shared';

const KEY_CLIENT_ID = 'pimote:clientId';
const KEY_CONVERSATION_DRAFTS = 'pimote:conversationDrafts';
const KEY_ACTIVE_CONVERSATIONS = 'pimote:activeConversations';
const KEY_USER = 'pimote:user';
const KEY_NAVIGATION_EXPANDED = 'pimote:navigationExpanded';
const KEY_SHOW_ARCHIVED = 'pimote:showArchived';
const KEY_HIDE_MISSING = 'pimote:hideMissingWorkspaces';
const KEY_DISMISSED_UPDATE_VERSION = 'pimote:dismissedUpdateVersion';

/** Minimal data needed to rehydrate a conversation tab. */
export interface PersistedConversation {
  conversationId: string;
  workspacePath: string;
}

/** Client-owned composer state for one conversation. It stays per tab so two tabs
 *  can edit the same server conversation without sharing unsent text. */
export interface ConversationDraft {
  text: string;
  openReply?: string;
}

const emptyConversationDraft = (): ConversationDraft => ({ text: '' });

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConversationDraft(value: unknown): value is ConversationDraft {
  return isObject(value) && 'text' in value && typeof value.text === 'string';
}

/** Null-prototype map: persisted keys must not reach Object.prototype. */
type ConversationDraftMap = Record<string, ConversationDraft>;

function emptyDraftMap(): ConversationDraftMap {
  const map = {} as ConversationDraftMap;
  Object.setPrototypeOf(map, null);
  // oxlint-disable-next-line quality/no-known-value-widening -- return the null-prototype dictionary through its named owner contract.
  return map;
}

function conversationDraftKey(conversationId: string): string {
  return `${resolveUserName(getUser())}\u0000${conversationId}`;
}

function readConversationDrafts(): Record<string, ConversationDraft> {
  try {
    const raw = sessionStorage.getItem(KEY_CONVERSATION_DRAFTS);
    if (raw === null) {
      return emptyDraftMap();
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed)) {
      return emptyDraftMap();
    }
    const drafts = emptyDraftMap();
    for (const [conversationId, value] of Object.entries(parsed)) {
      if (isConversationDraft(value) && value.text !== '') {
        drafts[conversationId] = { text: value.text, openReply: typeof value.openReply === 'string' ? value.openReply : undefined };
      }
    }
    return drafts;
  } catch {
    return emptyDraftMap();
  }
}

/** This tab's client id. sessionStorage, not localStorage: two tabs must not
 *  share an identity (the server treats a repeat id as a stale-connection
 *  takeover and closes the live socket, so two tabs evict each other in a
 *  loop), but a reload must reclaim its own id so queued-draft attribution
 *  and takeover of the tab's own stale socket keep working. */
export function getClientId(): string | null {
  try {
    return sessionStorage.getItem(KEY_CLIENT_ID);
  } catch {
    return null;
  }
}

export function setClientId(id: string): void {
  try {
    sessionStorage.setItem(KEY_CLIENT_ID, id);
  } catch {
    // best-effort
  }
}

// Conversation drafts (per tab — sessionStorage)

export function getConversationDraft(conversationId: string, serverId?: string): ConversationDraft {
  const drafts = readConversationDrafts();
  const key = conversationDraftKey(conversationId);
  if (serverId && conversationId.startsWith(`${serverId}~`)) {
    const legacyKey = conversationDraftKey(conversationId.slice(serverId.length + 1));
    if (drafts[legacyKey]) {
      drafts[key] ??= drafts[legacyKey];
      delete drafts[legacyKey];
      try {
        sessionStorage.setItem(KEY_CONVERSATION_DRAFTS, JSON.stringify(drafts));
      } catch {
        // The draft can still be restored in memory.
      }
    }
  }
  return drafts[key] ?? emptyConversationDraft();
}

export function setConversationDraft(conversationId: string, draft: ConversationDraft): void {
  try {
    const drafts = readConversationDrafts();
    const key = conversationDraftKey(conversationId);
    if (draft.text === '') {
      delete drafts[key];
    } else {
      drafts[key] = draft;
    }
    if (Object.keys(drafts).length === 0) {
      sessionStorage.removeItem(KEY_CONVERSATION_DRAFTS);
    } else {
      sessionStorage.setItem(KEY_CONVERSATION_DRAFTS, JSON.stringify(drafts));
    }
  } catch {
    // best-effort
  }
}

export function clearConversationDraft(conversationId: string): void {
  setConversationDraft(conversationId, emptyConversationDraft());
}

// Team board read positions (per tab)

function boardKey(conversationId: string, boardId: string): string {
  return 'pimote:boardRead:' + JSON.stringify([resolveUserName(getUser()), conversationId, boardId]);
}

export function getBoardReadPosition(conversationId: string, boardId: string): number {
  try {
    const sequence = Number(sessionStorage.getItem(boardKey(conversationId, boardId)));
    return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : 0;
  } catch {
    return 0;
  }
}

export function setBoardReadPosition(conversationId: string, boardId: string, sequence: number): void {
  try {
    sessionStorage.setItem(boardKey(conversationId, boardId), String(sequence));
  } catch {
    // best-effort
  }
}

export function getActiveConversations(): Array<PersistedConversation> {
  try {
    const raw = localStorage.getItem(KEY_ACTIVE_CONVERSATIONS);
    if (raw === null) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    // Validate each entry has the required shape
    return parsed.filter(
      (entry: unknown): entry is PersistedConversation =>
        isObject(entry) && 'conversationId' in entry && typeof entry.conversationId === 'string' && 'workspacePath' in entry && typeof entry.workspacePath === 'string',
    );
  } catch {
    return [];
  }
}

export function setActiveConversations(conversations: Array<PersistedConversation>): void {
  try {
    localStorage.setItem(KEY_ACTIVE_CONVERSATIONS, JSON.stringify(conversations));
  } catch {
    // best-effort
  }
}

/** Drop the local open-conversation mirror for good: the server's per-user profile
 *  is the only open-conversation set once the first user_conversations_changed lands. */
export function clearActiveConversations(): void {
  try {
    localStorage.removeItem(KEY_ACTIVE_CONVERSATIONS);
  } catch {
    // best-effort
  }
}

// User (this device's identity on the server)

/** This device's user name, or null when never set — the connection omits the
 *  parameter and the server falls back to its default profile. Stored under
 *  the `pimote:user` localStorage key. */
export function getUser(): string | null {
  try {
    return localStorage.getItem(KEY_USER);
  } catch {
    return null;
  }
}

/** Store a user name. Mirrors the server's resolveUserName (trim, cap 64) so
 *  the stored name always equals the server-side profile key. */
export function setUser(name: string): void {
  try {
    localStorage.setItem(KEY_USER, name.trim().slice(0, 64));
  } catch {
    // best-effort
  }
}

// Sidebar preferences

export const getNavigationExpanded = () => readFlag(KEY_NAVIGATION_EXPANDED);
export const setNavigationExpanded = (expanded: boolean) => writeFlag(KEY_NAVIGATION_EXPANDED, expanded);
export const getShowArchived = () => readFlag(KEY_SHOW_ARCHIVED);
export const setShowArchived = (show: boolean) => writeFlag(KEY_SHOW_ARCHIVED, show);
export const getHideMissing = () => readFlag(KEY_HIDE_MISSING);
export const setHideMissing = (hide: boolean) => writeFlag(KEY_HIDE_MISSING, hide);

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === 'true';
  } catch {
    return false;
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // best-effort
  }
}

export function getDismissedUpdateVersion(): string | null {
  try {
    return localStorage.getItem(KEY_DISMISSED_UPDATE_VERSION);
  } catch {
    return null;
  }
}

export function setDismissedUpdateVersion(version: string): void {
  try {
    localStorage.setItem(KEY_DISMISSED_UPDATE_VERSION, version);
  } catch {
    // best-effort
  }
}
