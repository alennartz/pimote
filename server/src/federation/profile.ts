import { isTeamConversationId, isWorkItemState } from '../../../shared/dist/index.js';
import type {
  PimoteCommand,
  PimoteEvent,
  ReorderConversationsCommand,
  RotationAction,
  RotationArchive,
  RotationPark,
  RotationSnapshot,
  UserConversationsChangedEvent,
  ViewConversationCommand,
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

function qualifyConversation(origin: Origin, { conversationId, workspacePath, archived }: ConversationRef): ConversationRef {
  return { conversationId: qualifyId(origin, conversationId), workspacePath: qualifyPath(origin, workspacePath), ...(archived && { archived }) };
}

/** Team boards have no peer attachment protocol. Project only at the server boundary, never on the host's own contribution. */
export function peerProfile(profile: UserConversationsChangedEvent): UserConversationsChangedEvent {
  return {
    ...profile,
    conversations: profile.conversations.filter(({ conversationId }) => !isTeamConversationId(conversationId)),
    views: profile.views.filter(({ rootConversationId, conversationId }) => !isTeamConversationId(rootConversationId) && !isTeamConversationId(conversationId)),
    order: profile.order.filter((id) => !isTeamConversationId(id)),
    selectedConversationId: profile.selectedConversationId && isTeamConversationId(profile.selectedConversationId) ? null : profile.selectedConversationId,
  };
}

export function peerRotation({ workItems: _local, ...snapshot }: RotationSnapshot): RotationSnapshot {
  return { ...snapshot, rows: snapshot.rows.filter(({ conversationId, phase }) => !isTeamConversationId(conversationId) && isWorkItemState(phase)) };
}

function qualifyProfile(origin: Origin, contribution: UserConversationsChangedEvent): UserConversationsChangedEvent {
  if (!origin) {
    return contribution;
  }
  const profile = peerProfile(contribution);
  const id = (value: string) => qualifyId(origin, value);
  return {
    ...profile,
    conversations: profile.conversations.map((ref) => qualifyConversation(origin, ref)),
    views: profile.views.map((view) => ({ ...qualifyConversation(origin, view), rootConversationId: id(view.rootConversationId), path: view.path })),
    order: profile.order.map(id),
    selectedConversationId: profile.selectedConversationId && id(profile.selectedConversationId),
  };
}

function qualifyArchives(origin: Origin, archives: Array<RotationArchive>) {
  return archives.map((archive) => ({ ...archive, id: qualifyId(origin, archive.id), conversationIds: archive.conversationIds.map((id) => qualifyId(origin, id)) }));
}

function mapPark(park: RotationPark, id: (value: string) => string): RotationPark {
  switch (park.kind) {
    case 'mixed':
      return { kind: park.kind, conversationIds: park.conversationIds.map(id), taskIds: park.taskIds.map(id) };
    case 'conversations':
      return { kind: park.kind, conversationIds: park.conversationIds.map(id) };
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
  private readonly profiles = new Map<Origin, UserConversationsChangedEvent>();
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
      case 'user_conversations_changed': {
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
      case 'reorder_conversations':
        return this.reorder(command);
      case 'view_conversation':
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
    const conversations = sources.flatMap((source) => source.conversations);
    const members = new Set(sources.flatMap((source) => source.order));
    const snapshots = this.started ? new Set(changed === undefined ? [] : [changed]) : new Set(this.profiles.keys());
    const preferences = this.store.project(this.user, snapshots, members, local?.selectedConversationId ?? null);
    if (silent && this.started) {
      return;
    }
    this.started = true;
    this.send({
      type: 'user_conversations_changed',
      conversations,
      views: sources.flatMap((source) => source.views),
      ...preferences,
      ...(automatic && { automatic }),
      selectedThemeId: local?.selectedThemeId ?? null,
      fresh: this.fresh,
    } satisfies UserConversationsChangedEvent);
  };

  private async view(command: ViewConversationCommand) {
    const { conversationId } = command;
    const origin = originOf(conversationId);
    if (typeof conversationId !== 'string' || (command.workspacePath !== undefined && originOf(command.workspacePath) !== origin)) {
      return { success: false, error: 'Conversation and workspace must belong to the same server' };
    }
    const response = await this.request(origin, command);
    if (response.success && this.profiles.get(origin)?.conversations.some((conversation) => conversation.conversationId === conversationId)) {
      await this.store.ready;
      await this.store.select(this.user, conversationId, this.publish, command.automatic === true);
    }
    return response;
  }

  private async reorder(command: ReorderConversationsCommand) {
    if (!Array.isArray(command.order) || !command.order.every((id) => typeof id === 'string')) {
      return { success: false, error: 'Invalid conversation order' };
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
      return { success: false, error: local?.error ?? 'Conversation rotation is not available' };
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
    const origin = originOf(action.conversationId);
    const native = (id: string) => unqualify(origin, id);
    const conversationId = native(action.conversationId);
    if (origin && isTeamConversationId(conversationId)) {
      return Promise.resolve({ success: false, error: 'Team boards are local to their server' });
    }
    if (action.op === 'park' && action.park) {
      const { park } = action;
      const foreign = (id: string) => originOf(id) !== origin;
      if (('conversationIds' in park && park.conversationIds.some(foreign)) || ('taskIds' in park && park.taskIds.some(foreign))) {
        return Promise.resolve({ success: false, error: 'Choose parking dependencies on the same server as the conversation' });
      }
      return origin ? this.request(origin, { type: 'rotation_action', action: { ...action, conversationId, park: mapPark(park, native) } }) : undefined;
    }
    return origin ? this.request(origin, { type: 'rotation_action', action: { ...action, conversationId } }) : undefined;
  }
}
