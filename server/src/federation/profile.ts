import { isPimoteServerMessageEnvelope, isRotationAction } from '../../../shared/dist/index.js';
import type { RotationAction, RotationArchive, RotationSnapshot, UserSessionsChangedEvent } from '../../../shared/dist/index.js';
import { compareRotationRows } from '../rotation.js';
import { originOf, qualifyId, qualifyPath, unqualify } from './identity.js';
import type { ProfileStore } from './profile-store.js';
import type { Frame, Origin, Request } from './wire.js';

export { ProfileStore } from './profile-store.js';

function isSnapshot(value: unknown): value is RotationSnapshot {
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

function qualifyArchives(origin: Origin, archives: Array<RotationArchive>) {
  return archives.map((archive) => ({ ...archive, id: qualifyId(origin, archive.id) }));
}

function qualifyRotation(origin: Origin, snapshot: RotationSnapshot) {
  const taskId = (id: string) => qualifyId(origin, id);
  return {
    rows: snapshot.rows.map((row) => ({
      ...row,
      task: row.task && { ...row.task, id: taskId(row.task.id) },
      park: row.park && 'taskIds' in row.park ? { ...row.park, taskIds: row.park.taskIds.map(taskId) } : row.park,
    })),
    tasks: snapshot.tasks.map((task) => ({ ...task, id: taskId(task.id), path: qualifyPath(origin, task.path), primary: qualifyPath(origin, task.primary) })),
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
  private autoAdvance = true;
  private fresh = true;

  constructor(
    private readonly send: (event: Frame) => void,
    private readonly request: Request,
    private readonly origins: () => Array<Origin>,
    private readonly store: ProfileStore,
    private readonly user: string,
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

  event(origin: Origin, event: Frame): boolean {
    if (event.type === 'rotation_advance') {
      return !this.autoAdvance;
    }
    if (event.type !== 'user_sessions_changed' && event.type !== 'rotation_archives') {
      return false;
    }
    const message: unknown = event;
    if (!isPimoteServerMessageEnvelope(message) || !('type' in message)) {
      return true;
    }
    if (message.type === 'rotation_archives') {
      this.archives.set(origin, qualifyArchives(origin, message.archives));
      this.sendArchives();
    } else if (message.type === 'user_sessions_changed') {
      const joined = this.started && !this.profiles.has(origin);
      this.fresh &&= message.fresh;
      this.profiles.set(origin, { ...message, order: message.order.map((id) => qualifyId(origin, id)) });
      this.publish(message.automatic, event.federationSilent === true, origin);
      if (joined && origin) {
        this.send({ type: 'rotation_changed' });
      }
    }
    return true;
  }

  command(command: Frame): Promise<Frame> | undefined {
    switch (command.type) {
      case 'reorder_sessions':
        return this.reorder(command);
      case 'view_session':
        return this.view(command);
      case 'get_rotation':
        return this.rotation(command);
      case 'rotation_action':
        if (isRotationAction(command.action)) {
          return this.action(command, command.action);
        }
        return Promise.resolve({ success: false, error: 'Invalid rotation action' });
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

  private async view(command: Frame) {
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

  private async reorder(command: Frame) {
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

  private async rotation(command: Frame) {
    const parts = await Promise.all(this.origins().map(async (origin) => ({ origin, previous: this.archives.get(origin), response: await this.request(origin, command) })));
    const local = parts.find((part) => !part.origin)?.response;
    if (!local?.success || !isSnapshot(local.data)) {
      return { success: false, error: local?.error ?? 'Session rotation is not available' };
    }
    this.autoAdvance = local.data.autoAdvance;
    const online = new Set(this.origins());
    const snapshots = [];
    for (const { origin, previous, response } of parts) {
      if (!online.has(origin)) {
        continue;
      }
      const snapshot = response.success && isSnapshot(response.data) ? qualifyRotation(origin, response.data) : undefined;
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
        ...local.data,
        rows: snapshots.flatMap(({ rows }) => rows).sort(compareRotationRows),
        tasks: snapshots.flatMap(({ tasks }) => tasks),
        archives: [...this.archives.values()].flat(),
      } satisfies RotationSnapshot,
    };
  }

  private async action(command: Frame, action: RotationAction) {
    if (action.op === 'preferences' || action.op === 'auto') {
      const response = await this.request('', command);
      if (response.success && action.enabled !== undefined) {
        this.autoAdvance = action.enabled;
      }
      return response;
    }
    if (action.op === 'control') {
      const origin = originOf(action.id);
      return this.request(origin, { ...command, action: { ...action, id: unqualify(origin, action.id) } });
    }
    const origin = originOf(action.sessionId);
    if (action.op === 'park' && action.park) {
      const { park } = action;
      const sessions = 'sessionIds' in park ? park.sessionIds : [];
      const tasks = 'taskIds' in park ? park.taskIds : [];
      if ([...sessions, ...tasks].some((id) => originOf(id) !== origin)) {
        return { success: false, error: 'Choose parking dependencies on the same server as the session' };
      }
      if ('taskIds' in park) {
        return this.request(origin, { ...command, action: { ...action, park: { ...park, taskIds: tasks.map((id) => unqualify(origin, id)) } } });
      }
    }
    return this.request(origin, command);
  }
}
