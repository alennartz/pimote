import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setImmediate as defer } from 'node:timers/promises';
import { z } from 'zod';
import type { WorkItemImport, WorkItemSource, WorkItemSourceClient } from '@pimote/sdk/pimote';
import { archivePark, isRotationPark, isWorkItemState } from '../../../shared/dist/index.js';
import type { BacklogItem, RotationPark, WorkItemState } from '../../../shared/dist/index.js';

const identifier = z.string().refine((id) => !!id.trim());
const metadata = z.object({
  externalId: identifier,
  title: z.string().trim().min(1).max(512),
  description: z.string().max(32_000).optional(),
  url: z.url({ protocol: /^https?$/ }).optional(),
  priority: z.number().optional(),
});
const state = z.custom<WorkItemState>(isWorkItemState);
const change = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('queue'), queued: z.boolean() }),
  z.object({ kind: z.literal('park'), parked: z.boolean() }),
  z.object({ kind: z.literal('state'), state }),
  z.object({ kind: z.literal('task'), taskId: identifier.nullable() }),
]);
const event = z.object({ eventId: identifier, source: identifier, externalId: identifier, id: identifier, origin: z.enum(['pimote', 'source']) }).and(change);
const entry = z.object({
  id: identifier,
  source: identifier,
  metadata,
  state,
  since: z.number(),
  revision: identifier,
  park: z.custom<RotationPark>(isRotationPark).optional(),
  taskId: identifier.optional(),
  members: z.array(z.object({ user: z.string(), locked: z.boolean() })),
});
const store = z.object({ version: z.literal(1), items: z.array(entry), pending: z.array(event) });
type Entry = z.infer<typeof entry>;
type Store = z.infer<typeof store>;

type Session = { source: WorkItemSource; controller: AbortController; busy: boolean; retry?: NodeJS.Timeout; delay: number };
type MemberTarget = { user: string; id: string };
type SourceTarget = { session: Session; externalId: string };
type Target = string | MemberTarget | SourceTarget;

function fromSource(target: Target): target is SourceTarget {
  return typeof target !== 'string' && 'session' in target;
}

function find(doc: Store, target: Target): Entry {
  let item: Entry | undefined;
  if (fromSource(target)) {
    target.session.controller.signal.throwIfAborted();
    item = doc.items.find((row) => row.source === target.session.source.id && row.metadata.externalId === target.externalId);
  } else {
    const id = typeof target === 'string' ? target : target.id;
    item = doc.items.find((row) => row.id === id);
  }
  if (!item) {
    throw new Error('Unknown work item');
  }
  if (typeof target !== 'string' && 'user' in target && !item.members.some((m) => m.user === target.user)) {
    throw new Error('Pull this work item first');
  }
  return item;
}

function project(item: Entry, user: string): BacklogItem {
  const {
    members,
    metadata: { externalId: _, ...fields },
    ...local
  } = item;
  const member = members.find((m) => m.user === user);
  return { ...structuredClone(local), ...fields, queued: !!member, locked: member?.locked };
}

function newEntry(source: string, fields: WorkItemImport): Entry {
  return { id: randomUUID(), source, metadata: fields, state: 'new', since: Date.now(), revision: randomUUID(), members: [] };
}

/** The item and its pending notifications commit together, before any callback runs. */
export class Backlog {
  private readonly sessions = new Map<string, Session>();
  private writes = Promise.resolve();
  private wake?: NodeJS.Timeout;
  private disposed = false;

  private constructor(
    private readonly path: string,
    private doc: Store,
    private readonly changed: () => void,
  ) {}

  static async open(path: string, changed: () => void = () => {}): Promise<Backlog> {
    await mkdir(dirname(path), { recursive: true });
    let doc: Store;
    try {
      doc = store.parse(JSON.parse(await readFile(path, 'utf8')));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error;
      }
      doc = { version: 1, items: [], pending: [] };
    }
    const backlog = new Backlog(path, doc, changed);
    await backlog.expire(false);
    return backlog;
  }

  list(user: string): Array<BacklogItem> {
    return this.doc.items.map((item) => project(item, user)).sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  }

  queued(user: string): Array<BacklogItem> {
    return this.doc.items.filter((item) => item.members.some((m) => m.user === user)).map((item) => project(item, user));
  }

  get(user: string, id: string): BacklogItem | undefined {
    const item = this.doc.items.find((row) => row.id === id);
    return item && project(item, user);
  }

  async create(fields: Omit<WorkItemImport, 'externalId'>): Promise<string> {
    const item = newEntry('local', metadata.parse({ ...fields, externalId: randomUUID() }));
    await this.write((doc) => {
      doc.items.push(item);
      return true;
    });
    return item.id;
  }

  setQueued(user: string, id: string, queued: boolean): Promise<void> {
    return this.write((doc) => {
      const item = find(doc, id);
      const index = item.members.findIndex((m) => m.user === user);
      if ((index !== -1) === queued) {
        return false;
      }
      if (queued) {
        item.members.push({ user, locked: false });
      } else {
        item.members.splice(index, 1);
      }
      this.record(doc, item, { kind: 'queue', queued });
      return true;
    });
  }

  setLocked(user: string, id: string, locked: boolean): Promise<void> {
    return this.write((doc) => {
      const member = find(doc, id).members.find((m) => m.user === user);
      if (!member) {
        throw new Error('Work item is not in your queue');
      }
      if (member.locked === locked) {
        return false;
      }
      member.locked = locked;
      return true;
    });
  }

  setTask(id: string | MemberTarget, taskId: string | null): Promise<void> {
    return this.write((doc) => {
      const item = find(doc, id);
      if (item.taskId === (taskId ?? undefined)) {
        return false;
      }
      item.taskId = taskId === null ? undefined : identifier.parse(taskId);
      this.record(doc, item, { kind: 'task', taskId });
      return true;
    });
  }

  setState(target: Target, next: WorkItemState): Promise<void> {
    return this.write((doc) => {
      const item = find(doc, target);
      if (item.state === next) {
        return false;
      }
      item.state = state.parse(next);
      item.since = Date.now();
      this.record(doc, item, { kind: 'state', state: next }, fromSource(target));
      return true;
    });
  }

  setPark(target: Target, park: RotationPark | null): Promise<void> {
    return this.write((doc) => {
      const item = find(doc, target);
      if (park !== null && !isRotationPark(park)) {
        throw new Error('Invalid work item park');
      }
      return this.park(doc, item, structuredClone(park ?? undefined), fromSource(target));
    });
  }

  dependencyIds(): Set<string> {
    return new Set(this.doc.items.flatMap(({ park }) => (park && 'conversationIds' in park ? park.conversationIds : [])));
  }

  releaseArchived(archived: ReadonlySet<string>, activeTasks: ReadonlySet<string>): Promise<void> {
    return this.write((doc) => {
      let changed = false;
      for (const item of doc.items) {
        const park = item.park;
        if (!park || park.kind === 'manual' || park.kind === 'until') {
          continue;
        }
        const conversations = 'conversationIds' in park ? park.conversationIds.filter((id) => !archived.has(id)) : [];
        const tasks = 'taskIds' in park ? park.taskIds.filter((id) => activeTasks.has(id)) : [];
        if (this.park(doc, item, archivePark(conversations, tasks))) {
          changed = true;
        }
      }
      return changed;
    });
  }

  private park(doc: Store, item: Entry, park: RotationPark | undefined, fromSource = false): boolean {
    if (isDeepStrictEqual(item.park, park)) {
      return false;
    }
    if (!!park !== !!item.park) {
      this.record(doc, item, { kind: 'park', parked: !!park }, fromSource);
    } else {
      item.revision = randomUUID();
    }
    item.park = park;
    return true;
  }

  private async expire(notify = true): Promise<void> {
    await this.write((doc) => {
      let changed = false;
      for (const item of doc.items) {
        if (item.park?.kind === 'until' && item.park.at <= Date.now()) {
          this.park(doc, item, undefined);
          changed = true;
        }
      }
      return changed;
    }, notify);
    this.armTimer();
  }

  private armTimer(minDelay = 0): void {
    clearTimeout(this.wake);
    if (this.disposed) {
      return;
    }
    let at = Infinity;
    for (const { park } of this.doc.items) {
      if (park?.kind === 'until') {
        at = Math.min(at, park.at);
      }
    }
    if (!Number.isFinite(at)) {
      return;
    }
    this.wake = setTimeout(
      () => {
        void this.expire().catch((error: unknown) => {
          console.warn('[work-items] Failed to release timed park', error);
          this.armTimer(1000);
        });
      },
      Math.max(minDelay, Math.min(2_147_483_647, at - Date.now())),
    ).unref();
  }

  private record(doc: Store, item: Entry, value: z.infer<typeof change>, fromSource = false): void {
    if (value.kind !== 'queue') {
      item.revision = randomUUID();
    }
    const session = this.sessions.get(item.source);
    if (item.source === 'local' || (session && !session.source.onEvent)) {
      return;
    }
    doc.pending.push({ ...value, eventId: randomUUID(), source: item.source, externalId: item.metadata.externalId, id: item.id, origin: fromSource ? 'source' : 'pimote' });
  }

  private write(apply: (doc: Store) => boolean, notify = true): Promise<void> {
    const next = this.writes.then(async () => {
      const doc = structuredClone(this.doc);
      if (!apply(doc)) {
        return;
      }
      const temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify(doc), { mode: 0o600 });
        await rename(temp, this.path);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
      this.doc = doc;
      if (notify) {
        this.armTimer();
        for (const session of this.sessions.values()) {
          void this.deliver(session);
        }
        try {
          this.changed();
        } catch (error) {
          console.warn('[work-items] Change notification failed', error);
        }
      }
    });
    this.writes = next.catch(() => {});
    return next;
  }

  installSources(sources: ReadonlyArray<WorkItemSource>): void {
    for (const source of sources) {
      const session: Session = { source, controller: new AbortController(), busy: false, delay: 1000 };
      this.sessions.set(source.id, session);
      const { signal } = session.controller;
      const client: WorkItemSourceClient = {
        signal,
        upsert: (items) => this.upsert(session, items),
        requestState: (externalId, next) => this.setState({ session, externalId }, next),
        requestPark: async (externalId, parked) => this.setPark({ session, externalId }, z.boolean().parse(parked) ? { kind: 'manual' } : null),
      };
      setImmediate(() => {
        if (signal.aborted) {
          return;
        }
        void Promise.resolve()
          .then(() => source.start(client))
          .catch((error: unknown) => {
            if (!signal.aborted) {
              console.warn(`[work-items] ${source.id}: source failed`, error);
            }
          });
        void this.deliver(session);
      });
    }
  }

  private async upsert(session: Session, items: ReadonlyArray<WorkItemImport>): Promise<void> {
    const fields = z.array(metadata).parse(items);
    const { id } = session.source;
    await this.write((doc) => {
      session.controller.signal.throwIfAborted();
      const existing = new Map(doc.items.filter((item) => item.source === id).map((item) => [item.metadata.externalId, item]));
      let changed = false;
      for (const data of fields) {
        const item = existing.get(data.externalId);
        if (item) {
          if (isDeepStrictEqual(item.metadata, data)) {
            continue;
          }
          item.metadata = data;
          item.revision = randomUUID();
        } else {
          const added = newEntry(id, data);
          doc.items.push(added);
          existing.set(data.externalId, added);
        }
        changed = true;
      }
      return changed;
    });
  }

  private async deliver(session: Session): Promise<void> {
    const {
      source,
      controller: { signal },
    } = session;
    if (signal.aborted || session.busy || session.retry || !source.onEvent) {
      return;
    }
    const next = this.doc.pending.find((e) => e.source === source.id);
    if (!next) {
      return;
    }
    session.busy = true;
    try {
      await defer();
      if (signal.aborted) {
        return;
      }
      await source.onEvent(structuredClone(next), signal);
      await this.write((doc) => {
        if (signal.aborted) {
          return false;
        }
        doc.pending = doc.pending.filter((e) => e.eventId !== next.eventId);
        return true;
      }, false);
      session.delay = 1000;
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      console.warn(`[work-items] ${source.id}: retrying event ${next.eventId}`, error);
      session.retry = setTimeout(() => {
        session.retry = undefined;
        void this.deliver(session);
      }, session.delay).unref();
      session.delay = Math.min(session.delay * 2, 60_000);
    } finally {
      session.busy = false;
      void this.deliver(session);
    }
  }

  async stopSources(): Promise<void> {
    for (const session of this.sessions.values()) {
      session.controller.abort();
      clearTimeout(session.retry);
    }
    this.sessions.clear();
    await this.writes;
  }

  dispose(): Promise<void> {
    this.disposed = true;
    clearTimeout(this.wake);
    return this.stopSources();
  }
}
