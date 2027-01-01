import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { configure, defineDoc, LiveDoc } from '@earendil-works/pi-durable';
import type { AgentChange, ConversationId, Extension, Harness, PromptInput, ToolExecutionApi, Tx } from '@earendil-works/pi-durable';
import { isTeamConversationId } from '../../../shared/dist/index.js';

const guests = defineDoc<{ threads: Array<{ host: string; id: ConversationId; generation?: number }> }>({
  kind: 'pimote.guestThreads',
  version: 1,
  scope: 'session',
  initial: () => ({ threads: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

export async function guestConversationId(api: Pick<ToolExecutionApi, 'conversationId' | 'snapshot'> | PromptInput, context: Context): Promise<string> {
  const reader = 'read' in api ? api.read : api;
  const index = await reader.snapshot(guests, context);
  const thread = index?.threads.find(({ id }) => id === api.conversationId);
  if (!thread) {
    throw new Error('Not participating in a conversation');
  }
  return thread.host;
}

function without(configuration: AgentChange, excluded: Array<Extension>, host?: string): AgentChange {
  const { extensions } = configuration;
  if (!extensions || !('filter' in extensions)) {
    throw new Error('Expected the complete Agent extension list');
  }
  const team = host && isTeamConversationId(host);
  return { ...configuration, extensions: extensions.filter((extension) => !excluded.includes(extension) && !(team && extension.name === 'pimote-guest-leave')) };
}

export async function archiveGuestThread(harness: Harness, host: string) {
  const { archiveConversation } = await import('p-agents');
  // A guest may be leaving from within its own tool. Don't wait for its run to abort.
  await harness.commit(async (tx) => {
    const thread = (await tx.doc(guests)).threads.find((entry) => entry.host === host);
    if (thread) {
      await archiveConversation(tx, thread.id);
    }
  }, ctx);
}

/** One observer for the whole runtime. Only the busy bit of bound coding threads leaves it. */
export class GuestActivity {
  private readonly bindings = new Map<ConversationId, { host: string; generation: number }>();
  readonly running = new Map<string, number>();
  changed?: (host: string) => void;

  bind(id: ConversationId, host: string, generation: number, busy = false) {
    if (isTeamConversationId(host) || this.bindings.get(id)?.generation === generation) {
      return;
    }
    this.bindings.set(id, { host, generation });
    this.update(id, busy);
  }

  private update(id: ConversationId, busy: boolean) {
    const binding = this.bindings.get(id);
    if (!binding) {
      return;
    }
    const { host, generation } = binding;
    if (this.running.get(host) === (busy ? generation : undefined)) {
      return;
    }
    if (busy) {
      this.running.set(host, generation);
    } else {
      this.running.delete(host);
    }
    // Keep server callbacks off Durable's synchronous commit line.
    queueMicrotask(() => this.changed?.(host));
  }

  observe(harness: Harness) {
    harness.observeCommits({
      advance: ({ changes }) => {
        for (const change of changes) {
          if (change.type === 'document' && change.record.kind === LiveDoc.definition.kind && change.conversationId !== undefined) {
            this.update(change.conversationId, change.kind === 'change' && !!change.value.run);
          }
        }
      },
      end: () => {
        for (const id of this.bindings.keys()) {
          this.update(id, false);
        }
      },
    });
  }
}

export async function configureThreads(
  harness: Harness,
  configuration: AgentChange,
  residentOnly: Array<Extension>,
  guestOnly: Array<Extension>,
  direct?: Pick<AgentChange, 'model' | 'thinkingLevel'>,
  membership?: (host: string) => number | undefined,
  activity?: GuestActivity,
  configureRoot?: (tx: Tx, id: ConversationId) => Promise<void>,
) {
  const { archiveConversation, configurePresence } = await import('p-agents');
  const resident = { ...without(configuration, guestOnly), ...direct };
  const root = await harness.root(ctx, { agent: resident });
  await harness.commit(async (tx) => {
    await configure(tx, root.id, resident);
    await configurePresence(tx, root.id, { name: 'Direct chat' });
    await configureRoot?.(tx, root.id);
    for (const { id, host, generation = 0 } of (await tx.doc(guests)).threads) {
      await configure(tx, id, without(configuration, residentOnly, host));
      // The roster can change while this Agent is unloaded. Revoke before recovering any work.
      if (membership && membership(host) !== generation) {
        await archiveConversation(tx, id);
      } else if (activity && !isTeamConversationId(host)) {
        activity.bind(id, host, generation, !!(await tx.doc(LiveDoc, id)).run);
      }
    }
  }, ctx);
  activity?.observe(harness);
}

export async function guestThread(harness: Harness, configuration: AgentChange, residentOnly: Array<Extension>, host: string, generation = 0) {
  const { archiveConversation } = await import('p-agents');
  // Session commits serialize concurrent first mentions and persist both sides of the binding together.
  const id = await harness.commit(async (tx) => {
    const { threads } = await tx.doc(guests);
    const known = threads.find((thread) => thread.host === host);
    if (known) {
      if ((known.generation ?? 0) !== generation) {
        await archiveConversation(tx, known.id);
        known.generation = generation;
      }
      return known.id;
    }
    const created = await tx.createConversation({ ownership: { kind: 'ownerless' } });
    await configure(tx, created.id, without(configuration, residentOnly, host));
    threads.push({ host, id: created.id, generation });
    return created.id;
  }, ctx);
  const thread = await harness.conversation(id, ctx);
  if (!thread) {
    throw new Error(`Missing Agent conversation for ${host}`);
  }
  return thread;
}
