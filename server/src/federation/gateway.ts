import type { EventSocket } from '../conversation-manager.js';
import type { PimoteCommand, PimoteEvent } from '../../../shared/dist/index.js';
import type { WsHandler } from '../ws-handler.js';
import { catalogReader } from './catalog.js';
import { Observer } from './observer.js';
import type { Control } from './control.js';
import { destination, fromOrigin, projectReply, toOrigin } from './frames.js';
import { offline } from './peer.js';
import { Profile } from './profile.js';
import type { ProfileStore } from './profile.js';
import type { Surfaces } from './surfaces.js';
import type { Topology } from './topology.js';
import type { Read, Reply, Request, Send } from './wire.js';
import { Workspaces } from './workspaces.js';

type Attachment = 'full' | 'windowed' | 'protected';

/** One browser's effective context. The native handler keeps local commands,
 * responses and conversation events unless composition or delegation is needed. */
export class Gateway {
  private readonly workspaces: Workspaces;
  private readonly profile: Profile;
  private readonly peers = new Map<string, Observer>();
  private readonly attachments = new Map<string, Map<string, Attachment>>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private readonly peerClientId: string;
  private readonly unsubscribe: () => void;
  private readonly send: Send;

  constructor(
    private readonly topology: Topology,
    private readonly surfaces: Surfaces,
    store: ProfileStore,
    private readonly control: Control,
    ws: EventSocket,
    private readonly clientId: string,
    private readonly user: string,
    private readonly invites: boolean,
    private readonly local: Pick<WsHandler, 'readContribution' | 'viewConversation'>,
    autoAdvance: () => boolean,
  ) {
    this.peerClientId = `${topology.id}:${clientId}`;
    const origins = () => ['', ...this.peers.keys()];
    this.send = (event) => {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify(event));
      }
    };
    this.workspaces = new Workspaces(
      this.send,
      this.request,
      origins,
      catalogReader((origin, query) => this.read(origin, query)),
      (origin) => topology.managerName(origin),
    );
    this.profile = new Profile(this.send, this.request, origins, store, user, autoAdvance);
    this.unsubscribe = topology.onChange(this.reconcile);
    this.reconcile();
  }

  close() {
    this.unsubscribe();
    this.profile.close();
    for (const retry of this.retries.values()) {
      clearTimeout(retry);
    }
    for (const peer of this.peers.values()) {
      peer.close();
    }
    this.peers.clear();
  }

  private readonly reconcile = () => {
    for (const [origin, peer] of this.peers) {
      const replacement = this.topology.route(origin);
      if (replacement !== peer.route) {
        this.drop(origin, peer, !!replacement);
      }
    }
    for (const origin of this.topology.routes()) {
      if (this.peers.has(origin) || this.retries.has(origin)) {
        continue;
      }
      const route = this.topology.route(origin);
      if (!route) {
        continue;
      }
      const attached = this.attachments.get(origin) ?? new Map<string, Attachment>();
      this.attachments.set(origin, attached);
      const resume = [];
      const protectedArchives = [];
      for (const [conversationId, mode] of attached) {
        if (mode === 'protected') {
          protectedArchives.push(conversationId);
        } else {
          resume.push({ conversationId, windowed: mode === 'windowed' });
        }
      }
      const peer = new Observer(
        route,
        this.topology,
        this.control,
        {
          origin,
          clientId: this.peerClientId,
          user: this.user,
          invites: this.invites,
          resume,
          ...(protectedArchives.length && { protectedArchives }),
          shareManager: this.topology.sharesManager(origin),
        },
        (event) => this.receive(origin, event),
        () => {
          if (this.peers.get(origin) !== peer) {
            return;
          }
          this.drop(origin, peer);
          this.retries.set(
            origin,
            setTimeout(() => {
              this.retries.delete(origin);
              this.reconcile();
            }, this.topology.retryMs).unref(),
          );
        },
      );
      this.peers.set(origin, peer);
    }
    this.workspaces.changed();
  };

  private drop(origin: string, peer: Observer, switching = false) {
    this.peers.delete(origin);
    peer.close();
    // Keep membership visible while a live alternate replaces this watch.
    if (!switching) {
      this.profile.disconnected(origin);
    }
    this.workspaces.changed();
  }

  event(event: PimoteEvent, origin = '') {
    return this.profile.event(origin, event) || this.workspaces.event(origin, event);
  }

  private receive(origin: string, message: PimoteEvent) {
    if (message.type === 'conversations_changed') {
      this.send({ type: 'conversations_changed', origin });
      return;
    }
    // Live uses the local Agent directory and Team roster only.
    if (message.type === 'guest_reply' || message.type === 'team_exchange') {
      return;
    }
    const attached = this.attachments.get(origin);
    if (attached) {
      switch (message.type) {
        case 'conversation_closed':
        case 'conversation_deleted':
          attached.delete(message.conversationId);
          break;
        case 'conversation_replaced': {
          const mode = attached.get(message.oldConversationId);
          if (mode) {
            attached.set(message.newConversationId, mode);
            attached.delete(message.oldConversationId);
          }
          break;
        }
        case 'user_conversations_changed': {
          const held = new Map(message.conversations.map(({ conversationId, archived }) => [conversationId, !!archived]));
          for (const [id, mode] of attached) {
            if (held.get(id) !== (mode === 'protected')) {
              attached.delete(id);
            }
          }
          break;
        }
        case 'transcript_sync':
          attached.set(message.conversationId, 'windowed');
          break;
        case 'full_resync':
        case 'full_resync_start':
          attached.set(message.conversationId, 'full');
          break;
        default:
          break;
      }
    }
    if (this.event(message, origin)) {
      return;
    }
    // Global settings, capabilities and Apps are always local.
    if (
      'conversationId' in message ||
      'oldConversationId' in message ||
      'sourceId' in message ||
      message.type === 'event_batch' ||
      message.type === 'rotation_changed' ||
      message.type === 'rotation_error'
    ) {
      this.send(fromOrigin(origin, message, this.clientId, this.peerClientId));
    }
  }

  private async read(origin: string, read: Read): Promise<Reply> {
    if (!origin) {
      try {
        return { success: true, data: await this.local.readContribution(read) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'Local read failed' };
      }
    }
    return this.peers.get(origin)?.read(read) ?? offline;
  }

  private readonly request: Request = async (origin, command) => {
    if (command.type === 'get_rotation' || command.type === 'list_repos' || command.type === 'list_workspace_parents') {
      return this.read(origin, command);
    }
    if (!origin && command.type === 'view_conversation') {
      await this.local.viewConversation(command);
      return { success: true };
    }
    const peer = this.peers.get(origin);
    if (!peer) {
      return offline;
    }
    const native = toOrigin(origin, command);
    await this.surfaces.upload(origin, native);
    const reply = await peer.send(native, command.id);
    const data = 'data' in reply ? reply.data : undefined;
    const attached = this.attachments.get(origin);
    if (reply.success && attached) {
      if (native.type === 'open_conversation' && !native.archived && data && typeof data === 'object' && 'conversationId' in data && typeof data.conversationId === 'string') {
        attached.set(data.conversationId, native.transcript ? 'windowed' : 'full');
      }
      if (native.type === 'archive_view_state') {
        if (native.protected) {
          attached.set(native.conversationId, 'protected');
        } else if (attached.get(native.conversationId) === 'protected') {
          attached.delete(native.conversationId);
        }
      }
    }
    return projectReply(origin, command, reply);
  };

  command(command: PimoteCommand): Promise<Reply> | undefined {
    const aggregate = this.profile.command(command) ?? this.workspaces.command(command);
    if (aggregate || command.type === 'rotation_action' || command.type === 'get_backlog' || command.type === 'work_item_action') {
      return aggregate;
    }
    const origin = destination(command);
    return origin ? this.request(origin, command) : undefined;
  }
}
