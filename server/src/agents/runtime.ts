import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import type { AgentRuntime, ConversationPresence } from 'p-agents';
import { configure, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import type { Conversation, Extension, HarnessOptions } from '@earendil-works/pi-durable';
import { agentPolicyDefaults as defaults } from '../../../shared/dist/index.js';
import type { ConversationMember } from '../../../shared/dist/index.js';
import { runRecorderGitPreview } from '../git-process.js';
import { resolveCwdCheckout } from '../conversation-change-history/git.js';
import { bindResidentVoice } from '../voice/index.js';
import { agentVoice, voiceBridge } from './voice.js';
import type { AgentVoice, VoiceAuthor } from './voice.js';
import type { ConversationDirectoryStore } from '../conversations/directory.js';
import { archiveGuestThread, configureThreads, GuestActivity, guestThread } from './guest.js';
import { AgentResources } from './models.js';
import { requestDoneExtension } from './request-done.js';
import { AgentRunSettings } from './run-settings.js';
import { appendPost, humanMessage, queueNotice, submitNotice, voiceGreeting } from './posts.js';
import { agentConversationId } from './id.js';
import { AgentStream, replyText, watchAgent } from './stream.js';

export { agentConversationId, isAgentConversationId } from './id.js';

export type AgentServiceOptions = ConstructorParameters<typeof AgentResources>[0] & {
  voiceAuthor?: VoiceAuthor;
  directExtensions?: (folder: string, conversationId: string) => Array<Extension>;
  managerExtensions?: (folder: string, conversationId: string) => Array<Extension>;
  guestExtensions?: (folder: string) => Array<Extension>;
  directory?: Pick<ConversationDirectoryStore, 'teams' | 'isGuest' | 'guestGeneration'>;
};

async function privateDirectory(folder: string) {
  const directory = join(folder, '.pimote', 'agent');
  for (const path of [join(folder, '.pimote'), directory]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstat(path)).isDirectory()) {
      throw new Error(`Expected a private Agent directory, not a symlink: ${path}`);
    }
  }
  // Persisted tasks resume with this Agent's tools. Never resume a checkout's tracked state or a linked database.
  const checkout = await resolveCwdCheckout(folder);
  if (checkout.kind === 'unavailable') {
    throw new Error(`Cannot verify that Agent state is private: ${directory}`);
  }
  if (checkout.kind === 'found') {
    const tracked = await runRecorderGitPreview(folder, ['ls-files', '-z', '--', '.pimote/agent'], { timeoutMs: 5000 }, 1);
    if (tracked.output.length) {
      throw new Error(`Refusing to open Git-tracked Agent state. Remove ${directory} from Git before opening this Agent.`);
    }
  }
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isDirectory() && (!entry.isFile() || (await lstat(path)).nlink !== 1)) {
      throw new Error(`Expected private Agent files, not linked or special files: ${path}`);
    }
  }
  await writeFile(join(directory, '.gitignore'), '*\n', { flag: 'wx' }).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
      throw error;
    }
  });
  return directory;
}

export class AgentChat {
  readonly id: string;
  readonly voiceBus = createEventBus();
  private readonly closing = new Set<() => void>();
  private participating = 0;
  private membership = Promise.resolve();

  constructor(
    readonly folder: string,
    private readonly runtime: AgentRuntime,
    private readonly thread: Conversation,
    private readonly stream: AgentStream,
    private readonly residentOnly: Array<Extension>,
    readonly voice: AgentVoice,
    readonly runSettings: AgentRunSettings,
    readonly guestActivity: GuestActivity,
    private readonly guestGeneration: (host: string) => number | undefined,
  ) {
    this.id = agentConversationId(folder);
  }

  get settings() {
    return this.runSettings.state;
  }
  get isStreaming() {
    return this.stream.isStreaming;
  }
  get streamingMessage() {
    return this.stream.streamingMessage;
  }
  get usage() {
    return this.stream.usage;
  }
  get queue() {
    return this.stream.queue;
  }
  get runningToolCallIds() {
    return this.stream.runningToolCallIds;
  }

  totalUsage() {
    return this.runtime.harness.usage(ctx);
  }

  historyPage(before?: string, limit?: number, after?: string) {
    return this.stream.historyPage(before, limit, after);
  }

  subscribe(listener: Parameters<AgentStream['subscribe']>[0]) {
    return this.stream.subscribe(listener);
  }

  async submit(text: string, requestId: string = randomUUID(), mode: 'steer' | 'followUp' = 'followUp', author?: ConversationMember) {
    if (!text.trim()) {
      throw new Error('An Agent message must contain text.');
    }
    const submission = await this.runtime.submit(this.thread, { ...humanMessage(text, requestId, author), whenBusy: mode, onAbort: 'keep' });
    const { status } = await submission.status(ctx);
    return { outcome: status === 'queued' ? 'queued' : 'started' } as const;
  }

  submitNotice(text: string, signal: AbortSignal) {
    return submitNotice(this.thread, text, signal);
  }

  // Serialize membership changes, not model runs: leaving must be able to interrupt a turn.
  private updateMembership<T>(change: () => Promise<T>) {
    this.participating++;
    const updated = this.membership.then(change).finally(() => this.participating--);
    this.membership = updated.then(
      () => {},
      () => {},
    );
    return updated;
  }

  archiveGuest(host: string) {
    return this.updateMembership(() => archiveGuestThread(this.runtime.harness, host));
  }

  joinGuest(host: string, presence: ConversationPresence, stillCurrent: () => boolean = () => true) {
    return this.updateMembership(async () => {
      const generation = this.guestGeneration(host);
      if (generation === undefined || !stillCurrent()) {
        return undefined;
      }
      const thread = await guestThread(this.runtime.harness, this.runtime.configuration, this.residentOnly, host, generation);
      this.guestActivity.bind(thread.id, host, generation);
      await this.runtime.setPresence(thread, presence);
      if (await this.runtime.isArchived(thread)) {
        await this.runtime.restore(thread);
      }
      return this.guestGeneration(host) === generation ? thread : undefined;
    });
  }

  async participate(
    conversationId: string,
    text: string,
    requestId: string,
    presence: ConversationPresence = { name: 'Guest chat' },
    stillCurrent: () => boolean = () => true,
  ): Promise<string> {
    if (!conversationId.trim() || !text.trim()) {
      throw new Error('Expected a conversation and message for the Agent');
    }
    this.participating++;
    try {
      const thread = await this.joinGuest(conversationId, presence, stillCurrent);
      if (!thread || !stillCurrent()) {
        return '';
      }
      return await this.runtime.send(thread, humanMessage(text, requestId));
    } finally {
      this.participating--;
    }
  }

  async appendContext(text: string, author: ConversationMember, requestId: string, wake = false): Promise<void> {
    if (wake) {
      await this.submit(text, requestId, 'followUp', author);
      return;
    }
    await appendPost(this.runtime.harness, this.thread, text, author, requestId);
  }

  async recentConversation() {
    const lines: Array<{ id: string; author: string; message: string; requestId?: string }> = [];
    let before: string | undefined;
    do {
      const page = await this.historyPage(before);
      for (const { id, message } of page.entries.reverse()) {
        if (message.role === 'toolResult' || (message.role === 'assistant' && message.stopReason !== 'stop' && message.stopReason !== 'length')) {
          continue;
        }
        const text = contentText(message.content);
        if (text.trim()) {
          const author = message.role === 'user' ? (message.author?.handle ?? 'user') : 'assistant';
          lines.push({ id, author, message: text, requestId: message.role === 'user' ? message.requestId : undefined });
          if (lines.length === 50) {
            return lines.reverse();
          }
        }
      }
      before = page.before;
    } while (before);
    return lines.reverse();
  }

  get requestDone() {
    return this.stream.requestDone;
  }

  latestReply() {
    return this.stream.latestReply();
  }

  onReply(callback: (message: string, id: string) => void) {
    return this.subscribe((event) => {
      if (event.type !== 'message_end' || !event.entryId || event.message.role !== 'assistant') {
        return;
      }
      const text = replyText(event.message);
      if (text) {
        callback(text, event.entryId);
      }
    });
  }

  async cancel() {
    this.voiceBus.emit('pimote:voice:cancel-pending', undefined);
    await this.voice.abortForeground();
  }

  async canUnload(): Promise<boolean> {
    if (this.participating || this.isStreaming || (this.runtime.brain && !(await this.runtime.brain.canUnload()))) {
      return false;
    }
    const { tasks, submissions } = await this.runtime.harness.inspect(ctx);
    // A disabled extension (notably memory) can leave durable work that only a future open can resume.
    const dormant = tasks.every(({ state }) => state.kind === 'blocked' && state.reason === 'missing_task');
    return !this.participating && !this.isStreaming && dormant && submissions.length === 0;
  }

  onClose(callback: () => void) {
    this.closing.add(callback);
    return () => {
      this.closing.delete(callback);
    };
  }

  notifyClosed() {
    for (const listener of this.closing) {
      try {
        listener();
      } catch (error) {
        console.error('[Agent] Close listener failed:', error);
      }
    }
    this.closing.clear();
  }
}

type OpenAgent = { chat: AgentChat; close: () => Promise<void> };

export class AgentService {
  private readonly agents = new Map<string, Promise<OpenAgent>>();
  private readonly unloading = new Map<string, Promise<void>>();
  private readonly resources: AgentResources;
  private shutdown?: Promise<void>;

  constructor(private readonly options: AgentServiceOptions) {
    this.resources = new AgentResources(options);
  }

  async open(path: string): Promise<AgentChat> {
    const folder = await realpath(path);
    while (this.unloading.has(folder)) {
      await this.unloading.get(folder);
    }
    if (this.shutdown) {
      throw new Error('Agent service has shut down.');
    }
    let pending = this.agents.get(folder);
    if (!pending) {
      pending = this.load(folder).catch((error: unknown) => {
        this.agents.delete(folder);
        throw error;
      });
      this.agents.set(folder, pending);
    }
    return (await pending).chat;
  }

  private async load(folder: string): Promise<OpenAgent> {
    const soul = join(folder, 'SOUL.md');
    if (!(await lstat(soul)).isFile()) {
      throw new Error(`Expected an Agent with a regular SOUL.md file: ${folder}`);
    }
    const instructions = await readFile(soul, 'utf8');
    await using resources = new AsyncDisposableStack();
    const directory = await privateDirectory(folder);
    const { models, settings, global, local } = await this.resources.prepare(folder);
    const { enabled, maxDepth, maxConcurrent } = { ...defaults.subagents, ...global.subagents, ...local.subagents };
    const web = local.web ?? global.web ?? defaults.web;
    const [{ openAgent }, { createWebExtension }, { NodeExecutionEnv }, { loadAgentExtensions }] = await Promise.all([
      import('p-agents'),
      import('p-agents/web'),
      import('@earendil-works/pi-durable/env/node'),
      import('./extensions.js'),
    ]);
    const webTools =
      web === 'off' ? [] : [createWebExtension({ cacheDirectory: join(directory, 'web-cache'), braveApiKey: web === 'search' ? process.env.BRAVE_API_KEY : undefined })];
    const extras = await loadAgentExtensions(folder, global, local);
    resources.defer(extras.close);
    const conversationId = agentConversationId(folder);
    const guests = this.options.directory;
    const guestActivity = new GuestActivity();
    const guestGeneration = (host: string) => {
      if (!guests) {
        return 0;
      }
      return guests.isGuest(host, conversationId) ? guests.guestGeneration(host, conversationId) : undefined;
    };
    const managers = this.options.managerExtensions?.(folder, conversationId) ?? [];
    const bridge = voiceBridge(models);
    const direct = [bridge.extension, requestDoneExtension(this.options.config().conversationDoneCriteria), ...(this.options.directExtensions?.(folder, conversationId) ?? [])];
    const residentOnly = [...managers, ...direct];
    const guestOnly = this.options.guestExtensions?.(folder) ?? [];
    // A task-owned conversation inherits its owner's *current* configuration.
    // Children of the resident must never inherit a call's temporary selection.
    const host: Pick<HarnessOptions, 'conversationCreated'> = {
      async conversationCreated(tx, child) {
        if (child.owner?.conversationId === ROOT_CONVERSATION_ID) {
          await configure(tx, child.id, { model: settings.model, thinkingLevel: settings.thinkingLevel });
        }
      },
    };
    let runSettings: AgentRunSettings | undefined;
    const runtime = await openAgent({
      ...host,
      directory,
      models: bridge.models,
      env: () => new NodeExecutionEnv({ cwd: folder }),
      settings: {
        ...settings,
        cwd: folder,
        instructions,
        ignoredMemoryKinds: [...(settings.ignoredMemoryKinds ?? []), voiceGreeting.kind, queueNotice.kind],
      },
      extensions: [...webTools, ...extras.extensions, ...managers, ...guestOnly],
      maxConcurrentSubagents: maxConcurrent,
      nonDelegatedExtensions: direct,
      onReport: (report) => console.error(`[Agent] ${folder}: ${report.kind}`, report.error),
      beforeResume: async (harness, configuration, delegation, restoreDelegation) => {
        runSettings = await AgentRunSettings.load(harness, models, configuration);
        const policy = enabled ? { ...configuration, extensions: [...configuration.extensions, delegation] } : configuration;
        const children = { ...configuration, extensions: configuration.extensions.filter((entry) => !guestOnly.includes(entry)) };
        return configureThreads(harness, policy, [...residentOnly, delegation], guestOnly, runSettings.selection, guestGeneration, guestActivity, (tx, id) =>
          restoreDelegation(tx, id, enabled ? maxDepth : 0, children),
        );
      },
    });
    resources.defer(() => runtime.close());
    if (!runSettings) {
      throw new Error('Agent did not initialize its direct chat settings');
    }
    const thread = await runtime.harness.root(ctx);
    const watch = await watchAgent(thread);
    const stream = new AgentStream(thread, watch);
    void watch.closed
      .then(async (end) => {
        if (end.kind !== 'failed' && end.kind !== 'listener_error') {
          return;
        }
        console.error(`[Agent] ${folder}: lost conversation watch`, end.error);
        await this.release(folder);
      })
      .catch((error: unknown) => console.error(`[Agent] ${folder}: cleanup failed`, error));
    resources.defer(() => stream.close());
    const voice = agentVoice(folder, runtime, thread, stream, bridge, runSettings, this.options.voiceAuthor);
    const chat = new AgentChat(folder, runtime, thread, stream, residentOnly, voice, runSettings, guestActivity, guestGeneration);
    for (const team of guests?.teams() ?? []) {
      if (team.members.some((m) => m.kind === 'agent' && m.id === conversationId)) {
        await chat.joinGuest(team.id, { name: `Team: ${team.name}` });
      }
    }
    resources.defer(bindResidentVoice(chat.voiceBus, voice));
    resources.defer(() => chat.notifyClosed());
    const live = resources.move();
    return { chat, close: () => live.disposeAsync() };
  }

  async archiveGuest(host: string, agentId: string) {
    // Include runtimes still loading. Unloaded runtimes reconcile the roster before resuming.
    for (const [folder, pending] of this.agents) {
      if (agentConversationId(folder) === agentId) {
        const { chat } = await pending;
        if (this.agents.get(folder) === pending) {
          await chat.archiveGuest(host);
        }
        return;
      }
    }
  }

  isLoaded(folder: string): boolean {
    return this.agents.has(folder);
  }

  async unload(path: string): Promise<void> {
    return this.release(this.agents.has(path) ? path : await realpath(path));
  }

  private release(folder: string): Promise<void> {
    const closing = this.unloading.get(folder);
    if (closing) {
      return closing;
    }
    const pending = this.agents.get(folder);
    if (!pending) {
      return Promise.resolve();
    }
    const released = pending
      .then(
        (agent) => agent.close(),
        () => {},
      )
      .finally(() => {
        this.agents.delete(folder);
        this.unloading.delete(folder);
      });
    this.unloading.set(folder, released);
    return released;
  }

  close(): Promise<void> {
    return (this.shutdown ??= this.closeAll());
  }

  private async closeAll() {
    const results = await Promise.allSettled([...this.agents.keys()].map((folder) => this.release(folder)));
    await this.resources.close();
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length) {
      throw new AggregateError(
        failures.map((result) => (result.reason instanceof Error ? result.reason : new Error(String(result.reason)))),
        'Failed to close Agents',
      );
    }
  }
}
