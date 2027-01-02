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
  isTeamConversationId,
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
import { agentConversationId } from './agents/id.js';
import { encodedIcon, iconRevision, validateIcon } from './icon.js';

export type { ConversationRef } from '../../shared/dist/index.js';

/** One open child view in a user's profile. */
export interface ViewRef {
  /** Child conversation id — the conversation the view renders. */
  conversationId: string;
  /** Root conversation that owns the borrowed runtime. */
  rootConversationId: string;
  /** Root-relative agent path. */
  path: Array<string>;
  /** Workspace of the root. */
  workspacePath: string;
}

const DOCUMENT_VERSION = 1;

export interface ConversationSchedule {
  conversationId: ConversationId;
  park?: RotationPark;
  followUp?: string;
  locked?: boolean;
  dispatched?: boolean;
}

function releaseDependencies(profile: UserProfile, keep: (id: string) => boolean): boolean {
  let changed = false;
  profile.schedule = profile.schedule?.filter((row) => {
    if (!row.park || !('conversationIds' in row.park)) {
      return true;
    }
    const conversationIds = row.park.conversationIds.filter(keep);
    if (conversationIds.length === row.park.conversationIds.length) {
      return true;
    }
    changed = true;
    row.followUp = undefined;
    row.park = archivePark(conversationIds, row.park.kind === 'mixed' ? row.park.taskIds : []);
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

function parseSchedule(input: ProfileJsonValue | undefined, conversations: Array<ConversationRef>): Array<ConversationSchedule> {
  if (!isProfileJsonArray(input)) {
    return [];
  }
  const members = new Set(conversations.map((s) => s.conversationId));
  return input.flatMap((row) => {
    if (!isProfileJsonObject(row)) {
      return [];
    }
    const conversationId = profileProperty(row, 'conversationId');
    if (typeof conversationId !== 'string' || !members.delete(conversationId)) {
      return [];
    }
    const park = profileProperty(row, 'park');
    const locked = profileProperty(row, 'locked') === true;
    const message = profileProperty(row, 'followUp');
    const followUp = isRotationPark(park) && park.kind === 'conversations' && typeof message === 'string' ? message : undefined;
    return [{ conversationId, followUp, park: isRotationPark(park) ? park : undefined, locked, dispatched: locked && profileProperty(row, 'dispatched') === true }];
  });
}

function isNotificationTick(value: ProfileJsonValue | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseIdleNotifications(input: ProfileJsonValue | undefined, conversations: Array<ConversationRef>): Array<PendingNotification> {
  if (!isProfileJsonArray(input)) {
    return [];
  }
  const members = new Set(conversations.map((conversation) => conversation.conversationId));
  const pending: Array<PendingNotification> = [];
  for (const item of input) {
    if (!isProfileJsonObject(item) || item.reason !== 'idle') {
      continue;
    }
    const { conversationId, notificationId } = item;
    if (typeof conversationId === 'string' && isNotificationTick(notificationId) && members.delete(conversationId)) {
      pending.push({ conversationId, notificationId, reason: 'idle' });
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
      isProfileJsonObject(entry) && isNotificationTick(entry.since) && (entry.mentioned === true || isTeamConversationId(id))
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

const archiveGrace = 5 * 60_000;
// A permanently lost offline tab cannot release its session-scoped draft. Connected
// devices protect drafts independently of this limit on orphaned references.
const offlineDraftGrace = 7 * 24 * 60 * 60_000;

interface ProfileConversation extends ConversationRef {
  archiveUntil?: number;
  draftClients?: Array<string>;
}

function expiredArchive(ref: ProfileConversation, now: number): boolean {
  return !!ref.archived && ref.archiveUntil !== undefined && ref.archiveUntil + (ref.draftClients?.length ? offlineDraftGrace : 0) <= now;
}

/** One user's persisted profile. `order` is always the same members as
 *  `conversations`; `selectedConversationId` is always one of them or null. */
interface UserProfile {
  conversations: Array<ProfileConversation>;
  /** Open child views. Chip order and selection stay root-only. */
  views: Array<ViewRef>;
  /** Conversation ids in chip order — the client owns the order, this stores it. */
  order: Array<string>;
  selectedConversationId: string | null;
  /** Saved theme override. Null follows the native server default. */
  selectedThemeId?: string | null;
  iconSvg?: string;
  projectedIcon?: { source: string; svg: string };
  autoAdvance?: boolean;
  delaySeconds?: number;
  parkMinutes?: number;
  queuePriorityPosition?: QueuePriorityPosition;
  transcriptWidth?: TranscriptWidth;
  costBands?: CostBands;
  schedule?: Array<ConversationSchedule>;
  /** Null retains authorship for Mine without keeping a recap cursor. */
  participation?: Record<string, string | null>;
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

interface StoredConversationRef extends ProfileJsonObject {
  conversationId: string;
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

function isConversationRef(value: ProfileJsonValue): value is StoredConversationRef {
  return isProfileJsonObject(value) && typeof profileProperty(value, 'conversationId') === 'string' && typeof profileProperty(value, 'workspacePath') === 'string';
}

function isConversationRefArray(value: ProfileJsonValue | undefined): value is Array<StoredConversationRef> {
  return isProfileJsonArray(value) && value.every(isConversationRef);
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
      if (typeof value === 'object' && value !== null && 'conversationId' in value && 'folderPath' in value && !('workspacePath' in value)) {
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
      const rawConversations = profileProperty(candidate, 'conversations');
      if (!isConversationRefArray(rawConversations)) {
        return emptyDocument();
      }
      const rawOrder = profileProperty(candidate, 'order');
      const selectedConversationId = profileProperty(candidate, 'selectedConversationId');
      const selectedThemeId = profileProperty(candidate, 'selectedThemeId');
      const iconSvg = profileProperty(candidate, 'iconSvg');
      const projected = profileProperty(candidate, 'projectedIcon');
      const orderVersion = profileProperty(candidate, 'orderVersion');
      const delay = profileProperty(candidate, 'delaySeconds');
      const parkMinutes = profileProperty(candidate, 'parkMinutes');
      const queuePriorityPosition = profileProperty(candidate, 'queuePriorityPosition');
      const transcriptWidth = profileProperty(candidate, 'transcriptWidth');
      const pending = parseIdleNotifications(profileProperty(candidate, 'pending'), rawConversations);
      for (const item of pending) {
        document.notificationClock = Math.max(document.notificationClock, item.notificationId);
      }
      document.users[name] = {
        conversations: rawConversations.map(({ conversationId, workspacePath, archived, archiveUntil, draftClients }): ProfileConversation => {
          if (archived !== true) {
            return { conversationId, workspacePath };
          }
          return {
            conversationId,
            workspacePath,
            archived,
            archiveUntil: typeof archiveUntil === 'number' ? archiveUntil : Date.now() + archiveGrace,
            draftClients: isStringArray(draftClients) ? draftClients : undefined,
          };
        }),
        pending,
        delaySeconds: isAdvanceDelay(delay) ? delay : defaultAdvanceDelay,
        parkMinutes: isParkMinutes(parkMinutes) ? parkMinutes : defaultParkMinutes,
        queuePriorityPosition: isQueuePriorityPosition(queuePriorityPosition) ? queuePriorityPosition : defaultQueuePriorityPosition,
        transcriptWidth: isTranscriptWidth(transcriptWidth) ? transcriptWidth : defaultTranscriptWidth,
        costBands: parseCostBands(profileProperty(candidate, 'costBands')),
        autoAdvance: profileProperty(candidate, 'autoAdvance') !== false,
        schedule: parseSchedule(profileProperty(candidate, 'schedule'), rawConversations),
        views: parseViews(profileProperty(candidate, 'views')),
        participation: parseParticipation(profileProperty(candidate, 'participation')),
        attention: parseAttention(profileProperty(candidate, 'attention')),
        order: normalizeOrder(rawConversations, isStringArray(rawOrder) ? rawOrder : undefined),
        selectedConversationId: normalizeSelection(rawConversations, selectedConversationId),
        selectedThemeId: typeof selectedThemeId === 'string' && selectedThemeId.trim() ? normalizeBuiltinThemeId(selectedThemeId) : null,
        iconSvg: typeof iconSvg === 'string' ? iconSvg : undefined,
        projectedIcon:
          isProfileJsonObject(projected) && typeof projected.source === 'string' && typeof projected.svg === 'string'
            ? { source: projected.source, svg: projected.svg }
            : undefined,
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
export function conversationOrder(members: ReadonlySet<string>, requested: ReadonlyArray<string> = []): Array<string> {
  return [...new Set([...requested.filter((id) => members.has(id)), ...members])];
}

function normalizeOrder(conversations: ReadonlyArray<ConversationRef>, order: ReadonlyArray<string> | undefined): Array<string> {
  return conversationOrder(new Set(conversations.map((conversation) => conversation.conversationId)), order);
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
    const conversationId = profileProperty(entry, 'conversationId');
    const rootConversationId = profileProperty(entry, 'rootConversationId');
    const workspacePath = profileProperty(entry, 'workspacePath');
    const path = profileProperty(entry, 'path');
    if (typeof conversationId !== 'string' || typeof rootConversationId !== 'string' || typeof workspacePath !== 'string') {
      continue;
    }
    if (!isStringArray(path)) {
      continue;
    }
    const key = `${rootConversationId}\u0000${JSON.stringify(path)}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    views.push({ conversationId, rootConversationId, path: [...path], workspacePath });
  }
  return views;
}

function parseParticipation(raw: ProfileJsonValue | undefined): Record<string, string | null> {
  if (!isProfileJsonObject(raw)) {
    return {};
  }
  return Object.fromEntries(Object.entries(raw).flatMap(([id, entry]) => (typeof entry === 'string' || entry === null ? [[id, entry]] : [])));
}

/** Selection is either an open conversation or nothing — never a stale id. */
function normalizeSelection(conversations: ReadonlyArray<ConversationRef>, selected: ProfileJsonValue | undefined): string | null {
  if (typeof selected !== 'string') {
    return null;
  }
  return conversations.some((conversation) => conversation.conversationId === selected) ? selected : null;
}

/**
 * The per-user open-conversation profile store. Owns profile truth, persistence,
 * and boot GC. Knows nothing about sockets or observers; callers translate
 * wire traffic into link/unlink calls.
 *
 * Storage: single JSON document, atomic temp-write-then-rename on every
 * mutation. User names are honor-system identity: no auth, no reserved names.
 * A user key persists even when its conversation list is empty — emptiness is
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

  /** Prune missing records and stale runtime links, not intentional archive views.
   *  Throws on persist failure — a boot sweep that cannot be written aborts
   *  coherently; runtime mutators use persistOrLog instead. */
  async gc(validConversationIds: Set<string>, archivedConversationIds: ReadonlySet<string> = new Set()): Promise<void> {
    // Scheduled drafts intentionally have no transcript until their first run.
    validConversationIds = new Set(validConversationIds);
    for (const profile of Object.values(this.document.users)) {
      for (const row of profile.schedule ?? []) {
        if (row.followUp) {
          validConversationIds.add(row.conversationId);
        }
      }
    }
    let pruned = false;
    for (const [name, profile] of Object.entries(this.document.users)) {
      // A legacy transcript can still exist on disk but no longer be openable in a pinned workspace.
      const retired = new Set<string>();
      for (const ref of profile.conversations) {
        const pin = agentConversationId(ref.workspacePath);
        if (pin !== ref.conversationId && validConversationIds.has(pin)) {
          retired.add(ref.conversationId);
        }
      }
      const exists = (id: string) => validConversationIds.has(id) && !retired.has(id);
      const canOpen = (id: string) => exists(id) && !archivedConversationIds.has(id);
      const kept = profile.conversations.filter(
        (ref) => exists(ref.conversationId) && !!ref.archived === archivedConversationIds.has(ref.conversationId) && !expiredArchive(ref, Date.now()),
      );
      // A view whose root is gone can never be served again: the borrowed
      // runtime died with the root slot.
      const views = profile.views.filter((view) => kept.some((ref) => !ref.archived && ref.conversationId === view.rootConversationId));
      const participationChanged = pruneHistory(profile.participation, (id) => validConversationIds.has(id));
      const attentionChanged = pruneHistory(profile.attention, canOpen);
      const released = releaseDependencies(profile, canOpen);
      if (!released && kept.length === profile.conversations.length && views.length === profile.views.length && !participationChanged && !attentionChanged) {
        continue;
      }
      const order = normalizeOrder(kept, profile.order);
      const selectedConversationId = normalizeSelection(kept, profile.selectedConversationId);
      this.document.users[name] = {
        ...profile,
        conversations: kept,
        views,
        order,
        selectedConversationId,
        schedule: profile.schedule?.filter((row) => canOpen(row.conversationId)),
      };
      this.removeNotifications(name, (item) => !canOpen(item.conversationId));
      pruned = true;
    }
    if (pruned) {
      await this.persist();
    }
  }

  /** Drop every persisted child view. A view needs a live borrowed runtime, and
   *  the root conversation that owns one does not rebuild it at boot. */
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

  /** The user's full open-conversation set; empty for an unknown user. */
  get(user: string): Array<ConversationRef> {
    return (this.document.users[user]?.conversations ?? []).map(({ conversationId, workspacePath, archived }) => ({
      conversationId,
      workspacePath,
      ...(archived && { archived }),
    }));
  }

  /** A listing uses one snapshot. Connections and borrowed child views never
   * contribute additional conversations, and shared roots count only once. */
  openConversations() {
    const byWorkspace = new Map<string, Map<string, Set<string>>>();
    for (const [user, profile] of Object.entries(this.document.users)) {
      for (const { workspacePath, conversationId } of profile.conversations) {
        const conversations = byWorkspace.get(workspacePath) ?? new Map<string, Set<string>>();
        const users = conversations.get(conversationId) ?? new Set<string>();
        users.add(user);
        conversations.set(conversationId, users);
        byWorkspace.set(workspacePath, conversations);
      }
    }
    return {
      users: (path: string, id: string) => [...(byWorkspace.get(path)?.get(id) ?? [])].sort(),
      summary: (path: string) => {
        const conversations = byWorkspace.get(path);
        const users = new Set<string>();
        for (const holders of conversations?.values() ?? []) {
          for (const user of holders) {
            users.add(user);
          }
        }
        return { openConversationCount: conversations?.size ?? 0, openUsers: [...users].sort() };
      },
    };
  }

  hasOpenConversation(user: string, conversationId: string): boolean {
    return this.document.users[user]?.conversations.some((conversation) => conversation.conversationId === conversationId) ?? false;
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

  recordNotification({ conversationId, reason, itemId }: Omit<PendingNotification, 'notificationId'>): number {
    const notificationId = this.nextNotificationId();
    const notification = { conversationId, notificationId, reason, ...(itemId !== undefined && { itemId }) };
    for (const [user, profile] of Object.entries(this.document.users)) {
      if (!this.hasOpenConversation(user, conversationId)) {
        continue;
      }
      const kept = profile.pending.filter((item) => item.conversationId !== conversationId || item.reason !== reason || item.itemId !== itemId);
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

  acknowledgeNotification(user: string, conversationId: string, notificationId: number): void {
    if (this.removeNotifications(user, (item) => item.reason === 'idle' && item.conversationId === conversationId && item.notificationId === notificationId)) {
      void this.persistOrLog();
    }
  }

  invalidateIdle(conversationId: string): void {
    if (this.removeNotificationsForAll((item) => item.reason === 'idle' && item.conversationId === conversationId)) {
      void this.persistOrLog();
    }
  }

  resolveInteraction(conversationId: string, requestId: string): void {
    this.removeNotificationsForAll((item) => item.reason === 'interaction' && item.conversationId === conversationId && item.itemId === requestId);
  }

  retainDownloads(conversationId: string, ids: ReadonlySet<string>): void {
    this.removeNotificationsForAll((item) => item.reason === 'download' && item.conversationId === conversationId && (item.itemId === undefined || !ids.has(item.itemId)));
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

  async scheduleConversation(user: string, next: ConversationSchedule): Promise<void> {
    if (!this.hasOpenConversation(user, next.conversationId)) {
      throw new Error('Conversation is no longer open');
    }
    const profile = this.document.users[user];
    const previous = profile.schedule?.find((row) => row.conversationId === next.conversationId);
    const rows = profile.schedule?.filter((row) => row.conversationId !== next.conversationId) ?? [];
    if (next.park || next.locked) {
      rows.push(next);
    }
    profile.schedule = rows;
    try {
      await this.persist();
    } catch (error) {
      const current = profile.schedule?.find((row) => row.conversationId === next.conversationId);
      if (this.hasOpenConversation(user, next.conversationId) && (current === next || (!current && !rows.includes(next)))) {
        const restored = profile.schedule.filter((row) => row.conversationId !== next.conversationId);
        if (previous) {
          restored.push(previous);
        }
        profile.schedule = restored;
      }
      throw error;
    }
  }

  /** Every open conversation id in chip order; empty for an unknown user. */
  order(user: string): Array<string> {
    return [...(this.document.users[user]?.order ?? [])];
  }

  /** The user's selected conversation, or null. Always a member of the set. */
  selection(user: string): string | null {
    return this.document.users[user]?.selectedConversationId ?? null;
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
    const existing = profile.views.find((view) => view.rootConversationId === ref.rootConversationId && samePath(view.path, ref.path));
    if (existing) {
      if (existing.conversationId === ref.conversationId && existing.workspacePath === ref.workspacePath) {
        return false;
      }
      existing.conversationId = ref.conversationId;
      existing.workspacePath = ref.workspacePath;
    } else {
      profile.views.push({ ...ref, path: [...ref.path] });
    }
    await this.persistOrLog();
    return true;
  }

  /** Remove one view by root-relative path. Returns true when changed. */
  async unlinkView(user: string, rootConversationId: string, path: ReadonlyArray<string>): Promise<boolean> {
    const profile = this.document.users[user];
    if (!profile) {
      return false;
    }
    const kept = profile.views.filter((view) => !(view.rootConversationId === rootConversationId && samePath(view.path, path)));
    if (kept.length === profile.views.length) {
      return false;
    }
    profile.views = kept;
    await this.persistOrLog();
    return true;
  }

  /** Synchronous: a removed root must stop receiving queued data before persistence. */
  onOpenConversationsChange?: (user: string) => void;
  onFollowUp?: (user: string, ref: ConversationRef, message: string) => void;

  hasFollowUp(conversationId: string): boolean {
    return Object.values(this.document.users).some((profile) => profile.schedule?.some((row) => row.conversationId === conversationId && row.followUp));
  }

  async linkFollowUp(user: string, ref: ConversationRef, source: string, message: string): Promise<void> {
    const profile = this.ensureProfile(user);
    if (!profile.conversations.some((item) => item.conversationId === source && item.workspacePath === ref.workspacePath)) {
      throw new Error('The original conversation is no longer open.');
    }
    profile.conversations.push(ref);
    profile.participation = { ...profile.participation, [ref.conversationId]: null };
    profile.order = normalizeOrder(profile.conversations, profile.order);
    try {
      await this.scheduleConversation(user, { conversationId: ref.conversationId, park: { kind: 'conversations', conversationIds: [source] }, followUp: message });
    } catch (error) {
      this.removeConversation(user, profile, ref.conversationId);
      delete profile.participation[ref.conversationId];
      throw error;
    }
    this.openSetsChanged?.([ref.workspacePath]);
  }

  attention(user: string, conversationId: string): ConversationAttention | undefined {
    const attention = this.document.users[user]?.attention;
    return attention && Object.hasOwn(attention, conversationId) ? attention[conversationId] : undefined;
  }

  private clearPark(profile: UserProfile, conversationId: string): boolean {
    const pref = profile.schedule?.find((row) => row.conversationId === conversationId);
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

  async messageSent(user: string, conversationId: string): Promise<boolean> {
    const profile = this.document.users[user];
    if (!profile) {
      return false;
    }
    const unparked = this.clearPark(profile, conversationId);
    if (isTeamConversationId(conversationId)) {
      profile.attention = { ...profile.attention, [conversationId]: { since: Date.now(), mentioned: false } };
    } else if (this.attention(user, conversationId)) {
      delete profile.attention?.[conversationId];
    } else if (!unparked) {
      return false;
    }
    await this.persistOrLog();
    return true;
  }

  /** Link and mark a mention in one mutation, before any other post can arrive. Returns whether membership changed. */
  async link(user: string, ref: ConversationRef, reason: boolean | 'start' = false): Promise<boolean> {
    const profile = this.ensureProfile(user);
    const mentioned = reason === true;
    if (reason === 'start' && !this.contributed(user, ref.conversationId)) {
      profile.participation = { ...profile.participation, [ref.conversationId]: null };
    }
    if (mentioned || (isTeamConversationId(ref.conversationId) && !this.attention(user, ref.conversationId))) {
      profile.attention = { ...profile.attention, [ref.conversationId]: { since: Date.now(), mentioned } };
    }
    if (mentioned) {
      this.clearPark(profile, ref.conversationId);
    }
    const existing = profile.conversations.find((s) => s.conversationId === ref.conversationId);
    const previous = existing?.workspacePath;
    if (existing) {
      if (existing.workspacePath === ref.workspacePath && existing.archived === ref.archived) {
        if (reason) {
          await this.persistOrLog();
        }
        return false;
      }
      profile.conversations[profile.conversations.indexOf(existing)] = { ...ref, ...(ref.archived && { archiveUntil: Date.now() + archiveGrace }) };
    } else {
      profile.conversations.push({ ...ref, ...(ref.archived && { archiveUntil: Date.now() + archiveGrace }) });
    }
    // A new conversation appends to the persisted order; the order is never re-sorted.
    profile.order = normalizeOrder(profile.conversations, profile.order);
    this.onOpenConversationsChange?.(user);
    await this.persistOrLog();
    this.openSetsChanged?.(previous ? [previous, ref.workspacePath] : [ref.workspacePath]);
    return true;
  }

  async archiveActivity(user: string, id: string, clientId: string, released: boolean, draft?: boolean): Promise<void> {
    const ref = this.document.users[user]?.conversations.find((row) => row.conversationId === id && row.archived);
    if (!ref) {
      return;
    }
    const changed = draft !== undefined && draft !== !!ref.draftClients?.includes(clientId);
    if (!released && !changed) {
      return;
    }
    if (changed) {
      ref.draftClients = draft ? [...(ref.draftClients ?? []), clientId] : ref.draftClients?.filter((client) => client !== clientId);
    }
    ref.archiveUntil = Date.now() + archiveGrace;
    await this.persistOrLog();
  }

  async expireArchiveViews(viewed: (user: string, id: string) => boolean): Promise<Set<string>> {
    const users = new Set<string>();
    const paths = new Set<string>();
    const now = Date.now();
    for (const [user, profile] of Object.entries(this.document.users)) {
      for (const ref of profile.conversations) {
        if (!expiredArchive(ref, now) || viewed(user, ref.conversationId)) {
          continue;
        }
        this.removeConversation(user, profile, ref.conversationId);
        users.add(user);
        paths.add(ref.workspacePath);
      }
    }
    if (users.size) {
      await this.persistOrLog();
      this.openSetsChanged?.([...paths]);
    }
    return users;
  }

  /** Promote existing readers without changing selection or adding new readers. */
  async resumeArchived(conversationId: string): Promise<Array<string>> {
    const users: Array<string> = [];
    for (const [user, profile] of Object.entries(this.document.users)) {
      const ref = profile.conversations.find((row) => row.conversationId === conversationId && row.archived);
      if (!ref) {
        continue;
      }
      delete ref.archived;
      delete ref.archiveUntil;
      delete ref.draftClients;
      users.push(user);
      this.onOpenConversationsChange?.(user);
    }
    if (users.length) {
      await this.persistOrLog();
    }
    return users;
  }

  private removeConversation(user: string, profile: UserProfile, conversationId: string): boolean {
    const conversations = profile.conversations.filter((conversation) => conversation.conversationId !== conversationId);
    const views = profile.views.filter((view) => view.rootConversationId !== conversationId);
    if (conversations.length === profile.conversations.length && views.length === profile.views.length) {
      return false;
    }
    profile.conversations = conversations;
    profile.schedule = profile.schedule?.filter((row) => row.conversationId !== conversationId);
    profile.views = views;
    profile.order = normalizeOrder(conversations, profile.order);
    profile.selectedConversationId = normalizeSelection(conversations, profile.selectedConversationId);
    this.removeNotifications(user, (item) => item.conversationId === conversationId);
    this.onOpenConversationsChange?.(user);
    return true;
  }

  async unlink(user: string, conversationId: string): Promise<boolean> {
    const profile = this.document.users[user];
    const conversation = profile?.conversations.find((s) => s.conversationId === conversationId);
    if (!profile || !this.removeConversation(user, profile, conversationId)) {
      return false;
    }
    await this.persistOrLog();
    if (conversation) {
      this.openSetsChanged?.([conversation.workspacePath]);
    }
    return true;
  }

  /** Remove a conversation from all users; returns affected user names. */
  async unlinkAll(conversationId: string, reason: 'close' | 'archive' | 'delete' = 'close'): Promise<Array<string>> {
    const affected: Array<string> = [];
    const paths = new Set<string>();
    const launches: Array<() => void> = [];
    let historyPruned = false;
    for (const [name, profile] of Object.entries(this.document.users)) {
      if (profile.participation && Object.hasOwn(profile.participation, conversationId)) {
        if (reason === 'delete') {
          delete profile.participation[conversationId];
        } else {
          profile.participation[conversationId] = null;
        }
        historyPruned = true;
      }
      if (reason !== 'close' && profile.attention && Object.hasOwn(profile.attention, conversationId)) {
        delete profile.attention[conversationId];
        historyPruned = true;
      }
      const conversation = profile.conversations.find((s) => s.conversationId === conversationId);
      if (conversation) {
        paths.add(conversation.workspacePath);
      }
      if (reason === 'archive') {
        for (const { conversationId: id, park, followUp } of profile.schedule ?? []) {
          if (!followUp || park?.kind !== 'conversations' || !park.conversationIds.includes(conversationId)) {
            continue;
          }
          const ref = profile.conversations.find((item) => item.conversationId === id);
          if (ref) {
            launches.push(() => this.onFollowUp?.(name, ref, followUp));
          }
        }
      }
      const released = reason !== 'close' && releaseDependencies(profile, (id) => id !== conversationId);
      if (this.removeConversation(name, profile, conversationId) || released) {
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
   *  can never change which conversations are open. */
  async reorder(user: string, nextOrder: ReadonlyArray<string>, baseVersion: number): Promise<{ accepted: boolean; version: number }> {
    const profile = this.document.users[user];
    if (!profile) {
      return { accepted: false, version: 0 };
    }
    if (profile.orderVersion !== baseVersion) {
      return { accepted: false, version: profile.orderVersion };
    }
    profile.order = normalizeOrder(profile.conversations, nextOrder);
    profile.orderVersion += 1;
    await this.persistOrLog();
    return { accepted: true, version: profile.orderVersion };
  }

  /** Select one of the user's open conversations. Returns true when the selection
   *  changed. A conversation outside the set is ignored — the caller links first. */
  async select(user: string, conversationId: string): Promise<boolean> {
    const profile = this.document.users[user];
    if (!profile) {
      return false;
    }
    if (profile.selectedConversationId === conversationId) {
      return false;
    }
    if (!profile.conversations.some((conversation) => conversation.conversationId === conversationId)) {
      return false;
    }
    profile.selectedConversationId = conversationId;
    await this.persistOrLog();
    return true;
  }

  contributed(user: string, conversationId: string): boolean {
    const anchors = this.document.users[user]?.participation;
    return !!anchors && Object.hasOwn(anchors, conversationId);
  }

  participationAnchor(user: string, conversationId: string): string | null {
    const anchors = this.document.users[user]?.participation;
    return anchors && Object.hasOwn(anchors, conversationId) ? anchors[conversationId] : null;
  }

  async recordParticipation(user: string, conversationId: string, entryId: string): Promise<void> {
    const profile = this.ensureProfile(user);
    profile.participation = { ...profile.participation, [conversationId]: entryId };
    await this.persist();
  }

  /** Whether a persisted profile exists for one username. */
  hasUser(user: string): boolean {
    return Object.hasOwn(this.document.users, user);
  }

  private effectiveIcon(user: string) {
    const profile = this.document.users[user];
    return profile?.iconSvg ?? profile?.projectedIcon?.svg;
  }

  inheritsIcon(user: string): boolean {
    const profile = this.document.users[user];
    return !!profile?.projectedIcon && !profile.iconSvg;
  }

  iconRevisions(): Record<string, string> {
    return Object.fromEntries(
      Object.keys(this.document.users).flatMap((name) => {
        const svg = this.effectiveIcon(name);
        return svg ? [[name, iconRevision(svg)]] : [];
      }),
    );
  }

  icon(user: string, revision: string): string {
    return encodedIcon(this.effectiveIcon(user), revision);
  }

  private readonly localIconListeners = new Set<(user: string) => void>();

  /** Only explicit saves are shared; a projected fallback never becomes a home icon. */
  watchLocalIcon(user: string, send: (svg: string | null) => void) {
    const publish = () => send(this.document.users[user]?.iconSvg ?? null);
    const listener = (changed: string) => {
      if (changed === user) {
        publish();
      }
    };
    publish();
    this.localIconListeners.add(listener);
    return () => this.localIconListeners.delete(listener);
  }

  async saveIcon(user: string, svg: string | null): Promise<boolean> {
    if (svg !== null) {
      validateIcon(svg);
    }
    const next = svg ?? undefined;
    if (this.document.users[user]?.iconSvg === next) {
      return false;
    }
    await this.writeIcon(user, 'iconSvg', next);
    for (const notify of this.localIconListeners) {
      notify(user);
    }
    return true;
  }

  /** Several homes can map to one user. Only the last supplier can clear the fallback. */
  async saveProjectedIcon(user: string, source: string, svg: string | null): Promise<boolean> {
    const previous = this.document.users[user]?.projectedIcon;
    if (svg === null) {
      if (previous?.source !== source) {
        return false;
      }
    } else {
      validateIcon(svg);
      if (previous?.source === source && previous.svg === svg) {
        return false;
      }
    }
    await this.writeIcon(user, 'projectedIcon', svg === null ? undefined : { source, svg });
    return !this.document.users[user]?.iconSvg && previous?.svg !== svg;
  }

  private async writeIcon<K extends 'iconSvg' | 'projectedIcon'>(user: string, key: K, next: UserProfile[K]) {
    const profile = this.ensureProfile(user);
    const previous = profile[key];
    profile[key] = next;
    try {
      await this.persist();
    } catch (error) {
      if (profile[key] === next) {
        profile[key] = previous;
      }
      throw error;
    }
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
    return Object.keys(this.document.users).filter((name) => this.document.users[name].conversations.some((s) => ids.has(s.conversationId) || workspacePath === s.workspacePath));
  }

  /** Alphabetical names with counts, for listusers. */
  summaries(): Array<{ name: string; conversationCount: number }> {
    return Object.keys(this.document.users)
      .sort()
      .map((name) => ({ name, conversationCount: this.document.users[name].conversations.length }));
  }

  private ensureProfile(user: string): UserProfile {
    let profile = this.document.users[user];
    if (!profile) {
      profile = { conversations: [], views: [], pending: [], order: [], selectedConversationId: null, selectedThemeId: null, orderVersion: 0 };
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
