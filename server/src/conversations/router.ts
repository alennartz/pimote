import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { conversationMentions, DEFAULT_USER_NAME, GUEST_LEFT_PREFIX, isTeamConversationId, mentionChoices } from '../../../shared/dist/index.js';
import type { ConversationDirectory, ConversationMember, LiveAgentEvent, LiveGuest, SaveTeamInput, TeamInfo, TeamPost } from '../../../shared/dist/index.js';
import { isAgentConversationId } from '../agents/id.js';
import { CODING_MENTIONS } from '../conversation-chat-presence.js';
import type { AgentChat } from '../agents/runtime.js';
import type { ExternalConversations } from '../external-conversations.js';
import type { ManagedSlot, PimoteConversationManager } from '../conversation-manager.js';
import type { Rotation } from '../rotation.js';
import type { ConversationDirectoryStore } from './directory.js';
import type { GuestRelay } from './records.js';

type Member = ConversationMember;
type LiveEvent = LiveAgentEvent | { type: 'rotation_changed' };
type LiveListener = { user: string; send: (event: LiveEvent) => void };
type Turn = { id: string; requestId?: string; timestamp?: number; author: string; message: string };
type PendingTurns = { tail: Promise<void>; jobs: Set<GuestRelay> };
type Options = {
  manager: PimoteConversationManager;
  rotation: Pick<Rotation, 'openFor' | 'messageSent'>;
  recordTeam?(id: string, active: boolean): void;
  holders(id: string): Array<string>;
  linked(user: string): void;
  changed(): void;
  error(users: Array<string>, message: string): void;
};

function mentionId(job: GuestRelay) {
  return `mention:${job.conversationId}:${job.source.id}`;
}

function preview(text: string) {
  return text.length > 320 ? text.slice(0, 319).replace(/[\uD800-\uDBFF]$/, '') + '…' : text;
}

function isMember(members: Array<Member>, member: Member) {
  return members.some((other) => other.kind === member.kind && other.id === member.id);
}

function participants(directory: ConversationDirectory) {
  return directory.members.map(({ handle, kind, name }) => `@${handle} (${kind}: ${name})`).join(', ');
}

function guestPrompt(directory: ConversationDirectory, recipient: Member, turns: Array<Turn>, source: Turn, workspacePath?: string) {
  const others = directory.agents.filter((a) => directory.affinity.includes(a.id) && !isMember(directory.members, a));
  const lines: Array<string> = [];
  let remaining = 24_000;
  for (const turn of turns.slice().reverse()) {
    if (turn.id === source.id || turn.requestId === source.id) {
      continue;
    }
    const line = JSON.stringify({ author: turn.author, message: turn.message.slice(-remaining) });
    if (line.length > remaining) {
      break;
    }
    lines.unshift(line);
    remaining -= line.length;
  }
  return [
    `You are @${recipient.handle} in a shared conversation. Participants: ${participants(directory)}.`,
    workspacePath ? 'The coding conversation is working in ' + JSON.stringify(workspacePath) + '. Your shell starts in your own Agent directory.' : '',
    others.length ? `Available by invitation: ${others.map((a) => '@' + a.handle).join(', ')}.` : '',
    'Reply in normal assistant text. The reply is posted here, not in your direct chat. No mention is needed to answer.',
    workspacePath ? CODING_MENTIONS : 'Mention a Team member by @handle only to request their attention.',
    'Recent conversation (context only; use pimote_conversation_read for more):',
    ...lines,
    `Addressed to you by ${source.author}:\n${source.message}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Native chats own their transcripts. Only Teams append to a separate log. */
export class Conversations {
  externalConversations?: Pick<ExternalConversations, 'getLive' | 'has' | 'reopen'>;
  private readonly pending = new Map<string, Map<string, PendingTurns>>();
  private readonly routing = new Map<string, number>();
  private stopping = false;
  private restoreHost?: (id: string) => Promise<boolean>;
  private readonly observing = new WeakSet<AgentChat>();
  private readonly guestNames = new WeakMap<AgentChat, string>();
  private readonly live = new Set<LiveListener>();
  private readonly remaining = new Map<string, number>();

  constructor(
    readonly directory: ConversationDirectoryStore,
    private readonly options: Options,
  ) {}

  changed() {
    this.options.changed();
  }

  async archiveGuests(id: string) {
    const guests = this.directory.members(id);
    if (!guests.length) {
      return;
    }
    for (const agentId of guests) {
      this.directory.removeGuest(id, agentId);
    }
    this.changed();
    // Host archival has already committed. A closing guest will reconcile on its next open.
    await Promise.all(
      guests.map((agentId) =>
        this.options.manager.archiveGuest(id, agentId).catch((error: unknown) => console.warn(`[Agents] Could not archive guest ${agentId} in ${id}`, error)),
      ),
    );
  }

  async removeGuest(id: string, agentId: string, signal?: AbortSignal) {
    if (isAgentConversationId(id) || isTeamConversationId(id)) {
      throw new Error('Only guests in coding conversations can leave.');
    }
    const { manager } = this.options;
    if (!this.directory.isGuest(id, agentId)) {
      throw new Error('This guest is no longer in the conversation.');
    }
    const generation = this.directory.guestGeneration(id, agentId);
    // Inner dialogue can wake a guest after the coding runtime has idled out.
    await this.ensureHost(id);
    await manager.withConversationOperation(id, async () => {
      signal?.throwIfAborted();
      const directory = await this.list(this.options.holders(id)[0] ?? DEFAULT_USER_NAME, id);
      const guest = directory.members.find((member) => member.kind === 'agent' && member.id === agentId);
      const host = this.externalConversations?.getLive(id) ?? manager.messageRecipient(id);
      if (!host || !guest || this.directory.guestGeneration(id, agentId) !== generation) {
        throw new Error('This guest is no longer in the conversation.');
      }
      signal?.throwIfAborted();
      await host.appendContext(`${guest.name} left the chat.`, guest, GUEST_LEFT_PREFIX + randomUUID(), false);
      this.directory.removeGuest(id, agentId);
      this.changed();
      this.publish(id, { type: 'rotation_changed' });
      await manager.archiveGuest(id, agentId);
    });
  }

  busy(id: string) {
    return this.pending.has(id) || this.routing.has(id);
  }

  stop() {
    this.stopping = true;
  }

  // The durable runtime may finish a submission without a connected browser or even
  // a live server. Reattach with its original request ID instead of running it again.
  recover(restore: (id: string) => Promise<boolean>) {
    this.restoreHost = restore;
    for (const job of this.directory.relays()) {
      // Discard stale jobs before reopening a host, including legacy direct-chat invitations.
      if (!this.directory.isGuest(job.conversationId, job.recipient.id)) {
        this.directory.finishRelay(job.id);
        continue;
      }
      this.schedule(job);
    }
  }

  subscribeLive(user: string, send: LiveListener['send']) {
    const listener = { user, send };
    this.live.add(listener);
    return () => this.live.delete(listener);
  }

  private publish(host: string, event: LiveEvent) {
    if (this.stopping) {
      return;
    }
    if (event.type === 'rotation_changed' && isTeamConversationId(host)) {
      this.options.recordTeam?.(host, this.teamRuns(host).length > 0);
    }
    if (!this.live.size) {
      return;
    }
    const users = this.options.holders(host);
    const board = isTeamConversationId(host);
    const team = board ? this.directory.team(host) : undefined;
    for (const { user, send } of this.live) {
      if (!users.includes(user) || (board && !team?.members.some((m) => m.kind === 'human' && m.id === user))) {
        continue;
      }
      try {
        send(event);
      } catch (error) {
        console.error('[conversations] Live listener failed:', error);
      }
    }
  }

  async guestRuns(user: string, hosts: ReadonlySet<string>): Promise<Array<LiveGuest>> {
    const active = this.options.manager.getAgents().filter((chat) => [...chat.guestActivity.running.keys()].some((id) => hosts.has(id) && !isTeamConversationId(id)));
    // A guest recovered at startup or woken by inner dialogue may have no relay in this process.
    if (active.some((chat) => !this.guestNames.has(chat))) {
      const directory = await this.directory.list(user).catch((error: unknown) => console.warn('[conversations] Could not recover guest names', error));
      for (const chat of active) {
        const member = directory?.agents.find((agent) => agent.id === chat.id);
        if (member) {
          this.guestNames.set(chat, member.name);
        }
      }
    }
    const runs: Array<LiveGuest> = [];
    for (const chat of active) {
      const name = this.guestNames.get(chat);
      for (const [conversationId, { generation }] of chat.guestActivity.running) {
        if (
          name &&
          !isTeamConversationId(conversationId) &&
          hosts.has(conversationId) &&
          this.options.holders(conversationId).includes(user) &&
          this.directory.isGuest(conversationId, chat.id) &&
          this.directory.guestGeneration(conversationId, chat.id) === generation
        ) {
          runs.push({ conversationId, agentId: chat.id, name });
        }
      }
    }
    for (const id of hosts) {
      if (isTeamConversationId(id) && this.options.holders(id).includes(user)) {
        runs.push(...this.teamRuns(id, user));
      }
    }
    return runs;
  }

  private teamRuns(conversationId: string, user?: string): Array<LiveGuest> {
    const team = this.directory.team(conversationId);
    if (!team || (user !== undefined && !team.members.some((m) => m.kind === 'human' && m.id === user))) {
      return [];
    }
    const runs: Array<LiveGuest> = [];
    for (const { kind, id: agentId, name } of team.members) {
      if (kind !== 'agent') {
        continue;
      }
      const guest = this.options.manager.getAgent(agentId)?.guestActivity;
      const active = guest?.running.get(conversationId);
      const running = active && active.generation === this.directory.guestGeneration(conversationId, agentId) ? active : undefined;
      // Relays are serialized per member. A revoked job can still be draining when the member rejoins.
      const turns = this.pending.get(conversationId)?.get(agentId);
      const job = turns && Array.from(turns.jobs).find((job) => this.directory.hasRelay(job.id));
      const started = job && guest?.started(conversationId, mentionId(job));
      if (job && (!running || started)) {
        runs.push({ conversationId, agentId, name, since: job.source.timestamp, requestId: job.source.id, queued: !started, activity: running?.activity });
      } else if (running) {
        runs.push({ conversationId, agentId, name, since: running.since, activity: running.activity });
      }
    }
    return runs;
  }

  subscribe(listener: (id: string, post: TeamPost) => void) {
    return this.directory.subscribe(listener);
  }

  async saveTeam(user: string, input: SaveTeamInput, close: (username: string, id: string) => Promise<boolean>) {
    const prior = input.teamId ? this.teamFor(input.teamId, user) : undefined;
    const team = await this.directory.saveTeam(user, input);
    try {
      for (const member of prior?.members ?? []) {
        if (member.kind === 'human' && !isMember(team.members, member)) {
          await close(member.id, team.id);
        }
      }
    } finally {
      this.changed();
      this.publish(team.id, { type: 'rotation_changed' });
    }
    return team;
  }

  teamFor(id: string, user: string): TeamInfo {
    const team = this.directory.team(id);
    if (!team?.members.some((m) => m.kind === 'human' && m.id === user)) {
      throw new Error('Team unavailable');
    }
    return team;
  }

  async list(user: string, id?: string): Promise<ConversationDirectory> {
    const path = id && !isTeamConversationId(id) ? this.path(id) : undefined;
    const directory = await this.directory.list(user, path, id);
    if (id && !isTeamConversationId(id)) {
      const users = this.options.holders(id);
      for (const human of directory.humans) {
        if (users.includes(human.id) && !isMember(directory.members, human)) {
          directory.members.push(human);
        }
      }
    }
    return directory;
  }

  async codingDirectory(id: string) {
    const user = this.options.holders(id)[0] ?? DEFAULT_USER_NAME;
    try {
      return await this.list(user, id);
    } catch (error) {
      console.warn('[conversations] Could not refresh participants', error);
    }
  }

  async prepareCoding(slot: ManagedSlot) {
    const directory = await this.codingDirectory(slot.slotState.id);
    if (directory) {
      slot.conversationSurface?.setConversationDirectory(directory);
    }
  }

  async agentAwareness(id: string) {
    const user = this.options.holders(id)[0] ?? DEFAULT_USER_NAME;
    const directory = await this.directory.list(user, this.path(id), id, id);
    const teams = directory.teams;
    const users = this.options.holders(id);
    directory.members.push(...directory.humans.filter((m) => users.includes(m.id) && !isMember(directory.members, m)));
    return [
      `Shared chat: ${participants(directory)}. Use @handle in replies to request attention.`,
      ...teams.map((team) => `Team ${team.name}: ${team.id} (${team.members.map((m) => '@' + m.handle).join(', ')}).`),
    ].join('\n');
  }

  observeAgent(chat: AgentChat) {
    if (this.observing.has(chat)) {
      return;
    }
    this.observing.add(chat);
    chat.guestActivity.changed = (host) => this.publish(host, { type: 'rotation_changed' });
    for (const host of chat.guestActivity.running.keys()) {
      chat.guestActivity.changed(host);
    }
    chat.onReply((message, id) => this.reply(chat.id, message, id));
  }

  reply(id: string, message: string, entryId: string) {
    if (!message.includes('@')) {
      return;
    }
    const users = this.options.holders(id);
    this.routing.set(id, (this.routing.get(id) ?? 0) + 1);
    void this.options.manager
      .withConversationOperation(id, async () => {
        const directory = await this.list(users[0] ?? DEFAULT_USER_NAME, id);
        const author = directory.members.find((m) => m.kind !== 'human' && m.id === id);
        if (!author) {
          return;
        }
        const mentions = this.targets(directory, author, message);
        await this.deliver(id, directory, author, mentions, { author: author.handle, message, id: entryId });
      })
      .catch((error: unknown) => this.report(users, error))
      .finally(() => {
        const remaining = (this.routing.get(id) ?? 1) - 1;
        if (remaining) {
          this.routing.set(id, remaining);
        } else {
          this.routing.delete(id);
        }
      });
  }

  private targets(directory: ConversationDirectory, author: Member, text: string) {
    const permitted = mentionChoices(directory, author.kind);
    const recipients = conversationMentions(
      text,
      permitted.map(({ member }) => member),
    );
    return recipients.filter((m) => m.id !== author.id || m.kind !== author.kind);
  }

  // Membership can change between accepting a post, writing it and dispatching its mentions.
  private captureGuests(id: string, mentions: Array<Member>) {
    const generations = new Map<string, number>();
    for (const member of mentions) {
      if (member.kind === 'agent') {
        generations.set(member.id, this.directory.guestGeneration(id, member.id));
      }
    }
    return (member: Member) => member.kind !== 'agent' || generations.get(member.id) === this.directory.guestGeneration(id, member.id);
  }

  /** Resolve before dispatch, but never invite, notify or spend credits until native admission succeeds. */
  async address(id: string, user: string, text: string, clientMessageId?: string) {
    if (!text.includes('@') && !isAgentConversationId(id)) {
      this.remaining.delete(id);
      return;
    }
    const directory = await this.list(user, id);
    const author = directory.members.find((m) => m.kind === 'human' && m.id === user);
    if (!author) {
      throw new Error('Unknown conversation author');
    }
    const mentions = this.targets(directory, author, text);
    if (!mentions.length && !isAgentConversationId(id)) {
      this.remaining.delete(id);
      return;
    }
    const current = this.captureGuests(id, mentions);
    const passive = mentions.length > 0 && !mentions.some((m) => m.kind !== 'human' && m.id === id);
    const requestId = clientMessageId && isAgentConversationId(id) ? clientMessageId : randomUUID();
    return {
      author,
      passive,
      invitesGuest: mentions.some((m) => m.kind === 'agent' && m.id !== id),
      requestId,
      accepted: async () => {
        this.remaining.delete(id);
        await this.deliverAddress(id, directory, author, mentions, { author: author.handle, message: text, id: requestId }, current);
      },
    };
  }

  async postTeam(id: string, user: string, message: string) {
    const team = this.teamFor(id, user);
    const author = team.members.find((m) => m.kind === 'human' && m.id === user);
    if (!author) {
      throw new Error('Unknown Team member');
    }
    return this.appendTeam(team, author, message);
  }

  async postAsAgent(id: string, agentId: string, message: string, entryId?: string) {
    const team = this.directory.team(id);
    const author = team?.members.find((m) => m.kind === 'agent' && m.id === agentId);
    if (!team || !author) {
      throw new Error('Only Team members may post here');
    }
    return this.appendTeam(team, author, message, entryId);
  }

  private async appendTeam(team: TeamInfo, author: Member, message: string, entryId?: string) {
    const current = this.captureGuests(team.id, team.members);
    const post = await this.directory.post(team.id, author, message, undefined, entryId);
    if (post.author.kind === 'agent') {
      const recipients = post.mentions.filter((m) => m.kind === 'agent').map(({ id, name }) => ({ agentId: id, name }));
      if (recipients.length) {
        this.publish(team.id, {
          type: 'team_exchange',
          conversationId: team.id,
          boardName: team.name,
          entryId: post.id,
          agentId: post.author.id,
          name: post.author.name,
          text: preview(post.message),
          recipients,
        });
      }
    }
    if (author.kind === 'human') {
      this.remaining.delete(team.id);
      await this.options.rotation.messageSent(author.id, team.id);
    }
    await this.deliver(team.id, undefined, post.author, post.mentions, { id: post.id, timestamp: post.timestamp, author: post.author.handle, message }, current);
    return post;
  }

  private path(id: string) {
    if (isTeamConversationId(id)) {
      return this.directory.team(id)?.workspacePath;
    }
    return this.externalConversations?.getLive(id)?.workspacePath ?? this.options.manager.getConversation(id)?.workspacePath ?? this.options.manager.getAgent(id)?.folder;
  }

  private deliverAddress(id: string, directory: ConversationDirectory, author: Member, mentions: Array<Member>, source: Turn, current: (member: Member) => boolean) {
    const send = () => this.deliver(id, directory, author, mentions.filter(current), source);
    // Serialize new invitations with removals. Guest replies already hold the host lock.
    return mentions.some((m) => m.kind === 'agent' && m.id !== id) ? this.options.manager.withConversationOperation(id, send) : send();
  }

  private async deliver(id: string, directory: ConversationDirectory | undefined, author: Member, mentions: Array<Member>, source: Turn, current?: (member: Member) => boolean) {
    if (!mentions.length) {
      return;
    }
    const path = this.path(id);
    if (!path) {
      throw new Error('Conversation is no longer available');
    }
    if (directory) {
      const invitations = mentions.filter((m) => m.kind === 'agent' && !isMember(directory.members, m));
      if (invitations.length) {
        await this.directory.inviteAgents(id, invitations);
        directory.members.push(...invitations);
        this.changed();
      }
    }
    for (const member of mentions) {
      if (member.kind === 'human') {
        if (await this.options.rotation.openFor(member.id, id, path)) {
          this.options.linked(member.id);
        }
        continue;
      }
      if (member.id === id) {
        continue;
      }
      if (author.kind !== 'human' && !this.allowWake(id)) {
        continue;
      }
      if (member.kind !== 'agent' || !this.directory.isGuest(id, member.id) || (current && !current(member))) {
        continue;
      }
      const job: GuestRelay = { id: randomUUID(), conversationId: id, recipient: { ...member, kind: 'agent' }, source, sender: author.kind === 'human' ? author.id : undefined };
      this.directory.queueRelay(job);
      this.schedule(job);
    }
  }

  private async ensureHost(id: string) {
    if (this.path(id)) {
      return;
    }
    if (this.externalConversations?.has(id)) {
      await this.externalConversations.reopen(id);
    } else if (!(await this.restoreHost?.(id))) {
      throw new Error('Original conversation unavailable');
    }
  }

  private schedule(job: GuestRelay) {
    const { conversationId: id, recipient } = job;
    const turns = this.pending.get(id) ?? new Map<string, PendingTurns>();
    this.pending.set(id, turns);
    const queue = turns.get(recipient.id) ?? { tail: Promise.resolve(), jobs: new Set<GuestRelay>() };
    turns.set(recipient.id, queue);
    queue.jobs.add(job);
    queue.tail = queue.tail
      .then(async () => {
        if (this.stopping || !this.directory.hasRelay(job.id)) {
          return;
        }
        await this.ensureHost(id);
        await this.wake(job);
      })
      .catch((error: unknown) => {
        if (!this.stopping && this.directory.hasRelay(job.id)) {
          this.report(job.sender ? [job.sender] : this.options.holders(id), error);
        }
      })
      .finally(() => {
        if (!this.stopping) {
          this.directory.finishRelay(job.id);
        }
        queue.jobs.delete(job);
        if (!queue.jobs.size) {
          turns.delete(recipient.id);
        }
        if (!turns.size) {
          this.pending.delete(id);
        }
        // Coding hosts become archivable only once the last delivery drains.
        if (isTeamConversationId(id) || !turns.size) {
          this.publish(id, { type: 'rotation_changed' });
        }
      });
    if (isTeamConversationId(id)) {
      this.publish(id, { type: 'rotation_changed' });
    }
  }

  private report(users: Array<string>, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[conversations] Mention failed:', message);
    this.options.error(users, `Could not deliver mention: ${message.slice(0, 180)}`);
  }

  // Bound autonomous back-and-forth including replies that pass through a native default runtime.
  private allowWake(id: string) {
    const left = this.remaining.get(id) ?? 8;
    if (!left) {
      return false;
    }
    this.remaining.set(id, left - 1);
    return true;
  }

  private async history(id: string): Promise<Array<Turn>> {
    if (isTeamConversationId(id)) {
      return this.directory.recentPosts(id, 50).map((post) => ({ id: post.id, author: post.author.handle, message: post.message }));
    }
    const { manager } = this.options;
    return (this.externalConversations?.getLive(id) ?? manager.messageRecipient(id))?.recentConversation() ?? [];
  }

  private async audience(id: string, recipient: Member) {
    let directory: ConversationDirectory;
    if (isTeamConversationId(id)) {
      const team = await this.directory.liveTeam(id);
      if (!team) {
        throw new Error('Team unavailable');
      }
      directory = { members: team.members, agents: [], teams: [team], humans: [], affinity: [] };
    } else {
      directory = await this.list(this.options.holders(id)[0] ?? DEFAULT_USER_NAME, id);
    }
    const member = directory.members.find((candidate) => candidate.id === recipient.id && candidate.kind === recipient.kind);
    if (!member) {
      throw new Error(isTeamConversationId(id) ? 'No longer on this Team' : 'Agent no longer in this conversation');
    }
    return { directory, member };
  }

  private async wake(job: GuestRelay) {
    const { conversationId: id, recipient, source, id: entryId } = job;
    const current = () => !this.stopping && this.directory.hasRelay(entryId);
    if (!current() || (isTeamConversationId(id) && this.directory.posted(id, entryId))) {
      return;
    }
    const { manager } = this.options;
    const { directory: audience, member } = await this.audience(id, recipient);
    const folder = await manager.resolveAgentFolder(member.id);
    const agent = folder && (await manager.openAgent(folder));
    if (!agent || agent.id !== member.id) {
      throw new Error(`Could not load @${member.handle}`);
    }
    const cursor = this.directory.delivered(id, member.id);
    const turns = await this.history(id);
    const start = turns.findIndex((turn) => turn.id === cursor) + 1;
    const addressed = turns.findIndex((turn) => turn.id === source.id || turn.requestId === source.id);
    const through = addressed < 0 ? turns.length : addressed + 1;
    const latest = turns[through - 1]?.id;
    const team = isTeamConversationId(id) ? this.directory.team(id) : undefined;
    const workspace = team ? undefined : this.path(id);
    const prompt = guestPrompt(audience, member, turns.slice(start, through), source, workspace);
    const presence = team
      ? { name: `Team: ${team.name}` }
      : {
          name: workspace ? `Coding chat: ${basename(workspace)}` : 'Coding chat',
          description: this.externalConversations?.getLive(id)?.summary().name ?? manager.getConversation(id)?.session.sessionName,
        };
    if (!current()) {
      return;
    }
    this.guestNames.set(agent, member.name);
    const reply = await agent.participate(id, prompt, mentionId(job), presence, current);
    if (!current() || !reply.trim()) {
      return;
    }
    if (isTeamConversationId(id)) {
      await this.postAsAgent(id, member.id, reply, entryId);
      if (latest && current()) {
        await this.directory.markDelivered(id, member.id, latest);
      }
      return;
    }
    await manager.withConversationOperation(id, async () => {
      if (!current()) {
        return;
      }
      const { directory: refreshed, member: author } = await this.audience(id, member);
      const targets = this.targets(refreshed, author, reply);
      const wake = targets.some((m) => m.kind !== 'human' && m.id === id) && this.allowWake(id);
      const recipient = this.externalConversations?.getLive(id) ?? manager.messageRecipient(id);
      if (!recipient) {
        throw new Error('The conversation closed before the Agent replied');
      }
      const posted = await recipient.appendContext(reply, author, entryId, wake);
      if (posted && current()) {
        this.publish(id, { type: 'guest_reply', conversationId: id, agentId: author.id, name: author.name, entryId, text: preview(reply) });
      }
      if (latest) {
        await this.directory.markDelivered(id, member.id, latest);
      }
      await this.deliver(id, refreshed, author, targets, { id: entryId, author: author.handle, message: reply });
    });
  }
}
