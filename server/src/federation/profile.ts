import { isTeamSessionId } from '../../../shared/dist/index.js';
import type {
  PimoteCommand,
  PimoteEvent,
  ReorderSessionsCommand,
  RotationAction,
  RotationArchive,
  RotationPark,
  RotationSnapshot,
  UserSessionsChangedEvent,
  ViewSessionCommand,
} from '../../../shared/dist/index.js';
import { compareRotationRows } from '../rotation.js';
import type { ConversationRef } from '../user-profiles.js';
import { originOf, qualifyId, qualifyPath, unqualify } from './identity.js';
import type { ProfileStore } from './profile-store.js';
import type { Origin, Reply, Request, Send } from './wire.js';

export { ProfileStore } from './profile-store.js';

export function isRotationSnapshot(value: unknown): value is RotationSnapshot {
  return (
    typeof value === 'object' &&
    value !== null &&
    'rows' in value &&
    Array.isArray(value.rows) &&
    'archives' in value &&
    Array.isArray(value.archives) &&
    'tasks' in value &&
    Array.isArray(value.tasks) &&
    'autoAdvance' in value &&
    typeof value.autoAdvance === 'boolean'
  );
}

function qualifyConversation(origin: Origin, { sessionId, workspacePath }: ConversationRef): ConversationRef {
  return { sessionId: qualifyId(origin, sessionId), workspacePath: qualifyPath(origin, workspacePath) };
}

/** Team boards have no peer attachment protocol. Project only at the server boundary, never on the host's own contribution. */
export function peerProfile(profile: UserSessionsChangedEvent): UserSessionsChangedEvent {
  return {
    ...profile,
    sessions: profile.sessions.filter(({ sessionId }) => !isTeamSessionId(sessionId)),
    views: profile.views.filter(({ rootSessionId, sessionId }) => !isTeamSessionId(rootSessionId) && !isTeamSessionId(sessionId)),
    order: profile.order.filter((id) => !isTeamSessionId(id)),
    selectedSessionId: profile.selectedSessionId && isTeamSessionId(profile.selectedSessionId) ? null : profile.selectedSessionId,
  };
}

export function peerRotation(snapshot: RotationSnapshot): RotationSnapshot {
  return { ...snapshot, rows: snapshot.rows.filter(({ sessionId }) => !isTeamSessionId(sessionId)) };
}

function qualifyProfile(origin: Origin, contribution: UserSessionsChangedEvent): UserSessionsChangedEvent {
  if (!origin) {
    return contribution;
  }
  const profile = peerProfile(contribution);
  const id = (value: string) => qualifyId(origin, value);
  return {
    ...profile,
    sessions: profile.sessions.map((ref) => qualifyConversation(origin, ref)),
    views: profile.views.map((view) => ({ ...qualifyConversation(origin, view), rootSessionId: id(view.rootSessionId), path: view.path })),
    order: profile.order.map(id),
    selectedSessionId: profile.selectedSessionId && id(profile.selectedSessionId),
  };
}

function qualifyArchives(origin: Origin, archives: Array<RotationArchive>) {
  return archives.map((archive) => ({ ...archive, id: qualifyId(origin, archive.id), sessionIds: archive.sessionIds.map((id) => qualifyId(origin, id)) }));
}

function mapPark(park: RotationPark, id: (value: string) => string): RotationPark {
  switch (park.kind) {
    case 'mixed':
      return { kind: park.kind, sessionIds: park.sessionIds.map(id), taskIds: park.taskIds.map(id) };
    case 'sessions':
      return { kind: park.kind, sessionIds: park.sessionIds.map(id) };
    case 'tasks':
      return { kind: park.kind, taskIds: park.taskIds.map(id) };
    default:
      return park;
  }
}

function qualifyRotation(origin: Origin, contribution: RotationSnapshot): RotationSnapshot {
  if (!origin) {
    return contribution;
  }
  const snapshot = peerRotation(contribution);
  const id = (value: string) => qualifyId(origin, value);
  return {
    ...snapshot,
    rows: snapshot.rows.map((row) => ({
      ...row,
      ...qualifyConversation(origin, row),
      task: row.task && { ...row.task, id: id(row.task.id) },
      park: row.park && mapPark(row.park, id),
    })),
    tasks: snapshot.tasks.map((task) => ({ ...task, id: id(task.id), path: qualifyPath(origin, task.path), primary: qualifyPath(origin, task.primary) })),
    archives: qualifyArchives(origin, snapshot.archives),
  };
}

/** One browser receives replacement snapshots, never the partial membership
 * or archive list of a single mapped connection. */
export class Profile {
  private readonly profiles = new Map<Origin, UserSessionsChangedEvent>();
  private readonly archives = new Map<Origin, Array<RotationArchive>>();
  private readonly unsubscribe: () => void;
  private readonly timeout: NodeJS.Timeout;
  private started = false;
  private expired = false;
  private loaded = false;
  private closed = false;
  private fresh = true;

  constructor(
    private readonly send: Send,
    private readonly request: Request,
    private readonly origins: () => Array<Origin>,
    private readonly store: ProfileStore,
    private readonly user: string,
    private readonly autoAdvance: () => boolean,
  ) {
    this.unsubscribe = store.subscribe(user, this.publish);
    this.timeout = setTimeout(() => {
      this.expired = true;
      this.publish();
    }, 1500).unref();
    void store.ready.then(() => {
      this.loaded = true;
      this.publish();
    });
  }

  close() {
    clearTimeout(this.timeout);
    this.closed = true;
    this.unsubscribe();
  }

  disconnected(origin: Origin) {
    if (this.profiles.delete(origin)) {
      this.publish();
    }
    if (this.archives.delete(origin)) {
      this.sendArchives();
    }
    this.send({ type: 'rotation_changed' });
  }

  event(origin: Origin, event: PimoteEvent & { federationSilent?: boolean }): boolean {
    switch (event.type) {
      case 'rotation_advance':
        return !this.autoAdvance();
      case 'rotation_archives':
        this.archives.set(origin, qualifyArchives(origin, event.archives));
        this.sendArchives();
        return true;
      case 'user_sessions_changed': {
        const joined = this.started && !this.profiles.has(origin);
        this.fresh &&= event.fresh;
        this.profiles.set(origin, qualifyProfile(origin, event));
        this.publish(event.automatic, event.federationSilent, origin);
        if (joined && origin) {
          this.send({ type: 'rotation_changed' });
        }
        return true;
      }
      default:
        return false;
    }
  }

  command(command: PimoteCommand): Promise<Reply> | undefined {
    switch (command.type) {
      case 'reorder_sessions':
        return this.reorder(command);
      case 'view_session':
        return this.view(command);
      case 'get_rotation':
        return this.rotation();
      case 'rotation_action':
        return this.action(command.action);
      default:
        return undefined;
    }
  }

  private readonly publish = (automatic = false, silent = false, changed?: Origin) => {
    if (this.closed || !this.loaded || (!this.started && !this.profiles.size)) {
      return;
    }
    // The first snapshot drives restore. Do not drop subscriptions just
    // because a peer's connect burst arrived a little later than ours.
    if (!this.started && !this.expired && this.origins().some((origin) => !this.profiles.has(origin))) {
      return;
    }
    clearTimeout(this.timeout);
    const local = this.profiles.get('');
    const sources = [...this.profiles].sort(([a], [b]) => a.localeCompare(b)).map(([, profile]) => profile);
    const sessions = sources.flatMap((source) => source.sessions);
    const members = new Set(sources.flatMap((source) => source.order));
    const snapshots = this.started ? new Set(changed === undefined ? [] : [changed]) : new Set(this.profiles.keys());
    const preferences = this.store.project(this.user, snapshots, members, local?.selectedSessionId ?? null);
    if (silent && this.started) {
      return;
    }
    this.started = true;
    this.send({
      type: 'user_sessions_changed',
      sessions,
      views: sources.flatMap((source) => source.views),
      ...preferences,
      ...(automatic && { automatic }),
      selectedThemeId: local?.selectedThemeId ?? null,
      fresh: this.fresh,
    } satisfies UserSessionsChangedEvent);
  };

  private async view(command: ViewSessionCommand) {
    const { sessionId } = command;
    const origin = originOf(sessionId);
    if (typeof sessionId !== 'string' || (command.workspacePath !== undefined && originOf(command.workspacePath) !== origin)) {
      return { success: false, error: 'Session and workspace must belong to the same server' };
    }
    const response = await this.request(origin, command);
    if (response.success && this.profiles.get(origin)?.sessions.some((session) => session.sessionId === sessionId)) {
      await this.store.ready;
      await this.store.select(this.user, sessionId, this.publish, command.automatic === true);
    }
    return response;
  }

  private async reorder(command: ReorderSessionsCommand) {
    if (!Array.isArray(command.order) || !command.order.every((id) => typeof id === 'string')) {
      return { success: false, error: 'Invalid session order' };
    }
    await this.store.ready;
    const data = await this.store.reorder(this.user, command.order, command.baseVersion, this.publish);
    if (!data.accepted) {
      this.publish();
    }
    return { success: true, data };
  }

  private sendArchives() {
    this.send({ type: 'rotation_archives', archives: [...this.archives.values()].flat() });
  }

  private async rotation() {
    const parts = await Promise.all(
      this.origins().map(async (origin) => {
        const previous = this.archives.get(origin);
        const { success, data, error } = await this.request(origin, { type: 'get_rotation' });
        const snapshot = success && isRotationSnapshot(data) ? qualifyRotation(origin, data) : undefined;
        return { origin, previous, snapshot, error };
      }),
    );
    const local = parts.find((part) => !part.origin);
    if (!local?.snapshot) {
      return { success: false, error: local?.error ?? 'Session rotation is not available' };
    }
    const online = new Set(this.origins());
    const snapshots = [];
    for (const { origin, previous, snapshot } of parts) {
      if (!online.has(origin)) {
        continue;
      }
      if (snapshot) {
        snapshots.push(snapshot);
      }
      // Live countdowns can change while the snapshot is being read.
      if (previous === this.archives.get(origin)) {
        this.archives.set(origin, snapshot?.archives ?? []);
      }
    }
    return {
      success: true,
      data: {
        ...local.snapshot,
        rows: snapshots.flatMap(({ rows }) => rows).sort(compareRotationRows),
        tasks: snapshots.flatMap(({ tasks }) => tasks),
        archives: [...this.archives.values()].flat(),
      } satisfies RotationSnapshot,
    };
  }

  private action(action: RotationAction): Promise<Reply> | undefined {
    if (action.op === 'preferences' || action.op === 'auto') {
      return undefined;
    }
    if (action.op === 'control') {
      const origin = originOf(action.id);
      return origin ? this.request(origin, { type: 'rotation_action', action: { ...action, id: unqualify(origin, action.id) } }) : undefined;
    }
    const origin = originOf(action.sessionId);
    const native = (id: string) => unqualify(origin, id);
    const sessionId = native(action.sessionId);
    if (origin && isTeamSessionId(sessionId)) {
      return Promise.resolve({ success: false, error: 'Team boards are local to their server' });
    }
    if (action.op === 'park' && action.park) {
      const { park } = action;
      const foreign = (id: string) => originOf(id) !== origin;
      if (('sessionIds' in park && park.sessionIds.some(foreign)) || ('taskIds' in park && park.taskIds.some(foreign))) {
        return Promise.resolve({ success: false, error: 'Choose parking dependencies on the same server as the session' });
      }
      return origin ? this.request(origin, { type: 'rotation_action', action: { ...action, sessionId, park: mapPark(park, native) } }) : undefined;
    }
    return origin ? this.request(origin, { type: 'rotation_action', action: { ...action, sessionId } }) : undefined;
  }
}
