import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { configure, defineDoc } from '@earendil-works/pi-durable';
import type { AgentChange, ConversationId, Extension, Harness, PromptInput, ToolExecutionApi, Tx } from '@earendil-works/pi-durable';

const guests = defineDoc<{ threads: Array<{ host: string; id: ConversationId }> }>({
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

function without(configuration: AgentChange, excluded: Array<Extension>): AgentChange {
  const { extensions } = configuration;
  if (!extensions || !('filter' in extensions)) {
    throw new Error('Expected the complete Agent extension list');
  }
  return { ...configuration, extensions: extensions.filter((extension) => !excluded.includes(extension)) };
}

export async function configureThreads(
  harness: Harness,
  configuration: AgentChange,
  residentOnly: Array<Extension>,
  guestOnly: Array<Extension>,
  direct?: Pick<AgentChange, 'model' | 'thinkingLevel'>,
  configureRoot?: (tx: Tx, id: ConversationId) => Promise<void>,
) {
  const resident = { ...without(configuration, guestOnly), ...direct };
  const guest = without(configuration, residentOnly);
  const root = await harness.root(ctx, { agent: resident });
  await harness.commit(async (tx) => {
    await configure(tx, root.id, resident);
    await configureRoot?.(tx, root.id);
    for (const { id } of (await tx.doc(guests)).threads) {
      await configure(tx, id, guest);
    }
  }, ctx);
}

export async function guestThread(harness: Harness, configuration: AgentChange, residentOnly: Array<Extension>, host: string) {
  // Session commits serialize concurrent first mentions and persist both sides of the binding together.
  const id = await harness.commit(async (tx) => {
    const { threads } = await tx.doc(guests);
    const known = threads.find((thread) => thread.host === host);
    if (known) {
      return known.id;
    }
    const created = await tx.createConversation({ ownership: { kind: 'ownerless' } });
    await configure(tx, created.id, without(configuration, residentOnly));
    threads.push({ host, id: created.id });
    return created.id;
  }, ctx);
  const thread = await harness.conversation(id, ctx);
  if (!thread) {
    throw new Error(`Missing Agent conversation for ${host}`);
  }
  return thread;
}
