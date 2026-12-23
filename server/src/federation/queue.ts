import { Type as T } from 'typebox';
import { Value } from 'typebox/value';
import { isPimoteCommandEnvelope } from '../../../shared/dist/index.js';
import type { QuestionVote, SessionMessageDetails } from '../../../shared/dist/index.js';
import { serveQueueAction } from '../manager/queue-actions.js';
import type { ManagerToolContext } from '../manager/types.js';
import type { RotationSubscriptions } from '../rotation-subscriptions.js';
import type { SessionDelivery } from '../session-message.js';
import { localSessionId, originOf, qualifyId, qualifyPath } from './identity.js';
import { ManagerPrivacy } from './manager-privacy.js';
import type { QueueLink, QueuePeers, ServeQueue } from './queue-link.js';

const text = T.String({ minLength: 1 });
const vote = T.Union([
  T.Object({ optionIndex: T.Integer({ minimum: 0 }), annotation: T.Optional(T.String()) }, { additionalProperties: false }),
  T.Object({ customAnswer: text }, { additionalProperties: false }),
]);
const commandSchema = T.Union([
  T.Object({ type: T.Literal('snapshot') }),
  T.Object({ type: T.Literal('start'), workspacePath: text, firstMessage: T.Optional(text) }),
  T.Object({ type: T.Literal('member'), sessionId: text }),
  T.Object({ type: T.Literal('read'), sessionId: text, limit: T.Integer({ minimum: 1, maximum: 30 }) }),
  T.Object({ type: T.Literal('answer'), sessionId: text, requestId: text, vote }),
  T.Object({ type: T.Literal('message'), sessionId: text, message: text }),
]);
const phase = T.Union([T.Literal('working'), T.Literal('waiting'), T.Literal('done'), T.Literal('draft')]);
const question = T.Object({ requestId: text, title: T.String(), options: T.Array(T.String()), voteCount: T.Integer(), ownVote: T.Optional(vote) });
const rows = T.Array(
  T.Object({
    sessionId: text,
    workspacePath: text,
    name: T.Optional(T.String()),
    phase,
    since: T.Number(),
    parked: T.Boolean(),
    message: T.Optional(T.String()),
    questions: T.Array(question),
  }),
);
const change = T.Union([
  T.Object({ type: T.Literal('withdraw'), key: text }),
  T.Object({ type: T.Literal('update'), key: text, phase, body: T.String(), sender: T.Object({ sessionId: text, sessionName: T.Optional(T.String()), workspacePath: text }) }),
]);
const history = T.Object({
  sessionId: text,
  truncated: T.Boolean(),
  messages: T.Array(T.Object({ role: T.Union([T.Literal('user'), T.Literal('assistant')]), text: T.String() }), { maxItems: 30 }),
});
const answer = T.Object({ sessionId: text, requestId: text, outcome: T.Union([T.Literal('answered'), T.Literal('voted')]) });

/** Runs on the owner. A watch carries the projected profile, not a user supplied by a tool. */
export function serveWorkQueue(subscriptions: RotationSubscriptions, tools: (username: string) => ManagerToolContext, delivery: SessionDelivery): ServeQueue {
  return ({ user, shareManager, origin, interpreterId }, notify) => {
    const context = tools(user);
    const privacy = shareManager ? undefined : new ManagerPrivacy(context.config.managerRoot, () => undefined);
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const shared = (path: string) => !signal.aborted && (!privacy || privacy.allows(path));
    function visible(id: string) {
      const path = subscriptions.openPath(user, id);
      return !!path && shared(path);
    }
    const feed = subscriptions.follow(user, shared, (key, sender, phase, body, cancellation) => {
      notify({ type: 'update', key, sender, phase, body });
      cancellation.addEventListener(
        'abort',
        () => {
          if (!signal.aborted) {
            notify({ type: 'withdraw', key });
          }
        },
        { once: true },
      );
    });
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
        return feed.snapshot();
      }
      if (command.type === 'start') {
        requireProject(command.workspacePath);
        const sessionId = await context.sessions.openSession(command.workspacePath, command.firstMessage);
        return { sessionId };
      }
      const id = localSessionId(context.serverId ?? '', command.sessionId);
      if (command.type === 'member') {
        return visible(id);
      }
      if (!visible(id)) {
        throw new Error('Expected an open session in the caller’s work queue.');
      }
      switch (command.type) {
        case 'read':
          return feed.read(id, command.limit);
        case 'answer':
          return feed.answer(id, command.requestId, command.vote);
        case 'message': {
          const sender = { sessionId: qualifyId(origin, interpreterId), sessionName: 'Voice Interpreter', workspacePath: 'Voice Interpreter' };
          const reply = await delivery.receive({ type: 'sendMessage', sender, sessionId: command.sessionId, message: command.message }, () => visible(id));
          if (!reply.success) {
            throw new Error(reply.error ?? 'Message not delivered.');
          }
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

/** One call's peer watches. Only actionable notices travel unsolicited; history is always pulled. */
export class RemoteQueue {
  readonly peers: QueuePeers;
  private readonly notices = new Map<string, Map<string, AbortController>>();

  constructor(
    private readonly link: QueueLink,
    username: string,
    id: string,
    deliver: (sender: SessionMessageDetails, phase: string, body: string, signal: AbortSignal) => Promise<void>,
  ) {
    this.peers = link.follow(username, id, (origin, event) => {
      if (event === undefined) {
        this.withdraw(origin);
        return;
      }
      if (!Value.Check(change, event)) {
        return;
      }
      const notices = this.notices.get(origin) ?? new Map<string, AbortController>();
      notices.get(event.key)?.abort();
      notices.delete(event.key);
      if (event.type === 'withdraw' || originOf(event.sender.sessionId) !== origin) {
        return;
      }
      const cancellation = new AbortController();
      notices.set(event.key, cancellation);
      this.notices.set(origin, notices);
      const sender = { ...event.sender, workspacePath: qualifyPath(origin, event.sender.workspacePath) };
      void deliver(sender, event.phase, `Server: ${JSON.stringify(link.displayName(origin))}\n${event.body}`, cancellation.signal);
    });
  }

  private withdraw(origin: string) {
    for (const notice of this.notices.get(origin)?.values() ?? []) {
      notice.abort();
    }
    this.notices.delete(origin);
  }

  close() {
    this.peers.close();
    for (const origin of this.notices.keys()) {
      this.withdraw(origin);
    }
  }

  private async request(origin: string, command: unknown) {
    const reply = await this.peers.request(origin, command);
    if (!reply.success) {
      throw new Error(reply.error ?? 'Queue unavailable.');
    }
    return reply.data;
  }

  async snapshot() {
    const contributions = await Promise.all(
      this.peers.origins().map(async (origin) => {
        try {
          const data = await this.request(origin, { type: 'snapshot' });
          if (!Value.Check(rows, data)) {
            throw new Error('Invalid queue snapshot.');
          }
          return data
            .filter((row) => originOf(row.sessionId) === origin)
            .map((row) => ({ ...row, serverName: this.link.displayName(origin), workspacePath: qualifyPath(origin, row.workspacePath) }));
        } catch (error) {
          console.warn('[voice] Queue unavailable:', origin, error);
          return [];
        }
      }),
    );
    return contributions.flat();
  }

  async read(origin: string, sessionId: string, limit: number) {
    const data = await this.request(origin, { type: 'read', sessionId, limit });
    if (!Value.Check(history, data) || data.sessionId !== sessionId) {
      throw new Error('Invalid session history.');
    }
    return data;
  }

  async answer(origin: string, sessionId: string, requestId: string, vote: QuestionVote) {
    const data = await this.request(origin, { type: 'answer', sessionId, requestId, vote });
    if (!Value.Check(answer, data) || data.sessionId !== sessionId || data.requestId !== requestId) {
      throw new Error('Invalid answer receipt.');
    }
    return data;
  }
}
