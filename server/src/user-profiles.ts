import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  archivePark,
  defaultAdvanceDelay,
  defaultCostBands,
  defaultParkMinutes,
  defaultQueuePriorityPosition,
  defaultTranscriptWidth,
  isAdvanceDelay,
  isCostBands,
  isParkMinutes,
  isQueuePriorityPosition,
  isRotationPark,
  isTeamSessionId,
  isTranscriptWidth,
} from '../../shared/dist/index.js';
import type {
  ConversationId,
  ConversationRef,
  CostBands,
  NotificationStateEvent,
  PendingNotification,
  QueuePriorityPosition,
  RotationPark,
  TranscriptWidth,
} from '../../shared/dist/index.js';
import { normalizeBuiltinThemeId } from './theme-ids.js';
import { agentSessionId } from './agents/id.js';

export type { ConversationRef } from '../../shared/dist/index.js';

/** One open child view in a user's profile. */
export interface ViewRef {
  /** Child session id — the session the view renders. */
  sessionId: string;
  /** Root session that owns the borrowed runtime. */
  rootSessionId: string;
  /** Root-relative agent path. */
  path: Array<string>;
  /** Workspace of the root. */
  workspacePath: string;
}

const DOCUMENT_VERSION = 1;

export interface ConversationSchedule {
  sessionId: ConversationId;
  park?: RotationPark;
  followUp?: string;
  locked?: boolean;
  dispatched?: boolean;
}

function releaseDependencies(profile: UserProfile, keep: (id: string) => boolean): boolean {
  let changed = false;
  profile.schedule = profile.schedule?.filter((row) => {
    if (!row.park || !('sessionIds' in row.park)) {
      return true;
    }
    const sessionIds = row.park.sessionIds.filter(keep);
    if (sessionIds.length === row.park.sessionIds.length) {
      return true;
    }
    changed = true;
    row.followUp = undefined;
    row.park = archivePark(sessionIds, row.park.kind === 'mixed' ? row.park.taskIds : []);
    return !!row.park || !!row.locked;
  });
  return changed;
}

function parseCostBands(value: ProfileJsonValue | undefined): CostBands | undefined {
  if (isCostBands(value)) {
    return value;
  }
  // Keep the user's original three cutoffs when adding the very-high tier.
  if (!isProfileJsonArray(value) || value.length !== 3 || typeof value[2] !== 'number') {
    return undefined;
  }
  const extended = [...value, value[2] < defaultCostBands[3] ? defaultCostBands[3] : value[2] * 3];
  return isCostBands(extended) ? extended : undefined;
}

function parseSchedule(input: ProfileJsonValue | undefined, sessions: Array<ConversationRef>): Array<ConversationSchedule> {
  if (!isProfileJsonArray(input)) {
    return [];
  }
  const members = new Set(sessions.map((s) => s.sessionId));
  return input.flatMap((row) => {
    if (!isProfileJsonObject(row)) {
      return [];
    }
    const sessionId = profileProperty(row, 'sessionId');
    if (typeof sessionId !== 'string' || !members.delete(sessionId)) {
      return [];
    }
    const park = profileProperty(row, 'park');
    const locked = profileProperty(row, 'locked') === true;
    const message = profileProperty(row, 'followUp');
    const followUp = isRotationPark(park) && park.kind === 'sessions' && typeof message === 'string' ? message : undefined;
    return [{ sessionId, followUp, park: isRotationPark(park) ? park : undefined, locked, dispatched: locked && profileProperty(row, 'dispatched') === true }];
  });
}

function isNotificationTick(value: ProfileJsonValue | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseIdleNotifications(input: ProfileJsonValue | undefined, sessions: Array<ConversationRef>): Array<PendingNotification> {
  if (!isProfileJsonArray(input)) {
    return [];
  }
  const members = new Set(sessions.map((session) => session.sessionId));
  const pending: Array<PendingNotification> = [];
  for (const item of input) {
    if (!isProfileJsonObject(item) || item.reason !== 'idle') {
      continue;
    }
    const { sessionId, notificationId } = item;
    if (typeof sessionId === 'string' && isNotificationTick(notificationId) && members.delete(sessionId)) {
      pending.push({ sessionId, notificationId, reason: 'idle' });
    }
  }
  return pending;
}

interface ConversationAttention {
  since: number;
  mentioned: boolean;
}

function parseAttention(input: ProfileJsonValue | undefined): Record<string, ConversationAttention> {
  if (!isProfileJsonObject(input)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(input).flatMap(([id, entry]) =>
      isProfileJsonObject(entry) && isNotificationTick(entry.since) && (entry.mentioned === true || isTeamSessionId(id))
        ? [[id, { since: entry.since, mentioned: entry.mentioned === true }]]
        : [],
    ),
  );
}

function pruneHistory<T>(entries: Record<string, T> | undefined, keep: (id: string) => boolean) {
  if (!entries) {
    return false;
  }
  let changed = false;
  for (const id of Object.keys(entries)) {
    if (!keep(id)) {
      delete entries[id];
      changed = true;
    }
  }
  return changed;
}

/** One user's persisted profile. `order` is always the same members as
 *  `sessions`; `selectedSessionId` is always one of them or null. */
interface UserProfile {
  sessions: Array<ConversationRef>;
  /** Open child views. Chip order and selection stay root-only. */
  views: Array<ViewRef>;
  /** Session ids in chip order — the client owns the order, this stores it. */
  order: Array<string>;
  selectedSessionId: string | null;
  /** Saved theme override. Null follows the native server default. */
  selectedThemeId?: string | null;
  autoAdvance?: boolean;
  delaySeconds?: number;
  parkMinutes?: number;
  queuePriorityPosition?: QueuePriorityPosition;
  transcriptWidth?: TranscriptWidth;
  costBands?: CostBands;
  schedule?: Array<ConversationSchedule>;
  participation?: Record<string, string>;
  attention?: Record<string, ConversationAttention>;
  /** Only idle notifications outlive the runtime. */
  pending: Array<PendingNotification>;
  /** Epoch of `order`, bumped on every accepted whole-order write. */
  orderVersion: number;
}

/** The user-profile JSON document at `PIMOTE_STATE_DIR/user-profiles.json`. */
interface ProfileDocument {
  version: number;
  notificationClock: number;
  users: { [name: string]: UserProfile };
}

type ProfileJsonValue = null | boolean | number | string | Array<ProfileJsonValue> | ProfileJsonObject;

interface ProfileJsonObject {
  [key: string]: ProfileJsonValue;
}

interface StoredSessionRef extends ProfileJsonObject {
  sessionId: string;
  workspacePath: string;
}

/** The users map is null-prototype so user names colliding with Object
 *  prototype members (`constructor`, `__proto__`, ...) stay ordinary keys. */
function emptyDocument(): ProfileDocument {
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- Object.create(null) creates the required null-prototype dictionary.
  const users: ProfileDocument['users'] = Object.create(null);
  return { version: DOCUMENT_VERSION, notificationClock: 0, users };
}

interface ObjectEntry {
  key: string;
  value: ProfileJsonValue;
}

function isProfileJsonValue(value: unknown): value is ProfileJsonValue {
  const pending: Array<unknown> = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === null || typeof current === 'string' || typeof current === 'number' || typeof current === 'boolean') {
      continue;
    }
    if (Array.isArray(current)) {
      for (const item of current) {
        const child: unknown = item;
        pending.push(child);
      }
      continue;
    }
    if (typeof current !== 'object') {
      return false;
    }
    for (const item of Object.values(current)) {
      const child: unknown = item;
      pending.push(child);
    }
  }
  return true;
}

function isProfileJsonObject(value: ProfileJsonValue | undefined): value is ProfileJsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProfileJsonArray(value: ProfileJsonValue | undefined): value is Array<ProfileJsonValue> {
  return Array.isArray(value);
}

function parseProfileJsonObject(value: unknown): ProfileJsonObject | undefined {
  if (!isProfileJsonValue(value) || !isProfileJsonObject(value)) {
    return undefined;
  }
  return value;
}

function profileProperty(value: ProfileJsonObject, key: string): ProfileJsonValue | undefined {
  return value[key];
}

function profileEntries(value: ProfileJsonObject): Array<ObjectEntry> {
  return Object.entries(value).map(([key, entryValue]) => ({ key, value: entryValue }));
}

function isSessionRef(value: ProfileJsonValue): value is StoredSessionRef {
  return isProfileJsonObject(value) && typeof profileProperty(value, 'sessionId') === 'string' && typeof profileProperty(value, 'workspacePath') === 'string';
}

function isSessionRefArray(value: ProfileJsonValue | undefined): value is Array<StoredSessionRef> {
  return isProfileJsonArray(value) && value.every(isSessionRef);
}

function isStringArray(value: ProfileJsonValue | undefined): value is Array<string> {
  return isProfileJsonArray(value) && value.every((item) => typeof item === 'string');
}

/** Parse a persisted document; a corrupt or malformed file degrades to empty.
 *  Documents written before this store carried order and selection load with
 *  the order seeded from the stored set — the adoption order. */
function parseDocument(raw: string): ProfileDocument {
  try {
    const rawParsed: unknown = JSON.parse(raw, (_key, value: unknown) => {
      if (typeof value === 'object' && value !== null && 'sessionId' in value && 'folderPath' in value && !('workspacePath' in value)) {
        const { folderPath, ...ref } = value;
        return { ...ref, workspacePath: folderPath };
      }
      return value;
    });
    const parsed = parseProfileJsonObject(rawParsed);
    if (!parsed) {
      return emptyDocument();
    }
    const rawUsers = profileProperty(parsed, 'users');
    if (!isProfileJsonObject(rawUsers)) {
      return emptyDocument();
    }
    const document = emptyDocument();
    const clock = profileProperty(parsed, 'notificationClock');
    if (isNotificationTick(clock)) {
      document.notificationClock = clock;
    }
    for (const { key: name, value: candidate } of profileEntries(rawUsers)) {
      if (!isProfileJsonObject(candidate)) {
        return emptyDocument();
      }
      const rawSessions = profileProperty(candidate, 'sessions');
      if (!isSessionRefArray(rawSessions)) {
        return emptyDocument();
      }
      const rawOrder = profileProperty(candidate, 'order');
      const selectedSessionId = profileProperty(candidate, 'selectedSessionId');
      const selectedThemeId = profileProperty(candidate, 'selectedThemeId');
      const orderVersion = profileProperty(candidate, 'orderVersion');
      const delay = profileProperty(candidate, 'delaySeconds');
      const parkMinutes = profileProperty(candidate, 'parkMinutes');
      const queuePriorityPosition = profileProperty(candidate, 'queuePriorityPosition');
      const transcriptWidth = profileProperty(candidate, 'transcriptWidth');
      const pending = parseIdleNotifications(profileProperty(candidate, 'pending'), rawSessions);
      for (const item of pending) {
        document.notificationClock = Math.max(document.notificationClock, item.notificationId);
      }
      document.users[name] = {
        sessions: rawSessions,
        pending,
        delaySeconds: isAdvanceDelay(delay) ? delay : defaultAdvanceDelay,
        parkMinutes: isParkMinutes(parkMinutes) ? parkMinutes : defaultParkMinutes,
        queuePriorityPosition: isQueuePriorityPosition(queuePriorityPosition) ? queuePriorityPosition : defaultQueuePriorityPosition,
        transcriptWidth: isTranscriptWidth(transcriptWidth) ? transcriptWidth : defaultTranscriptWidth,
        costBands: parseCostBands(profileProperty(candidate, 'costBands')),
        autoAdvance: profileProperty(candidate, 'autoAdvance') !== false,
        schedule: parseSchedule(profileProperty(candidate, 'schedule'), rawSessions),
        views: parseViews(profileProperty(candidate, 'views')),
        participation: parseParticipation(profileProperty(candidate, 'participation')),
        attention: parseAttention(profileProperty(candidate, 'attention')),
        order: normalizeOrder(rawSessions, isStringArray(rawOrder) ? rawOrder : undefined),
        selectedSessionId: normalizeSelection(rawSessions, selectedSessionId),
        selectedThemeId: typeof selectedThemeId === 'string' && selectedThemeId.trim() ? normalizeBuiltinThemeId(selectedThemeId) : null,
        orderVersion: typeof orderVersion === 'number' && orderVersion >= 0 ? orderVersion : 0,
      };
    }
    return document;
  } catch {
    return emptyDocument();
  }
}

/** A reorder never changes membership. Unknown and duplicate IDs drop;
 * omitted members append in set order. */
export function sessionOrder(members: ReadonlySet<string>, requested: ReadonlyArray<string> = []): Array<string> {
  return [...new Set([...requested.filter((id) => members.has(id)), ...members])];
}

function normalizeOrder(sessions: ReadonlyArray<ConversationRef>, order: ReadonlyArray<string> | undefined): Array<string> {
  return sessionOrder(new Set(sessions.map((session) => session.sessionId)), order);
}

/** Drop malformed view entries and duplicates of the same root-relative path. */
function parseViews(raw: ProfileJsonValue | undefined): Array<ViewRef> {
  if (!isProfileJsonArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const views: Array<ViewRef> = [];
  for (const entry of raw) {
    if (!isProfileJsonObject(entry)) {
      continue;
    }
    const sessionId = profileProperty(entry, 'sessionId');
    const rootSessionId = profileProperty(entry, 'rootSessionId');
    const workspacePath = profileProperty(entry, 'workspacePath');
    const path = profileProperty(entry, 'path');
    if (typeof sessionId !== 'string' || typeof rootSessionId !== 'string' || typeof workspacePath !== 'string') {
      continue;
    }
    if (!isStringArray(path)) {
      continue;
    }
    const key = `${rootSessionId}\u0000${JSON.stringify(path)}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    views.push({ sessionId, rootSessionId, path: [...path], workspacePath });
  }
  return views;
}

function parseParticipation(raw: ProfileJsonValue | undefined): Record<string, string> {
  if (!isProfileJsonObject(raw)) {
    return {};
  }
  return Object.fromEntries(Object.entries(raw).flatMap(([id, entry]) => (typeof entry === 'string' ? [[id, entry]] : [])));
}

/** Selection is either an open session or nothing — never a stale id. */
function normalizeSelection(sessions: ReadonlyArray<ConversationRef>, selected: ProfileJsonValue | undefined): string | null {
  if (typeof selected !== 'string') {
    return null;
  }
  return sessions.some((session) => session.sessionId === selected) ? selected : null;
}

/** Longest client-presented user name honored before capping. */
const MAX_USER_NAME_LENGTH = 64;

/**
 * The per-user open-session profile store. Owns profile truth, persistence,
 * and boot GC. Knows nothing about sockets or observers; callers translate
 * wire traffic into link/unlink calls.
 *
 * Storage: single JSON document, atomic temp-write-then-rename on every
 * mutation. User names are honor-system identity: no auth, no reserved names.
 * A user key persists even when its session list is empty — emptiness is
 * meaningful state, and recycling absent keys would reopen the migration
 * adoption window. The `fresh` notion is derived, not stored: a user is fresh
 * when no key exists for it yet; the first link ends freshness forever.
 */
const samePath = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean => left.length === right.length && left.every((part, index) => part === right[index]);

export class UserProfiles {
  private document: ProfileDocument = emptyDocument();
  /** Serializes and coalesces persist I/O: mutations are synchronous, and
   *  concurrent callers arriving while a write is in flight share one follow-up
   *  write that stringifies the latest memory state. */
  private activePersist: Promise<void> | null = null;
  private queuedPersist: Promise<void> | null = null;

  constructor(
    private readonly storePath: string,
    private readonly openSetsChanged?: (paths: Array<string>) => void,
  ) {}

  /** Read the profile document; a corrupt or missing file degrades to an empty store. */
  async load(): Promise<void> {
    try {
      this.document = parseDocument(await readFile(this.storePath, 'utf8'));
    } catch {
      this.document = emptyDocument();
    }
  }

  /** Prune missing and archived sessions at boot.
   *  Throws on persist failure — a boot sweep that cannot be written aborts
   *  coherently; runtime mutators use persistOrLog instead. */
  async gc(validSessionIds: Set<string>, archivedSessionIds: ReadonlySet<string> = new Set()): Promise<void> {
    // Scheduled drafts intentionally have no transcript until their first run.
    validSessionIds = new Set(validSessionIds);
    for (const profile of Object.values(this.document.users)) {
      for (const row of profile.schedule ?? []) {
        if (row.followUp) {
          validSessionIds.add(row.sessionId);
        }
      }
    }
    for (const id of archivedSessionIds) {
      validSessionIds.delete(id);
    }
    let pruned = false;
    for (const [name, profile] of Object.entries(this.document.users)) {
      // A legacy transcript can still exist on disk but no longer be openable in a pinned workspace.
      const retired = new Set<string>();
      for (const ref of profile.sessions) {
        const pin = agentSessionId(ref.workspacePath);
        if (pin !== ref.sessionId && validSessionIds.has(pin)) {
          retired.add(ref.sessionId);
        }
      }
      const canOpen = (id: string) => validSessionIds.has(id) && !retired.has(id);
      const kept = profile.sessions.filter((ref) => canOpen(ref.sessionId));
      // A view whose root is gone can never be served again: the borrowed
      // runtime died with the root slot.
      const views = profile.views.filter((view) => kept.some((ref) => ref.sessionId === view.rootSessionId));
      const participationChanged = pruneHistory(profile.participation, (id) => validSessionIds.has(id));
      const attentionChanged = pruneHistory(profile.attention, canOpen);
      const released = releaseDependencies(profile, canOpen);
      if (!released && kept.length === profile.sessions.length && views.length === profile.views.length && !participationChanged && !attentionChanged) {
        continue;
      }
      const order = normalizeOrder(kept, profile.order);
      const selectedSessionId = normalizeSelection(kept, profile.selectedSessionId);
      this.document.users[name] = {
        ...profile,
        sessions: kept,
        views,
        order,
        selectedSessionId,
        schedule: profile.schedule?.filter((row) => canOpen(row.sessionId)),
      };
      this.removeNotifications(name, (item) => !canOpen(item.sessionId));
      pruned = true;
    }
    if (pruned) {
      await this.persist();
    }
  }

  /** Drop every persisted child view. A view needs a live borrowed runtime, and
   *  the root session that owns one does not rebuild it at boot. */
  async dropAllViews(): Promise<void> {
    let pruned = false;
    for (const [name, profile] of Object.entries(this.document.users)) {
      if (profile.views.length === 0) {
        continue;
      }
      this.document.users[name] = { ...profile, views: [] };
      pruned = true;
    }
    if (pruned) {
      await this.persist();
    }
  }

  /** The user's full open-session set; empty for an unknown user. */
  get(user: string): Array<ConversationRef> {
    return (this.document.users[user]?.sessions ?? []).map((s) => ({ ...s }));
  }

  /** A listing uses one snapshot. Connections and borrowed child views never
   * contribute additional sessions, and shared roots count only once. */
  openSessions() {
    const byWorkspace = new Map<string, Map<string, Set<string>>>();
    for (const [user, profile] of Object.entries(this.document.users)) {
      for (const { workspacePath, sessionId } of profile.sessions) {
        const sessions = byWorkspace.get(workspacePath) ?? new Map<string, Set<string>>();
        const users = sessions.get(sessionId) ?? new Set<string>();
        users.add(user);
        sessions.set(sessionId, users);
        byWorkspace.set(workspacePath, sessions);
      }
    }
    return {
      users: (path: string, id: string) => [...(byWorkspace.get(path)?.get(id) ?? [])].sort(),
      summary: (path: string) => {
        const sessions = byWorkspace.get(path);
        const users = new Set<string>();
        for (const holders of sessions?.values() ?? []) {
          for (const user of holders) {
            users.add(user);
          }
        }
        return { openSessionCount: sessions?.size ?? 0, openUsers: [...users].sort() };
      },
    };
  }

  hasOpenSession(user: string, sessionId: string): boolean {
    return this.document.users[user]?.sessions.some((session) => session.sessionId === sessionId) ?? false;
  }

  onNotificationChange?: (state: NotificationStateEvent) => void;
  onNotificationRemoval?: (state: NotificationStateEvent) => void;

  private publishNotificationChange(user: string, removed: boolean): void {
    const state = this.notificationState(user);
    this.onNotificationChange?.(state);
    if (removed) {
      this.onNotificationRemoval?.(state);
    }
  }

  /** A snapshot may supersede older pushes, never a push allocated after it. */
  private nextNotificationId(): number {
    this.document.notificationClock = Math.max(Date.now(), this.document.notificationClock + 1);
    return this.document.notificationClock;
  }

  notificationState(user: string): NotificationStateEvent {
    const pending = this.document.users[user]?.pending.map((item) => ({ ...item })) ?? [];
    return { type: 'notification_state', user, version: this.nextNotificationId(), pending };
  }

  recordNotification({ sessionId, reason, itemId }: Omit<PendingNotification, 'notificationId'>): number {
    const notificationId = this.nextNotificationId();
    const notification = { sessionId, notificationId, reason, ...(itemId !== undefined && { itemId }) };
    for (const [user, profile] of Object.entries(this.document.users)) {
      if (!this.hasOpenSession(user, sessionId)) {
        continue;
      }
      const kept = profile.pending.filter((item) => item.sessionId !== sessionId || item.reason !== reason || item.itemId !== itemId);
      const replaced = kept.length !== profile.pending.length;
      kept.push(notification);
      profile.pending = kept;
      this.publishNotificationChange(user, replaced);
    }
    if (reason === 'idle') {
      void this.persistOrLog();
    }
    return notificationId;
  }

  acknowledgeNotification(user: string, sessionId: string, notificationId: number): void {
    if (this.removeNotifications(user, (item) => item.reason === 'idle' && item.sessionId === sessionId && item.notificationId === notificationId)) {
      void this.persistOrLog();
    }
  }

  invalidateIdle(sessionId: string): void {
    if (this.removeNotificationsForAll((item) => item.reason === 'idle' && item.sessionId === sessionId)) {
      void this.persistOrLog();
    }
  }

  resolveInteraction(sessionId: string, requestId: string): void {
    this.removeNotificationsForAll((item) => item.reason === 'interaction' && item.sessionId === sessionId && item.itemId === requestId);
  }

  retainDownloads(sessionId: string, ids: ReadonlySet<string>): void {
    this.removeNotificationsForAll((item) => item.reason === 'download' && item.sessionId === sessionId && (item.itemId === undefined || !ids.has(item.itemId)));
  }

  private removeNotificationsForAll(remove: (item: PendingNotification) => boolean): boolean {
    let changed = false;
    for (const user of Object.keys(this.document.users)) {
      if (this.removeNotifications(user, remove)) {
        changed = true;
      }
    }
    return changed;
  }

  private removeNotifications(user: string, remove: (item: PendingNotification) => boolean): boolean {
    const profile = this.document.users[user];
    if (!profile || !profile.pending.some(remove)) {
      return false;
    }
    profile.pending = profile.pending.filter((item) => !remove(item));
    this.publishNotificationChange(user, true);
    return true;
  }

  autoAdvance(user: string): boolean {
    return this.document.users[user]?.autoAdvance !== false;
  }

  schedule(user: string): ReadonlyArray<ConversationSchedule> {
    return this.document.users[user]?.schedule ?? [];
  }

  advanceDelay(user: string): number {
    return this.document.users[user]?.delaySeconds ?? defaultAdvanceDelay;
  }

  parkMinutes(user: string): number {
    return this.document.users[user]?.parkMinutes ?? defaultParkMinutes;
  }

  queuePriorityPosition(user: string): QueuePriorityPosition {
    return this.document.users[user]?.queuePriorityPosition ?? defaultQueuePriorityPosition;
  }

  transcriptWidth(user: string): TranscriptWidth {
    return this.document.users[user]?.transcriptWidth ?? defaultTranscriptWidth;
  }

  costBands(user: string): CostBands | undefined {
    return this.document.users[user]?.costBands;
  }

  async setRotationPreferences(
    user: string,
    changes: Pick<UserProfile, 'autoAdvance' | 'delaySeconds' | 'parkMinutes' | 'queuePriorityPosition' | 'transcriptWidth' | 'costBands'>,
  ): Promise<void> {
    const profile = this.ensureProfile(user);
    const previous = {
      autoAdvance: profile.autoAdvance,
      delaySeconds: profile.delaySeconds,
      parkMinutes: profile.parkMinutes,
      queuePriorityPosition: profile.queuePriorityPosition,
      transcriptWidth: profile.transcriptWidth,
      costBands: profile.costBands,
    };
    const autoAdvance = changes.autoAdvance ?? profile.autoAdvance;
    const delaySeconds = changes.delaySeconds ?? profile.delaySeconds;
    const parkMinutes = changes.parkMinutes ?? profile.parkMinutes;
    const queuePriorityPosition = changes.queuePriorityPosition ?? profile.queuePriorityPosition;
    const transcriptWidth = changes.transcriptWidth ?? profile.transcriptWidth;
    const costBands = changes.costBands ?? profile.costBands;
    Object.assign(profile, { autoAdvance, delaySeconds, parkMinutes, queuePriorityPosition, transcriptWidth, costBands });
    try {
      await this.persist();
    } catch (error) {
      if (
        profile.autoAdvance === autoAdvance &&
        profile.delaySeconds === delaySeconds &&
        profile.parkMinutes === parkMinutes &&
        profile.queuePriorityPosition === queuePriorityPosition &&
        profile.transcriptWidth === transcriptWidth &&
        profile.costBands === costBands
      ) {
        Object.assign(profile, previous);
      }
      throw error;
    }
  }

  async scheduleSession(user: string, next: ConversationSchedule): Promise<void> {
    if (!this.hasOpenSession(user, next.sessionId)) {
      throw new Error('Session is no longer open');
    }
    const profile = this.document.users[user];
    const previous = profile.schedule?.find((row) => row.sessionId === next.sessionId);
    const rows = profile.schedule?.filter((row) => row.sessionId !== next.sessionId) ?? [];
    if (next.park || next.locked) {
      rows.push(next);
    }
    profile.schedule = rows;
    try {
      await this.persist();
    } catch (error) {
      const current = profile.schedule?.find((row) => row.sessionId === next.sessionId);
      if (this.hasOpenSession(user, next.sessionId) && (current === next || (!current && !rows.includes(next)))) {
        const restored = profile.schedule.filter((row) => row.sessionId !== next.sessionId);
        if (previous) {
          restored.push(previous);
        }
        profile.schedule = restored;
      }
      throw error;
    }
  }

  /** Every open session id in chip order; empty for an unknown user. */
  order(user: string): Array<string> {
    return [...(this.document.users[user]?.order ?? [])];
  }

  /** The user's selected session, or null. Always a member of the set. */
  selection(user: string): string | null {
    return this.document.users[user]?.selectedSessionId ?? null;
  }

  /** Epoch of the stored order, for the client's `baseVersion`. */
  orderVersion(user: string): number {
    return this.document.users[user]?.orderVersion ?? 0;
  }

  /** True when no profile exists for this user yet. */
  isFresh(user: string): boolean {
    return !Object.hasOwn(this.document.users, user);
  }

  /** The user's open child views; empty for an unknown user or root. */
  views(user: string): Array<ViewRef> {
    return (this.document.users[user]?.views ?? []).map((view) => ({ ...view, path: [...view.path] }));
  }

  /** Idempotent view add by root-relative path. Returns true when the profile changed. */
  async linkView(user: string, ref: ViewRef): Promise<boolean> {
    const profile = this.ensureProfile(user);
    const existing = profile.views.find((view) => view.rootSessionId === ref.rootSessionId && samePath(view.path, ref.path));
    if (existing) {
      if (existing.sessionId === ref.sessionId && existing.workspacePath === ref.workspacePath) {
        return false;
      }
      existing.sessionId = ref.sessionId;
      existing.workspacePath = ref.workspacePath;
    } else {
      profile.views.push({ ...ref, path: [...ref.path] });
    }
    await this.persistOrLog();
    return true;
  }

  /** Remove one view by root-relative path. Returns true when changed. */
  async unlinkView(user: string, rootSessionId: string, path: ReadonlyArray<string>): Promise<boolean> {
    const profile = this.document.users[user];
    if (!profile) {
      return false;
    }
    const kept = profile.views.filter((view) => !(view.rootSessionId === rootSessionId && samePath(view.path, path)));
    if (kept.length === profile.views.length) {
      return false;
    }
    profile.views = kept;
    await this.persistOrLog();
    return true;
  }

  /** Synchronous: a removed root must stop receiving queued data before persistence. */
  onOpenSessionsChange?: () => void;
  onFollowUp?: (user: string, ref: ConversationRef, message: string) => void;

  hasFollowUp(sessionId: string): boolean {
    return Object.values(this.document.users).some((profile) => profile.schedule?.some((row) => row.sessionId === sessionId && row.followUp));
  }

  async linkFollowUp(user: string, ref: ConversationRef, source: string, message: string): Promise<void> {
    const profile = this.ensureProfile(user);
    if (!profile.sessions.some((item) => item.sessionId === source && item.workspacePath === ref.workspacePath)) {
      throw new Error('The original session is no longer open.');
    }
    profile.sessions.push(ref);
    profile.order = normalizeOrder(profile.sessions, profile.order);
    try {
      await this.scheduleSession(user, { sessionId: ref.sessionId, park: { kind: 'sessions', sessionIds: [source] }, followUp: message });
    } catch (error) {
      this.removeSession(user, profile, ref.sessionId);
      throw error;
    }
    this.openSetsChanged?.([ref.workspacePath]);
  }

  attention(user: string, sessionId: string): ConversationAttention | undefined {
    const attention = this.document.users[user]?.attention;
    return attention && Object.hasOwn(attention, sessionId) ? attention[sessionId] : undefined;
  }

  private clearPark(profile: UserProfile, sessionId: string): boolean {
    const pref = profile.schedule?.find((row) => row.sessionId === sessionId);
    if (!pref?.park) {
      return false;
    }
    if (pref.locked) {
      delete pref.park;
      delete pref.followUp;
    } else {
      profile.schedule = profile.schedule?.filter((row) => row !== pref);
    }
    return true;
  }

  async messageSent(user: string, sessionId: string): Promise<boolean> {
    const profile = this.document.users[user];
    if (!profile) {
      return false;
    }
    const unparked = this.clearPark(profile, sessionId);
    if (isTeamSessionId(sessionId)) {
      profile.attention = { ...profile.attention, [sessionId]: { since: Date.now(), mentioned: false } };
    } else if (this.attention(user, sessionId)) {
      delete profile.attention?.[sessionId];
    } else if (!unparked) {
      return false;
    }
    await this.persistOrLog();
    return true;
  }

  /** Link and mark a mention in one mutation, before any other post can arrive. Returns whether membership changed. */
  async link(user: string, ref: ConversationRef, mentioned = false): Promise<boolean> {
    const profile = this.ensureProfile(user);
    if (mentioned || (isTeamSessionId(ref.sessionId) && !this.attention(user, ref.sessionId))) {
      profile.attention = { ...profile.attention, [ref.sessionId]: { since: Date.now(), mentioned } };
    }
    if (mentioned) {
      this.clearPark(profile, ref.sessionId);
    }
    const existing = profile.sessions.find((s) => s.sessionId === ref.sessionId);
    const previous = existing?.workspacePath;
    if (existing) {
      if (existing.workspacePath === ref.workspacePath) {
        if (mentioned) {
          await this.persistOrLog();
        }
        return false;
      }
      existing.workspacePath = ref.workspacePath;
    } else {
      profile.sessions.push({ ...ref });
    }
    // A new session appends to the persisted order; the order is never re-sorted.
    profile.order = normalizeOrder(profile.sessions, profile.order);
    this.onOpenSessionsChange?.();
    await this.persistOrLog();
    this.openSetsChanged?.(previous ? [previous, ref.workspacePath] : [ref.workspacePath]);
    return true;
  }

  private removeSession(user: string, profile: UserProfile, sessionId: string): boolean {
    const sessions = profile.sessions.filter((session) => session.sessionId !== sessionId);
    const views = profile.views.filter((view) => view.rootSessionId !== sessionId);
    if (sessions.length === profile.sessions.length && views.length === profile.views.length) {
      return false;
    }
    profile.sessions = sessions;
    profile.schedule = profile.schedule?.filter((row) => row.sessionId !== sessionId);
    profile.views = views;
    profile.order = normalizeOrder(sessions, profile.order);
    profile.selectedSessionId = normalizeSelection(sessions, profile.selectedSessionId);
    this.removeNotifications(user, (item) => item.sessionId === sessionId);
    this.onOpenSessionsChange?.();
    return true;
  }

  async unlink(user: string, sessionId: string): Promise<boolean> {
    const profile = this.document.users[user];
    const session = profile?.sessions.find((s) => s.sessionId === sessionId);
    if (!profile || !this.removeSession(user, profile, sessionId)) {
      return false;
    }
    await this.persistOrLog();
    if (session) {
      this.openSetsChanged?.([session.workspacePath]);
    }
    return true;
  }

  /** Remove a session from all users; returns affected user names. */
  async unlinkAll(sessionId: string, reason: 'close' | 'archive' | 'delete' = 'close'): Promise<Array<string>> {
    const affected: Array<string> = [];
    const paths = new Set<string>();
    const launches: Array<() => void> = [];
    let historyPruned = false;
    for (const [name, profile] of Object.entries(this.document.users)) {
      if (profile.participation && Object.hasOwn(profile.participation, sessionId)) {
        const { [sessionId]: _removed, ...rest } = profile.participation;
        profile.participation = rest;
        historyPruned = true;
      }
      if (reason !== 'close' && profile.attention && Object.hasOwn(profile.attention, sessionId)) {
        delete profile.attention[sessionId];
        historyPruned = true;
      }
      const session = profile.sessions.find((s) => s.sessionId === sessionId);
      if (session) {
        paths.add(session.workspacePath);
      }
      if (reason === 'archive') {
        for (const { sessionId: id, park, followUp } of profile.schedule ?? []) {
          if (!followUp || park?.kind !== 'sessions' || !park.sessionIds.includes(sessionId)) {
            continue;
          }
          const ref = profile.sessions.find((item) => item.sessionId === id);
          if (ref) {
            launches.push(() => this.onFollowUp?.(name, ref, followUp));
          }
        }
      }
      const released = reason !== 'close' && releaseDependencies(profile, (id) => id !== sessionId);
      if (this.removeSession(name, profile, sessionId) || released) {
        affected.push(name);
      }
    }
    if (affected.length > 0 || historyPruned) {
      await this.persistOrLog();
    }
    if (paths.size) {
      this.openSetsChanged?.([...paths]);
    }
    for (const launch of launches) {
      launch();
    }
    return affected;
  }

  /** Replace the user's whole chip order. Whole-order writes do not commute,
   *  so `baseVersion` must still be current: a write computed against a
   *  superseded order is refused and the caller re-reads the truth. Ids the
   *  set does not hold drop, and members the list omits append, so a reorder
   *  can never change which sessions are open. */
  async reorder(user: string, nextOrder: ReadonlyArray<string>, baseVersion: number): Promise<{ accepted: boolean; version: number }> {
    const profile = this.document.users[user];
    if (!profile) {
      return { accepted: false, version: 0 };
    }
    if (profile.orderVersion !== baseVersion) {
      return { accepted: false, version: profile.orderVersion };
    }
    profile.order = normalizeOrder(profile.sessions, nextOrder);
    profile.orderVersion += 1;
    await this.persistOrLog();
    return { accepted: true, version: profile.orderVersion };
  }

  /** Select one of the user's open sessions. Returns true when the selection
   *  changed. A session outside the set is ignored — the caller links first. */
  async select(user: string, sessionId: string): Promise<boolean> {
    const profile = this.document.users[user];
    if (!profile) {
      return false;
    }
    if (profile.selectedSessionId === sessionId) {
      return false;
    }
    if (!profile.sessions.some((session) => session.sessionId === sessionId)) {
      return false;
    }
    profile.selectedSessionId = sessionId;
    await this.persistOrLog();
    return true;
  }

  participationAnchor(user: string, sessionId: string): string | null {
    const anchors = this.document.users[user]?.participation;
    return anchors && Object.hasOwn(anchors, sessionId) ? anchors[sessionId] : null;
  }

  async recordParticipation(user: string, sessionId: string, entryId: string): Promise<void> {
    const profile = this.ensureProfile(user);
    profile.participation = { ...profile.participation, [sessionId]: entryId };
    await this.persist();
  }

  /** Whether a persisted profile exists for one username. */
  hasUser(user: string): boolean {
    return Object.hasOwn(this.document.users, user);
  }

  /** The user's saved theme override, or null when following the server default. */
  selectedTheme(user: string): string | null {
    return this.document.users[user]?.selectedThemeId ?? null;
  }

  /** Persist one user's theme override; null clears the override. */
  async setSelectedTheme(user: string, themeId: string | null): Promise<boolean> {
    const profile = this.ensureProfile(user);
    const normalized = typeof themeId === 'string' && themeId.trim() ? themeId : null;
    if ((profile.selectedThemeId ?? null) === normalized) {
      return false;
    }
    profile.selectedThemeId = normalized;
    await this.persistOrLog();
    return true;
  }

  /** Persist one existing user's theme override and report write failures. */
  async setSelectedThemeStrict(user: string, themeId: string | null): Promise<boolean> {
    const profile = this.document.users[user];
    if (!profile) {
      throw new Error(`Unknown user: ${user}`);
    }
    const normalized = typeof themeId === 'string' && themeId.trim() ? themeId : null;
    if ((profile.selectedThemeId ?? null) === normalized) {
      return false;
    }
    const previous = profile.selectedThemeId;
    profile.selectedThemeId = normalized;
    try {
      await this.persist();
    } catch (error) {
      if (previous === undefined) {
        delete profile.selectedThemeId;
      } else {
        profile.selectedThemeId = previous;
      }
      throw error;
    }
    return true;
  }

  holders(ids: ReadonlySet<string>, workspacePath?: string): Array<string> {
    return Object.keys(this.document.users).filter((name) => this.document.users[name].sessions.some((s) => ids.has(s.sessionId) || workspacePath === s.workspacePath));
  }

  /** Alphabetical names with counts, for listusers. */
  summaries(): Array<{ name: string; sessionCount: number }> {
    return Object.keys(this.document.users)
      .sort()
      .map((name) => ({ name, sessionCount: this.document.users[name].sessions.length }));
  }

  private ensureProfile(user: string): UserProfile {
    let profile = this.document.users[user];
    if (!profile) {
      profile = { sessions: [], views: [], pending: [], order: [], selectedSessionId: null, selectedThemeId: null, orderVersion: 0 };
      this.document.users[user] = profile;
    }
    return profile;
  }

  /** Persist without throwing: the mutation stays applied and callers keep
   *  their mutation-then-broadcast contract; memory stays ahead of disk until
   *  the next successful write. */
  private async persistOrLog(): Promise<void> {
    try {
      await this.persist();
    } catch (error) {
      console.warn('[user-profiles] persist failed:', error instanceof Error ? error.message : error);
    }
  }

  private startWrite(): Promise<void> {
    const run = this.writeDocument().finally(() => {
      if (this.activePersist === run) {
        this.activePersist = null;
      }
    });
    this.activePersist = run;
    return run;
  }

  /** Atomic replace: write to a unique `.tmp`, then rename over the final path. */
  private persist(): Promise<void> {
    if (!this.activePersist && !this.queuedPersist) {
      return this.startWrite();
    }
    if (!this.queuedPersist) {
      const previous = this.activePersist ?? Promise.resolve();
      const next = previous
        .catch(() => {})
        .then(() => {
          if (this.queuedPersist === next) {
            this.queuedPersist = null;
          }
          return this.startWrite();
        });
      this.queuedPersist = next;
    }
    return this.queuedPersist;
  }

  private async writeDocument(): Promise<void> {
    await mkdir(dirname(this.storePath), { recursive: true });
    const temporaryPath = `${this.storePath}.${randomUUID()}.tmp`;
    try {
      const users = Object.fromEntries(
        Object.entries(this.document.users).map(([user, profile]) => [user, { ...profile, pending: profile.pending.filter((item) => item.reason === 'idle') }]),
      );
      await writeFile(temporaryPath, `${JSON.stringify({ ...this.document, users }, null, 2)}\n`, 'utf8');
      await rename(temporaryPath, this.storePath);
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => {});
      throw error;
    }
  }
}

/** Normalize a client-presented user name: trim, cap length, blank or absent → `default`. */
export function resolveUserName(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '') {
    return 'default';
  }
  return trimmed.slice(0, MAX_USER_NAME_LENGTH);
}
