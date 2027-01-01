import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { configure, defineDoc, LiveDoc } from '@earendil-works/pi-durable';
import type { AgentChange, ConversationId, Extension, Harness, LiveState, PromptInput, ToolExecutionApi, Tx } from '@earendil-works/pi-durable';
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

// Extension and model-supplied names can contain private information.
const publicActivity = new Map([
  ['read', 'Reading a file'],
  ['write', 'Writing a file'],
  ['edit', 'Editing a file'],
  ['bash', 'Running a command'],
  ['grep', 'Searching files'],
  ['find', 'Finding files'],
  ['ls', 'Listing files'],
  ['web_search', 'Searching the web'],
  ['web_fetch', 'Reading a web page'],
  ['pimote_conversation_read', 'Reading the conversation'],
]);

export class GuestActivity {
  private readonly bindings = new Map<ConversationId, { host: string; generation: number }>();
  private readonly lastMention = new Map<string, string>();
  readonly running = new Map<string, { generation: number; since: number; activity?: string }>();
  changed?: (host: string) => void;

  bind(id: ConversationId, host: string, generation: number, live?: LiveState) {
    if (this.bindings.get(id)?.generation === generation) {
      return;
    }
    this.bindings.set(id, { host, generation });
    this.update(id, live);
  }

  private update(id: ConversationId, live?: LiveState) {
    const binding = this.bindings.get(id);
    if (!binding) {
      return;
    }
    const { host, generation } = binding;
    const previous = this.running.get(host);
    if (live?.run) {
      const tool = isTeamConversationId(host) && live.tools?.find((slot) => slot.status === 'running');
      const activity = tool ? (publicActivity.get(tool.name) ?? 'Using a tool') : undefined;
      if (previous?.generation === generation && previous.activity === activity) {
        return;
      }
      this.running.set(host, { generation, since: previous?.generation === generation ? previous.since : Date.now(), activity });
    } else if (!this.running.delete(host)) {
      return;
    }
    // Keep server callbacks off Durable's synchronous commit line.
    queueMicrotask(() => this.changed?.(host));
  }

  // Keep the last placement through delivery: the run can end before the reply is posted.
  placed(id: ConversationId, requestId?: string) {
    const binding = this.bindings.get(id);
    if (binding && isTeamConversationId(binding.host) && requestId?.startsWith('mention:')) {
      this.lastMention.set(binding.host, requestId);
    }
  }

  started(host: string, requestId: string) {
    return this.lastMention.get(host) === requestId;
  }

  observe(harness: Harness) {
    harness.observeCommits({
      advance: ({ changes }) => {
        for (const change of changes) {
          if (change.type === 'submission' && change.value.status === 'placed') {
            this.placed(change.value.conversationId, change.value.requestId);
          } else if (change.type === 'document' && change.record.kind === LiveDoc.definition.kind && change.conversationId !== undefined) {
            this.update(change.conversationId, change.kind === 'change' ? change.value : undefined);
          }
        }
      },
      end: () => {
        for (const id of this.bindings.keys()) {
          this.update(id);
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
      } else if (activity) {
        const live = await tx.doc(LiveDoc, id);
        activity.bind(id, host, generation, live);
        if (isTeamConversationId(host)) {
          for (const input of live.run?.inputs ?? []) {
            activity.placed(id, (await tx.submission(input))?.requestId);
          }
        }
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
