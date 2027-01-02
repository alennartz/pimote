import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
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

const DOCUMENT_VERSION = 2;

export interface ConversationSchedule {
  conversationId: ConversationId;
  park?: RotationPark;
  followUp?: string;
  locked?: boolean;
  dispatched?: boolean;
}

type PersonalSchedule = Omit<ConversationSchedule, 'park'>;
type FollowUpHandler = (user: string, ref: ConversationRef, message: string) => void;

function setPreference(profile: UserProfile, id: string, preference?: PersonalSchedule) {
  const rows = profile.schedule?.filter((row) => row.conversationId !== id) ?? [];
  if (preference?.locked || preference?.followUp) {
    rows.push(preference);
  }
  profile.schedule = rows;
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

function parseSchedule(input: ProfileJsonValue | undefined, conversations: Array<ConversationRef>, document: ProfileDocument, followUps: Set<string>): Array<PersonalSchedule> {
  if (!isProfileJsonArray(input)) {
    return [];
  }
  const members = new Set(conversations.flatMap((ref) => (ref.archived ? [] : [ref.conversationId])));
  const rows: Array<PersonalSchedule> = [];
  for (const row of input) {
    if (!isProfileJsonObject(row)) {
      continue;
    }
    const { conversationId, followUp } = row;
    if (typeof conversationId !== 'string' || !members.delete(conversationId)) {
      continue;
    }
    // Legacy profiles have no write timestamps. Prefer a scheduled prompt, then
    // the first valid park in username order, regardless of JSON insertion order.
    const park = document.version === 1 ? row.park : document.parks[conversationId];
    const validPark = isRotationPark(park) && (park.kind !== 'until' || park.at > Date.now());
    const prompt = validPark && park.kind === 'conversations' && typeof followUp === 'string' && !followUps.has(conversationId) ? followUp : undefined;
    if (document.version === 1 && validPark && (!document.parks[conversationId] || prompt)) {
      document.parks[conversationId] = park;
    }
    const preference: PersonalSchedule = { conversationId };
    if (row.locked === true) {
      preference.locked = true;
      preference.dispatched = row.dispatched === true;
    }
    if (prompt) {
      preference.followUp = prompt;
      followUps.add(conversationId);
    }
    if (preference.locked || preference.followUp) {
      rows.push(preference);
    }
  }
  return rows;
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
  schedule?: Array<PersonalSchedule>;
  /** Null retains authorship for Mine without keeping a recap cursor. */
  participation?: Record<string, string | null>;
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
  parks: Record<string, RotationPark>;
}

type ProfileJsonValue = null | boolean | number | string | Array<ProfileJsonValue> | ProfileJsonObject;

interface ProfileJsonObject {
  [key: string]: ProfileJsonValue;
}

interface StoredConversationRef extends ProfileJsonObject {
  conversationId: string;
  workspacePath: string;
}

/** Both user names and work item ids can collide with Object prototype members. */
function dictionary<T>(): Record<string, T> {
  // oxlint-disable-next-line typescript/no-unsafe-return -- Object.create(null) creates the required null-prototype dictionary.
  return Object.create(null);
}

function emptyDocument(): ProfileDocument {
  return { version: DOCUMENT_VERSION, notificationClock: 0, users: dictionary(), parks: dictionary() };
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
    if (parsed.version === 1 || parsed.version === undefined) {
      document.version = 1;
    } else if (isProfileJsonObject(parsed.parks)) {
      for (const [id, park] of Object.entries(parsed.parks)) {
        if (isRotationPark(park)) {
          document.parks[id] = park;
        }
      }
    }
    const followUps = new Set<string>();
    for (const name of Object.keys(rawUsers).sort()) {
      const candidate = rawUsers[name];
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
        schedule: parseSchedule(profileProperty(candidate, 'schedule'), rawConversations, document, followUps),
        views: parseViews(profileProperty(candidate, 'views')),
        participation: parseParticipation(profileProperty(candidate, 'participation')),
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
    if (this.document.version === 1) {
      this.document.version = DOCUMENT_VERSION;
      await this.persistOrLog();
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
    // A legacy transcript can still exist on disk but no longer be openable in a pinned workspace.
    const retired = new Set<string>();
    for (const profile of Object.values(this.document.users)) {
      for (const ref of profile.conversations) {
        const pin = agentConversationId(ref.workspacePath);
        if (pin !== ref.conversationId && validConversationIds.has(pin)) {
          retired.add(ref.conversationId);
        }
      }
    }
    const exists = (id: string) => validConversationIds.has(id) && !retired.has(id);
    const canOpen = (id: string) => exists(id) && !archivedConversationIds.has(id);
    const released = this.releaseConversations(canOpen, archivedConversationIds);
    let pruned = released.changed.size > 0;
    for (const [name, profile] of Object.entries(this.document.users)) {
      const kept = profile.conversations.filter(
        (ref) => exists(ref.conversationId) && !!ref.archived === archivedConversationIds.has(ref.conversationId) && !expiredArchive(ref, Date.now()),
      );
      // A view whose root is gone can never be served again: the borrowed
      // runtime died with the root slot.
      const views = profile.views.filter((view) => kept.some((ref) => !ref.archived && ref.conversationId === view.rootConversationId));
      const participationChanged = pruneHistory(profile.participation, (id) => validConversationIds.has(id));
      if (kept.length === profile.conversations.length && views.length === profile.views.length && !participationChanged) {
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
      released.notify();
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
    const profile = this.document.users[user];
    if (!profile) {
      return [];
    }
    const personal = new Map(profile.schedule?.map((row) => [row.conversationId, row]));
    const rows: Array<ConversationSchedule> = [];
    for (const { conversationId, archived } of profile.conversations) {
      const park = this.document.parks[conversationId];
      const preference = personal.get(conversationId);
      if (!archived && (park || preference)) {
        rows.push({ conversationId, ...preference, ...(park && { park: structuredClone(park) }) });
      }
    }
    return rows;
  }

  /** Include closed targets and dependencies when checking the boot inventory for archives. */
  dependencyIds(): Set<string> {
    const ids = new Set(Object.keys(this.document.parks));
    for (const park of Object.values(this.document.parks)) {
      if ('conversationIds' in park) {
        for (const id of park.conversationIds) {
          ids.add(id);
        }
      }
    }
    return ids;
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

  onParkChanged?: (conversationId: string) => void;
  onArchive?: (ids: ReadonlySet<string>) => void;

  private setPark(id: string, park: RotationPark | undefined) {
    if (park) {
      this.document.parks[id] = park;
    } else {
      delete this.document.parks[id];
    }
  }

  /** A shared park and its owner's prompt must commit together, even on cancellation by another user. */
  async scheduleConversation(user: string, next: ConversationSchedule): Promise<void> {
    const id = next.conversationId;
    if (!this.document.users[user]?.conversations.some((ref) => ref.conversationId === id && !ref.archived)) {
      throw new Error('Conversation is no longer open');
    }
    const previousPark = this.document.parks[id];
    const park = next.locked !== undefined && !('park' in next) ? previousPark : next.park;
    const changed = !isDeepStrictEqual(park, previousPark);
    const undo: Array<() => void> = [];
    if (changed) {
      const saved = structuredClone(park);
      this.setPark(id, saved);
      undo.push(() => {
        if (this.document.parks[id] === saved) {
          this.setPark(id, previousPark);
        }
      });
    }
    for (const [name, profile] of Object.entries(this.document.users)) {
      const previous = profile.schedule?.find((row) => row.conversationId === id);
      if (name !== user && !(previous?.followUp && (changed || next.followUp))) {
        continue;
      }
      const preference: PersonalSchedule = { ...previous, conversationId: id };
      if (changed || 'followUp' in next) {
        preference.followUp = name === user && park?.kind === 'conversations' ? next.followUp : undefined;
      }
      if (name === user && next.locked !== undefined) {
        preference.locked = next.locked;
        preference.dispatched = next.locked && next.dispatched;
      }
      setPreference(profile, id, preference);
      undo.push(() => {
        const current = profile.schedule?.find((row) => row.conversationId === id);
        if (this.hasOpenConversation(name, id) && current === (preference.locked || preference.followUp ? preference : undefined)) {
          setPreference(profile, id, previous);
        }
      });
    }
    try {
      await this.persist();
    } catch (error) {
      for (const restore of undo) {
        restore();
      }
      throw error;
    }
    if (changed) {
      this.onParkChanged?.(id);
    }
  }

  /** A task can be archived and restored without anyone reopening the parked item. */
  async releaseParks(activeTaskIds: ReadonlySet<string>): Promise<void> {
    const changes = new Map<string, { before: RotationPark; after?: RotationPark }>();
    const now = Date.now();
    for (const [id, before] of Object.entries(this.document.parks)) {
      if (before.kind === 'until' && before.at <= now) {
        changes.set(id, { before });
      } else if ('taskIds' in before) {
        const tasks = before.taskIds.filter((task) => activeTaskIds.has(task));
        if (tasks.length !== before.taskIds.length) {
          changes.set(id, { before, after: archivePark(before.kind === 'mixed' ? before.conversationIds : [], tasks) });
        }
      }
    }
    if (!changes.size) {
      return;
    }
    for (const [id, { after }] of changes) {
      this.setPark(id, after);
    }
    try {
      await this.persist();
    } catch (error) {
      for (const [id, { before, after }] of changes) {
        if (this.document.parks[id] === after) {
          this.setPark(id, before);
        }
      }
      throw error;
    }
    for (const id of changes.keys()) {
      this.onParkChanged?.(id);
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
  private followUpHandler?: FollowUpHandler;
  private readonly bootFollowUps: Array<Parameters<FollowUpHandler>> = [];

  // Boot GC can discover archives before the runtime is ready to open a draft.
  set onFollowUp(handler: FollowUpHandler | undefined) {
    this.followUpHandler = handler;
    if (handler) {
      for (const args of this.bootFollowUps.splice(0)) {
        handler(...args);
      }
    }
  }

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

  private takeFollowUp(id: string): Parameters<FollowUpHandler> | undefined {
    for (const [user, profile] of Object.entries(this.document.users)) {
      const preference = profile.schedule?.find((row) => row.conversationId === id);
      if (preference?.followUp) {
        setPreference(profile, id, { ...preference, followUp: undefined });
        const ref = profile.conversations.find((item) => item.conversationId === id);
        if (ref) {
          return [user, ref, preference.followUp];
        }
      }
    }
    return undefined;
  }

  /** Task retirement archives its conversations without changing their individual archive flags. */
  async archiveTaskConversations(ids: ReadonlySet<string>) {
    const released = this.releaseConversations((id) => !ids.has(id), ids);
    if (released.changed.size) {
      await this.persistOrLog();
    }
    released.notify();
    this.onArchive?.(ids);
  }

  private releaseConversations(keep: (id: string) => boolean, archived: ReadonlySet<string>) {
    const changed = new Set<string>();
    const launches: Array<Parameters<FollowUpHandler>> = [];
    for (const [id, park] of Object.entries(this.document.parks)) {
      if (!keep(id)) {
        delete this.document.parks[id];
        changed.add(id);
        continue;
      }
      if (!('conversationIds' in park)) {
        continue;
      }
      const remaining = park.conversationIds.filter(keep);
      if (remaining.length === park.conversationIds.length) {
        continue;
      }
      const next = archivePark(remaining, park.kind === 'mixed' ? park.taskIds : []);
      this.setPark(id, next);
      changed.add(id);
      if (!next) {
        const launch = this.takeFollowUp(id);
        if (launch && park.conversationIds.every((source) => archived.has(source))) {
          launches.push(launch);
        }
      }
    }
    return {
      changed,
      notify: () => {
        for (const id of changed) {
          this.onParkChanged?.(id);
        }
        for (const launch of launches) {
          if (this.followUpHandler) {
            this.followUpHandler(...launch);
          } else {
            this.bootFollowUps.push(launch);
          }
        }
      },
    };
  }

  async messageSent(_user: string, conversationId: string): Promise<boolean> {
    if (!this.document.parks[conversationId]) {
      return false;
    }
    delete this.document.parks[conversationId];
    this.takeFollowUp(conversationId);
    await this.persistOrLog();
    this.onParkChanged?.(conversationId);
    return true;
  }

  async link(user: string, ref: ConversationRef, reason: false | 'start' = false): Promise<boolean> {
    const profile = this.ensureProfile(user);
    if (reason === 'start' && !this.contributed(user, ref.conversationId)) {
      profile.participation = { ...profile.participation, [ref.conversationId]: null };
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
    const ids = new Set([conversationId]);
    const released = reason === 'close' ? undefined : this.releaseConversations((id) => id !== conversationId, reason === 'archive' ? ids : new Set());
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

      const conversation = profile.conversations.find((s) => s.conversationId === conversationId);
      if (conversation) {
        paths.add(conversation.workspacePath);
      }
      if (this.removeConversation(name, profile, conversationId) || (released && profile.conversations.some((ref) => released.changed.has(ref.conversationId)))) {
        affected.push(name);
      }
    }
    if (affected.length > 0 || historyPruned || released?.changed.size) {
      await this.persistOrLog();
    }
    if (paths.size) {
      this.openSetsChanged?.([...paths]);
    }
    if (released) {
      released.notify();
      this.onArchive?.(ids);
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
