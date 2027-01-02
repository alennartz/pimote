import { isDeepStrictEqual } from 'node:util';
import { Type as T } from 'typebox';
import { Value } from 'typebox/value';
import { isPimoteCommandEnvelope, isTeamConversationId, needsAttention } from '../../../shared/dist/index.js';
import type { QuestionVote } from '../../../shared/dist/index.js';
import { serveQueueAction } from '../manager/queue-actions.js';
import type { ManagerToolContext } from '../manager/types.js';
import type { RotationSubscriptions } from '../rotation-subscriptions.js';
import type { ConversationDelivery } from '../conversation-message.js';
import { localConversationId, originOf, qualifyId, qualifyPath } from './identity.js';
import { ManagerPrivacy } from './manager-privacy.js';
import type { QueueLink, QueuePeers, ServeQueue } from './queue-link.js';

const text = T.String({ minLength: 1 });
const vote = T.Union([
  T.Object({ optionIndex: T.Integer({ minimum: 0 }), annotation: T.Optional(T.String()) }, { additionalProperties: false }),
  T.Object({ customAnswer: text }, { additionalProperties: false }),
]);
const commandSchema = T.Union([
  T.Object({ type: T.Literal('snapshot'), focused: T.Optional(T.Boolean()) }),
  T.Object({ type: T.Literal('start'), workspacePath: text, firstMessage: T.Optional(text), harnessId: T.Optional(text) }),
  T.Object({ type: T.Literal('member'), conversationId: text }),
  T.Object({ type: T.Literal('read'), conversationId: text, limit: T.Integer({ minimum: 1, maximum: 30 }) }),
  T.Object({ type: T.Literal('answer'), conversationId: text, requestId: text, vote }),
  T.Object({ type: T.Literal('message'), conversationId: text, message: text }),
]);
const phase = T.Union([T.Literal('new'), T.Literal('active'), T.Literal('blocked'), T.Literal('done')]);
const question = T.Object({ requestId: text, title: T.String(), options: T.Array(T.String()), voteCount: T.Integer(), ownVote: T.Optional(vote) });
const rows = T.Array(
  T.Object({
    conversationId: text,
    workspacePath: text,
    name: T.Optional(T.String()),
    phase,
    since: T.Number(),
    parked: T.Boolean(),
    locked: T.Optional(T.Boolean()),
    message: T.Optional(T.String()),
    questions: T.Array(question),
  }),
);
type Entry = T.Static<typeof rows>[number];
const change = T.Union([
  T.Object({ type: T.Literal('delta'), rows, removed: T.Array(text) }),
  T.Object({ type: T.Literal('unlock'), conversationId: text }),
  T.Object({ type: T.Literal('withdraw'), key: text }),
  T.Object({
    type: T.Literal('update'),
    key: text,
    phase,
    body: T.String(),
    sender: T.Object({ conversationId: text, conversationName: T.Optional(T.String()), workspacePath: text }),
  }),
]);
const history = T.Object({
  conversationId: text,
  truncated: T.Boolean(),
  messages: T.Array(T.Object({ role: T.Union([T.Literal('user'), T.Literal('assistant')]), text: T.String() }), { maxItems: 30 }),
});
const answer = T.Object({ conversationId: text, requestId: text, outcome: T.Union([T.Literal('answered'), T.Literal('voted')]) });

/** Runs on the owner. A watch carries the projected profile, not a user supplied by a tool. */
export function serveWorkQueue(subscriptions: RotationSubscriptions, tools: (username: string) => ManagerToolContext, delivery: ConversationDelivery): ServeQueue {
  return ({ user, shareManager, origin, interpreterId }, notify) => {
    const context = tools(user);
    const privacy = shareManager ? undefined : new ManagerPrivacy(context.config.managerRoot, () => undefined);
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const shared = (path: string) => !signal.aborted && !path.startsWith('team:') && (!privacy || privacy.allows(path));
    function visible(id: string) {
      const path = subscriptions.openPath(user, id);
      return !isTeamConversationId(id) && !!path && shared(path);
    }
    let previous = new Map<string, Entry>();
    let focused = false;
    function snapshot() {
      const current = feed.snapshot();
      previous = new Map(current.map((row) => [row.conversationId, row]));
      return current;
    }
    function refresh() {
      const before = previous;
      const current = snapshot();
      const changed = current.filter((row) => !isDeepStrictEqual(before.get(row.conversationId), row));
      const removed = [...before.keys()].filter((id) => !previous.has(id));
      if (focused) {
        if (changed.length || removed.length) {
          notify({ type: 'delta', rows: changed, removed });
        }
        return;
      }
      // Older callers understand only individual actionable notices.
      for (const key of removed) {
        notify({ type: 'withdraw', key });
      }
      for (const row of changed) {
        const key = row.conversationId;
        const prior = before.get(key);
        const question = row.questions.find((item) => !item.ownVote);
        const body = question ? `ask_user: ${JSON.stringify(question)}` : row.message;
        if (row.parked || !needsAttention(row.phase) || !body) {
          notify({ type: 'withdraw', key });
        } else if (!prior || prior.parked || prior.phase !== row.phase || prior.message !== row.message || prior.questions[0]?.requestId !== question?.requestId) {
          const sender = { conversationId: key, conversationName: row.name, workspacePath: row.workspacePath };
          notify({ type: 'update', key, sender, phase: row.phase, body });
        }
      }
    }
    const feed = subscriptions.follow(user, shared, refresh, (conversationId) => {
      if (focused) {
        notify({ type: 'unlock', conversationId });
      }
    });
    snapshot();
    function requireProject(path: string) {
      const primary = (workspace: string) => context.taskWorkspaces?.primaryFor(workspace) ?? workspace;
      const project = primary(path);
      if (!shared(path) || !context.queue?.rotation.workRows(user).some(({ workspacePath }) => shared(workspacePath) && primary(workspacePath) === project)) {
        throw new Error('Choose a workspace from the caller’s work queue.');
      }
    }

    async function run(command: unknown) {
      signal.throwIfAborted();
      if (isPimoteCommandEnvelope(command) && command.type === 'task_workspace') {
        const request = command.request;
        if (!context.taskWorkspaces || (request.op !== 'choices' && request.op !== 'create')) {
          throw new Error('Unsupported queue task operation.');
        }
        requireProject(request.primary);
        return context.taskWorkspaces.request(request);
      }
      if (!Value.Check(commandSchema, command)) {
        return serveQueueAction(context, user, command, visible);
      }
      if (command.type === 'snapshot') {
        focused = !!command.focused;
        return snapshot();
      }
      if (command.type === 'start') {
        requireProject(command.workspacePath);
        const conversationId = await context.conversations.openConversation(command.workspacePath, command.firstMessage, command.harnessId);
        return { conversationId };
      }
      const id = localConversationId(context.serverId ?? '', command.conversationId);
      if (command.type === 'member') {
        return visible(id);
      }
      if (!visible(id)) {
        throw new Error('Expected an open conversation in the caller’s work queue.');
      }
      switch (command.type) {
        case 'read':
          return feed.read(id, command.limit);
        case 'answer':
          return feed.answer(id, command.requestId, command.vote);
        case 'message': {
          const sender = { conversationId: qualifyId(origin, interpreterId), conversationName: 'Manager', workspacePath: 'Manager' };
          const reply = await delivery.receive({ type: 'sendMessage', sender, conversationId: command.conversationId, message: command.message }, () => visible(id));
          if (!reply.success) {
            throw new Error(reply.error ?? 'Message not delivered.');
          }
          await feed.sent(id).catch((error: unknown) => console.warn('[rotation] Could not advance after delivery:', error));
          return reply.data;
        }
      }
    }
    return {
      async request(command) {
        try {
          return { success: true, data: await run(command) };
        } catch (error) {
          return { success: false, error: error instanceof Error ? error.message : 'Queue request failed.' };
        }
      },
      close() {
        lifetime.abort();
        feed.close();
      },
    };
  };
}

/** Keep each origin's latest visible rows; the caller selects across the combined rotation. */
export class RemoteQueue {
  readonly peers: QueuePeers;
  readonly ready: Promise<Array<void>>;
  private readonly entries = new Map<string, Map<string, Entry>>();
  private readonly loading = new Map<string, symbol>();

  constructor(
    private readonly link: QueueLink,
    username: string,
    id: string,
    private readonly changed: () => void,
    unlocked: (conversationId: string) => void,
  ) {
    this.peers = link.follow(username, id, (origin, event) => {
      if (event === undefined) {
        this.entries.delete(origin);
        this.loading.delete(origin);
        if (this.peers.origins().includes(origin)) {
          void this.load(origin);
        }
        changed();
        return;
      }
      if (!Value.Check(change, event)) {
        return;
      }
      if (event.type === 'unlock') {
        if (originOf(event.conversationId) === origin && !isTeamConversationId(event.conversationId)) {
          unlocked(event.conversationId);
        }
        return;
      }
      if (event.type !== 'delta') {
        // Legacy watches send only notice/withdraw, not the updated queue row.
        void this.load(origin);
        return;
      }
      const entries = this.entries.get(origin);
      if (!entries) {
        void this.load(origin);
        return;
      }
      for (const key of event.removed) {
        entries.delete(key);
      }
      for (const row of event.rows) {
        if (originOf(row.conversationId) === origin && !isTeamConversationId(row.conversationId)) {
          entries.set(row.conversationId, row);
        }
      }
      changed();
    });
    this.ready = Promise.all(this.peers.origins().map((origin) => this.load(origin)));
  }

  rows() {
    return [...this.entries].flatMap(([origin, entries]) =>
      [...entries.values()].map((row) => ({
        ...row,
        locked: !!row.locked,
        serverName: this.link.displayName(origin),
        workspacePath: qualifyPath(origin, row.workspacePath),
      })),
    );
  }

  close() {
    this.loading.clear();
    this.entries.clear();
    this.peers.close();
  }

  private async request(origin: string, command: unknown) {
    const reply = await this.peers.request(origin, command);
    if (!reply.success) {
      throw new Error(reply.error ?? 'Queue unavailable.');
    }
    return reply.data;
  }

  private async load(origin: string) {
    const request = Symbol();
    this.loading.set(origin, request);
    try {
      const data = await this.request(origin, { type: 'snapshot', focused: true });
      if (!Value.Check(rows, data)) {
        throw new Error('Invalid queue snapshot.');
      }
      if (this.loading.get(origin) === request) {
        this.entries.set(
          origin,
          new Map(data.filter((row) => originOf(row.conversationId) === origin && !isTeamConversationId(row.conversationId)).map((row) => [row.conversationId, row])),
        );
        this.changed();
      }
    } catch (error) {
      if (this.loading.get(origin) === request) {
        this.entries.delete(origin);
        this.changed();
        console.warn('[rotation] Queue unavailable:', origin, error);
      }
    }
  }

  async read(origin: string, conversationId: string, limit: number) {
    const data = await this.request(origin, { type: 'read', conversationId, limit });
    if (!Value.Check(history, data) || data.conversationId !== conversationId) {
      throw new Error('Invalid conversation history.');
    }
    return data;
  }

  async answer(origin: string, conversationId: string, requestId: string, vote: QuestionVote) {
    const data = await this.request(origin, { type: 'answer', conversationId, requestId, vote });
    if (!Value.Check(answer, data) || data.conversationId !== conversationId || data.requestId !== requestId) {
      throw new Error('Invalid answer receipt.');
    }
    return data;
  }
}
