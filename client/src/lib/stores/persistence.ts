// Persistence — browser-storage helpers for client session state.
// Per-tab state lives in sessionStorage and survives a page reload. Shared
// preferences and the migration seed live in localStorage.
// All setters silently swallow errors (quota exceeded, private browsing, etc.).
// Getters return null / empty values on missing or corrupted data.

const KEY_CLIENT_ID = 'pimote:clientId';
const KEY_SESSION_DRAFTS = 'pimote:sessionDrafts';
const KEY_ACTIVE_SESSIONS = 'pimote:activeSessions';
const KEY_USER = 'pimote:user';
const KEY_NAVIGATION_EXPANDED = 'pimote:navigationExpanded';
const KEY_SHOW_ARCHIVED = 'pimote:showArchived';
const KEY_HIDE_MISSING = 'pimote:hideMissingWorkspaces';
const KEY_DISMISSED_UPDATE_VERSION = 'pimote:dismissedUpdateVersion';

/** Minimal data needed to rehydrate a session tab. */
export interface PersistedSession {
  sessionId: string;
  workspacePath: string;
}

/** Client-owned composer state for one session. It stays per tab so two tabs
 *  can edit the same server session without sharing unsent text. */
export interface SessionDraft {
  text: string;
}

const emptySessionDraft = (): SessionDraft => ({ text: '' });

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSessionDraft(value: unknown): value is SessionDraft {
  return isObject(value) && 'text' in value && typeof value.text === 'string';
}

/** Null-prototype map: persisted keys must not reach Object.prototype. */
type SessionDraftMap = Record<string, SessionDraft>;

function emptyDraftMap(): SessionDraftMap {
  const map = {} as SessionDraftMap;
  Object.setPrototypeOf(map, null);
  // oxlint-disable-next-line quality/no-known-value-widening -- return the null-prototype dictionary through its named owner contract.
  return map;
}

function sessionDraftKey(sessionId: string): string {
  const user = getUser();
  return `${user?.trim() || 'default'}\u0000${sessionId}`;
}

function readSessionDrafts(): Record<string, SessionDraft> {
  try {
    const raw = sessionStorage.getItem(KEY_SESSION_DRAFTS);
    if (raw === null) {
      return emptyDraftMap();
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed)) {
      return emptyDraftMap();
    }
    const drafts = emptyDraftMap();
    for (const [sessionId, value] of Object.entries(parsed)) {
      if (isSessionDraft(value) && value.text !== '') {
        drafts[sessionId] = { text: value.text };
      }
    }
    return drafts;
  } catch {
    return emptyDraftMap();
  }
}

// ---------------------------------------------------------------------------
// Client ID (per tab — sessionStorage)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Session drafts (per tab — sessionStorage)
// ---------------------------------------------------------------------------

export function getSessionDraft(sessionId: string, serverId?: string): SessionDraft {
  const drafts = readSessionDrafts();
  const key = sessionDraftKey(sessionId);
  if (serverId && sessionId.startsWith(`${serverId}~`)) {
    const legacyKey = sessionDraftKey(sessionId.slice(serverId.length + 1));
    if (drafts[legacyKey]) {
      drafts[key] ??= drafts[legacyKey];
      delete drafts[legacyKey];
      try {
        sessionStorage.setItem(KEY_SESSION_DRAFTS, JSON.stringify(drafts));
      } catch {
        // The draft can still be restored in memory.
      }
    }
  }
  return drafts[key] ?? emptySessionDraft();
}

export function setSessionDraft(sessionId: string, draft: SessionDraft): void {
  try {
    const drafts = readSessionDrafts();
    const key = sessionDraftKey(sessionId);
    if (draft.text === '') {
      delete drafts[key];
    } else {
      drafts[key] = { text: draft.text };
    }
    if (Object.keys(drafts).length === 0) {
      sessionStorage.removeItem(KEY_SESSION_DRAFTS);
    } else {
      sessionStorage.setItem(KEY_SESSION_DRAFTS, JSON.stringify(drafts));
    }
  } catch {
    // best-effort
  }
}

export function clearSessionDraft(sessionId: string): void {
  setSessionDraft(sessionId, emptySessionDraft());
}

// ---------------------------------------------------------------------------
// Team board read positions (per tab)
// ---------------------------------------------------------------------------

function boardKey(sessionId: string, boardId: string): string {
  return 'pimote:boardRead:' + JSON.stringify([getUser()?.trim() || 'default', sessionId, boardId]);
}

export function getBoardReadPosition(sessionId: string, boardId: string): number {
  try {
    const sequence = Number(sessionStorage.getItem(boardKey(sessionId, boardId)));
    return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : 0;
  } catch {
    return 0;
  }
}

export function setBoardReadPosition(sessionId: string, boardId: string, sequence: number): void {
  try {
    sessionStorage.setItem(boardKey(sessionId, boardId), String(sequence));
  } catch {
    // best-effort
  }
}

// ---------------------------------------------------------------------------
// Active Sessions
// ---------------------------------------------------------------------------

export function getActiveSessions(): Array<PersistedSession> {
  try {
    const raw = localStorage.getItem(KEY_ACTIVE_SESSIONS);
    if (raw === null) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    // Validate each entry has the required shape
    return parsed.filter(
      (entry: unknown): entry is PersistedSession =>
        isObject(entry) && 'sessionId' in entry && typeof entry.sessionId === 'string' && 'workspacePath' in entry && typeof entry.workspacePath === 'string',
    );
  } catch {
    return [];
  }
}

export function setActiveSessions(sessions: Array<PersistedSession>): void {
  try {
    localStorage.setItem(KEY_ACTIVE_SESSIONS, JSON.stringify(sessions));
  } catch {
    // best-effort
  }
}

/** Drop the local open-session mirror for good: the server's per-user profile
 *  is the only open-session set once the first user_sessions_changed lands. */
export function clearActiveSessions(): void {
  try {
    localStorage.removeItem(KEY_ACTIVE_SESSIONS);
  } catch {
    // best-effort
  }
}

// ---------------------------------------------------------------------------
// User (this device's identity on the server)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Sidebar preferences
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Update notification
// ---------------------------------------------------------------------------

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
