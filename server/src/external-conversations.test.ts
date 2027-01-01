import { cp, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExternalHarness, ExternalHarnessOpenOptions, ExternalHarnessSession, ExternalPromptContext } from '@pimote/sdk/pimote';
import { encodeReply } from '../../shared/dist/index.js';
import type { PimoteEvent } from '../../shared/dist/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExternalConversations } from './external-conversations.js';
import type { ExternalSlot } from './external-conversations.js';
import type { PushNotificationPayload } from './push-notification.js';

const folder = '/workspace';
const harnessId = 'test-harness';
const externalId = 'harness/session:1';
interface HarnessTitleState {
  current?: string | null;
}
let temporary: string;
let directory: string;
let services: Array<ExternalConversations>;

beforeEach(async () => {
  temporary = await mkdtemp(join(tmpdir(), 'pimote-external-'));
  directory = join(temporary, 'state');
  services = [];
});

afterEach(async () => {
  await Promise.all(services.map((service) => service.shutdown()));
  await rm(temporary, { recursive: true, force: true });
});

function harness(open: ExternalHarness['open']): ExternalHarness {
  return { id: harnessId, label: 'Test Harness', open };
}

function session(overrides: Partial<ExternalHarnessSession> = {}): ExternalHarnessSession {
  return { externalId, prompt: async () => 'completed', cancel: async () => {}, dispose: async () => {}, ...overrides };
}

async function load(
  adapter: ExternalHarness,
  path = directory,
  pushes?: Array<PushNotificationPayload>,
  rotation?: Parameters<typeof ExternalConversations.load>[0]['rotation'],
  distillCompaction?: Parameters<typeof ExternalConversations.load>[0]['distillCompaction'],
): Promise<ExternalConversations> {
  const service = await ExternalConversations.load({
    directory: path,
    rotation,
    distillCompaction,
    harnesses: () => [adapter],
    registerMcp: async () => ({ server: { name: 'pimote', url: 'http://localhost/mcp', headers: [] } }),
    notify: async (payload) => {
      pushes?.push(payload);
    },
  });
  services.push(service);
  return service;
}

function expectEvent<T extends PimoteEvent['type']>(slot: ExternalSlot, type: T): Promise<Extract<PimoteEvent, { type: T }>> {
  const observer = { clientId: 'event-probe' };
  return new Promise((resolve) => {
    slot.attach(observer, (event) => {
      if (isEvent(event, type)) {
        slot.detach(observer);
        resolve(event);
      }
      return true;
    });
  });
}

function isEvent<T extends PimoteEvent['type']>(event: PimoteEvent, type: T): event is Extract<PimoteEvent, { type: T }> {
  return event.type === type;
}

function collect(slot: ExternalSlot) {
  const observer = { clientId: 'collector' };
  const events: Array<PimoteEvent> = [];
  slot.attach(observer, (event) => {
    events.push(event);
    return true;
  });
  return { observer, events };
}

function transcript(slot: ExternalSlot) {
  return slot.sync().snapshot?.messages;
}

async function sendTurn(slot: ExternalSlot, text: string) {
  const settled = expectEvent(slot, 'agent_settled');
  await slot.prompt({ text });
  await settled;
}

describe('external session replacement', () => {
  const summary = 'The migration is complete. Check the logs.';

  it.each(['switch', 'compaction'] as const)('keeps the %s checkpoint through cold opens and a rejected first prompt, without duplicating it in the transcript', async (action) => {
    const prompts: Array<string> = [];
    let nextId = 0;
    const adapter = harness(async ({ externalId }) =>
      session({
        externalId: externalId ?? `new-${++nextId}`,
        async prompt(text) {
          prompts.push(text);
          if (prompts.length === 1) {
            throw new Error('Not connected');
          }
          return 'completed';
        },
      }),
    );
    const service = await load(adapter, directory, undefined, undefined, async () => ({ summary }));
    const slot = await service.create(folder, harnessId);
    if (action === 'switch') {
      const saved = service.getRecord(slot.id)!;
      await service.adoptSwitchedConversation({ ...saved, externalId: 'pending' }, { seedContext: summary });
    } else {
      const { events } = collect(slot);
      await slot.compact();
      expect(events.find(({ type }) => type === 'full_resync')).toMatchObject({ reason: 'compaction', state: { isCompacting: false } });
    }
    await service.shutdown();
    for (const text of ['Rejected', 'Continue', 'Next']) {
      const restarted = await load(adapter);
      const reopened = await restarted.reopen(slot.id);
      expect(restarted.getRecord(slot.id)?.externalId).toBe('new-2');
      await sendTurn(reopened, text);
      expect(
        transcript(reopened)
          ?.filter(({ role }) => role === 'user')
          .at(-1)?.content,
      ).toEqual([{ type: 'text', text }]);
      await restarted.shutdown();
    }
    const prefix = `<prior_conversation_checkpoint>\n${summary}\n</prior_conversation_checkpoint>\n\n`;
    expect(prompts).toEqual([`${prefix}Rejected`, `${prefix}Continue`, 'Next']);
  });

  it('resyncs a non-compacting snapshot immediately after native compaction, even with a separate summary event', async () => {
    const service = await load(
      harness(async ({ emit }) =>
        session({
          async compact() {
            emit({ type: 'compacted', summary });
            return {};
          },
        }),
      ),
    );
    const slot = await service.create(folder, harnessId);
    const { events } = collect(slot);
    const snapshots: Array<boolean> = [];
    slot.attach(
      { clientId: 'surface' },
      () => true,
      'tester',
      () => snapshots.push(slot.sync().state.isCompacting),
    );
    await slot.compact();
    expect(snapshots).toEqual([false]);
    expect(events.filter(({ type }) => type === 'full_resync')).toMatchObject([
      {
        reason: 'compaction',
        state: { isCompacting: false },
        messages: [{ role: 'compactionSummary', content: [{ text: summary }] }],
      },
    ]);
  });

  it.each(['open', 'save'] as const)('keeps the original runtime usable when fresh-session compaction fails during %s', async (failure) => {
    const attempts: Array<ExternalHarnessOpenOptions> = [];
    const prompted: Array<string> = [];
    const adapter = harness(async (options) => {
      attempts.push(options);
      const id = `backend-${attempts.length}`;
      if (attempts.length === 2 && failure === 'open') {
        options.onExit('Cannot start a replacement');
      }
      return session({
        externalId: id,
        async prompt() {
          prompted.push(id);
          return 'completed';
        },
      });
    });
    const service = await load(adapter, directory, undefined, undefined, async () => ({ summary }));
    const slot = await service.create(folder, harnessId);
    const { events } = collect(slot);
    const saved = join(temporary, 'saved-state');
    if (failure === 'save') {
      await rename(directory, saved);
      await writeFile(directory, 'Storage blocked');
    }
    await expect(slot.compact()).rejects.toThrow();
    if (failure === 'save') {
      await rm(directory);
      await rename(saved, directory);
    }
    expect(attempts.map(({ signal }) => signal.aborted)).toEqual([false, true]);
    expect(events.find(({ type }) => type === 'auto_compaction_end')).toMatchObject({ aborted: true });
    expect(service.getRecord(slot.id)).toMatchObject({ externalId: 'backend-1', messages: [] });
    expect(slot.sync().state.isCompacting).toBe(false);
    await sendTurn(slot, 'Still there?');
    expect(prompted).toEqual(['backend-1']);
    await slot.compact();
    attempts[0].onExit('Late exit of a superseded runtime');
    await sendTurn(slot, 'Still there?');
    expect(prompted).toEqual(['backend-1', 'backend-3']);
    expect(attempts.map(({ signal }) => signal.aborted)).toEqual([true, true, false]);
  });

  it('publishes neither a prepared replacement nor its metadata when saving the conversation binding fails', async () => {
    const attempts: Array<ExternalHarnessOpenOptions> = [];
    const adapter = harness(async (options) => {
      attempts.push(options);
      const id = options.externalId ?? `backend-${attempts.length}`;
      return session({ externalId: id, title: `Title of ${id}` });
    });
    const service = await load(adapter);
    const slot = await service.create(folder, harnessId);
    const source = service.getRecord(slot.id)!;
    const { events } = collect(slot);
    const pending = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    const switching = service.adoptSwitchedConversation(
      { ...source, externalId: 'pending' },
      {
        seedContext: summary,
        beforeCommit: async (record, target) => {
          expect(record.externalId).toBe('backend-2');
          expect(target.sync().state.conversationName).toBe('Title of backend-2');
          saving.resolve();
          await pending.promise;
        },
      },
    );
    await saving.promise;
    expect(service.getLive(slot.id)).toBe(slot);
    expect(service.getRecord(slot.id)).toEqual(source);
    await expect(slot.prompt({ text: 'Too early' })).rejects.toThrow();
    pending.reject(new Error('Could not save binding'));
    await expect(switching).rejects.toThrow('Could not save binding');
    expect(attempts.map(({ signal }) => signal.aborted)).toEqual([false, true]);
    expect(service.getLive(slot.id)).toBe(slot);
    const persisted = await load(adapter);
    expect(persisted.getRecord(slot.id)).toEqual(source);
    await sendTurn(slot, 'Continue here');
    expect(events.some(({ type }) => type === 'agent_settled')).toBe(true);
  });

  it('leaves no shadow external conversation after a failed first switch and retains the source if its removal is blocked', async () => {
    const adapter = harness(async () => session());
    const service = await load(adapter);
    const slot = await service.create(folder, harnessId);
    const record = service.getRecord(slot.id)!;
    const saved = join(temporary, 'saved-state');
    await rename(directory, saved);
    await writeFile(directory, 'Storage blocked');
    await expect(service.removeLocalRecord(slot.id)).rejects.toThrow();
    expect(service.getLive(slot.id)).toBe(slot);
    await rm(directory);
    await rename(saved, directory);
    await sendTurn(slot, 'Continue on the original harness');
    await service.removeLocalRecord(slot.id);
    await expect(
      service.adoptSwitchedConversation(record, {
        beforeCommit: async () => {
          throw new Error('Tree write failed');
        },
      }),
    ).rejects.toThrow('Tree write failed');
    expect(service.has(slot.id)).toBe(false);
    expect(service.getLive(slot.id)).toBeUndefined();
    expect((await load(adapter)).has(slot.id)).toBe(false);
  });

  it('keeps a committed binding reopenable if the new backend exits while the binding is being saved', async () => {
    const attempts: Array<ExternalHarnessOpenOptions> = [];
    const adapter = harness(async (options) => {
      attempts.push(options);
      return session({ externalId: options.externalId ?? `backend-${attempts.length}` });
    });
    const service = await load(adapter);
    const slot = await service.create(folder, harnessId);
    await service.adoptSwitchedConversation(service.getRecord(slot.id)!, {
      seedContext: summary,
      beforeCommit: async () => attempts[1].onExit('Connection lost'),
    });
    const reopened = await service.reopen(slot.id);
    expect(attempts.at(-1)?.externalId).toBe('backend-2');
    expect(service.getRecord(reopened.id)?.pendingSeedContext).toBe(summary);
  });
});

describe('external conversations', () => {
  it('uses the harness title as a durable fallback, never over a Pimote name', async () => {
    const title: HarnessTitleState = { current: 'Initial title' };
    const opened = Promise.withResolvers<ExternalHarnessOpenOptions['emit']>();
    const adapter = harness(async ({ emit }) => {
      opened.resolve(emit);
      return {
        ...session(),
        get title() {
          return title.current;
        },
      };
    });
    const service = await load(adapter);
    const source = await service.create(folder, harnessId);
    expect(source.sync().state.conversationName).toBe('Initial title');
    const emit = await opened.promise;
    title.current = 'Updated title';
    emit({ type: 'title_changed' });
    await expect.poll(() => source.summary().name).toBe('Updated title');
    title.current = null;
    emit({ type: 'title_changed' });
    await expect.poll(() => source.sync().state.conversationName).toBeUndefined();
    title.current = 'Persisted fallback';
    emit({ type: 'title_changed' });
    await expect.poll(() => source.summary().name).toBe('Persisted fallback');
    await service.shutdown();

    title.current = undefined;
    const reopened = await load(adapter);
    expect((await reopened.reopen(source.id)).summary().name).toBe('Persisted fallback');
    await reopened.rename(source.id, folder, 'Chosen name');
    await reopened.close(source.id);
    title.current = 'New harness title';
    expect((await reopened.reopen(source.id)).summary().name).toBe('Chosen name');
  });

  it('reports the harness model catalog and shares a confirmed change with observers', async () => {
    const light = { id: 'light', name: 'Light' };
    const full = { id: 'full', name: 'Full' };
    const models = [light, full];
    let current = light;
    const applying = Promise.withResolvers<void>();
    const service = await load(
      harness(async ({ emit }) =>
        session({
          models: {
            snapshot: () => ({ current, available: models }),
            async select(id) {
              await applying.promise;
              current = models.find((model) => model.id === id) ?? current;
              emit({ type: 'models_changed' });
            },
          },
          async prompt() {
            emit({ type: 'text', text: `Using ${current.name}` });
            return 'completed';
          },
        }),
      ),
    );
    const slot = await service.create(folder, harnessId);
    const provider = slot.harnessLabel;
    expect(slot.sync().state.model).toMatchObject(light);
    expect(slot.availableModels()).toEqual(models.map((model) => ({ provider, ...model })));
    await expect(slot.selectModel(provider, 'unknown')).rejects.toThrow('does not offer that model');

    const selection = slot.selectModel(provider, full.id);
    try {
      await expect(service.closeIdleConversationsAt([folder])).resolves.toEqual([folder]);
      await expect(slot.prompt({ text: 'Too early' })).rejects.toThrow('setting change');
    } finally {
      applying.resolve();
    }
    const first = expectEvent(slot, 'conversation_settings_changed');
    const second = expectEvent(slot, 'conversation_settings_changed');
    await expect(selection).resolves.toMatchObject(full);
    for (const event of await Promise.all([first, second])) {
      expect(event.model).toMatchObject(full);
    }
    const settled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: 'Which model?' });
    await settled;
    expect(transcript(slot)?.at(-1)?.content).toEqual([{ type: 'text', text: 'Using Full' }]);
  });

  it('restores explicit model and thinking choices after a cold open and skips choices no longer offered', async () => {
    const neon = { id: 'neon', name: 'Neon' };
    const carbon = { id: 'carbon', name: 'Carbon' };
    const high = { id: 'high', name: 'High' };
    const low = { id: 'low', name: 'Low' };
    const offerings = new Set([neon, carbon]);
    const adapter = harness(async () => {
      const current = { model: neon, thinking: high };
      return session({
        models: {
          snapshot: () => ({ current: current.model, available: [...offerings] }),
          async select(id) {
            const model = [...offerings].find((option) => option.id === id);
            if (!model) {
              throw new Error('Model is unavailable');
            }
            current.model = model;
            current.thinking = high;
          },
        },
        thinking: {
          snapshot: () => ({ current: current.thinking, available: current.model === carbon ? [high, low] : [high] }),
          async select(id) {
            if (current.model !== carbon || id !== low.id) {
              throw new Error('Thinking level is unavailable');
            }
            current.thinking = low;
          },
        },
      });
    });
    const service = await load(adapter);
    await expect(service.create(folder, harnessId, { modelId: 'retired', thinkingLevel: low.id })).rejects.toThrow(/retired/);
    const initial = await service.create(folder, harnessId, { modelId: carbon.id, thinkingLevel: low.id });
    expect(initial.sync().state).toMatchObject({ model: carbon, thinkingLevel: low.id });
    const created = await service.create(folder, harnessId);
    await created.selectModel(created.harnessLabel, carbon.id);
    await created.selectThinkingLevel(low.id);
    await service.shutdown();

    const restarted = await load(adapter);
    const reopened = await restarted.reopen(created.id);
    expect(reopened.sync().state).toMatchObject({ model: carbon, thinkingLevel: low.id });
    await restarted.close(reopened.id);
    offerings.delete(carbon);
    const fallback = await restarted.reopen(created.id);
    expect(fallback.sync().state).toMatchObject({ model: neon, thinkingLevel: high.id });
  });

  it('projects negotiated thinking levels and sends prompt images through the adapter seam', async () => {
    const light = { id: 'low', name: 'Low' };
    const deep = { id: 'high', name: 'High' };
    let current = light;
    const service = await load(
      harness(async ({ emit }) =>
        session({
          acceptsImages: true,
          readsFolderInstructions: true,
          acceptsFileReferences: true,
          thinking: {
            snapshot: () => ({ current, available: [light, deep] }),
            async select(id) {
              current = id === deep.id ? deep : light;
            },
          },
          async prompt(text, images) {
            emit({ type: 'context_usage', used: 20, size: 100 });
            emit({ type: 'text', text: `${text}:${images?.map(({ mimeType, data }) => `${mimeType}:${data}`).join(',')}` });
            return 'completed';
          },
        }),
      ),
    );
    const slot = await service.create(folder, harnessId);
    expect(slot.sync().state).toMatchObject({
      features: expect.arrayContaining(['imageInput', 'thinkingLevel', 'folderInstructions', 'fileReferences']),
      availableThinkingLevels: ['low', 'high'],
    });
    expect(slot.sync().state.features).not.toContain('modelSelection');
    await expect(slot.selectThinkingLevel('unknown')).rejects.toThrow('does not offer that thinking level');
    const changed = expectEvent(slot, 'conversation_settings_changed');
    await expect(slot.selectThinkingLevel('high')).resolves.toBe('high');
    expect(await changed).toMatchObject({ thinkingLevel: 'high' });

    const settled = expectEvent(slot, 'agent_settled');
    const usage = expectEvent(slot, 'conversation_context_usage');
    await slot.prompt({ text: '', images: ['data:image/png;base64,YQ=='] });
    expect(await usage).toMatchObject({ contextUsage: { percent: 20, contextWindow: 100 }, features: expect.arrayContaining(['contextUsage']) });
    await settled;
    expect(slot.sync().state.contextUsage).toEqual({ percent: 20, contextWindow: 100 });
    expect(slot.sync().state.features).not.toContain('usage');
    const [user, answer] = transcript(slot) ?? [];
    expect(user?.content).toEqual([{ type: 'image', image: { url: expect.stringMatching(/^\/i\/[a-f0-9]{64}$/), mimeType: 'image/png' } }]);
    expect(answer?.content).toEqual([{ type: 'text', text: ':image/png:YQ==' }]);
  });

  it('advertises harness slash prompts and replays command changes without switching to native dispatch', async () => {
    const plan = { name: 'plan', description: 'Make a plan', argumentHint: 'Task' };
    const commands = [plan];
    const opened = Promise.withResolvers<ExternalHarnessOpenOptions['emit']>();
    const service = await load(
      harness(async ({ emit }) => {
        opened.resolve(emit);
        return {
          ...session(),
          promptCommands: commands,
          async prompt(text) {
            emit({ type: 'text', text: `Received: ${text}` });
            return 'completed';
          },
        };
      }),
    );
    const slot = await service.create(folder, harnessId);
    const { state, cursor, replayId } = slot.sync();
    expect(state.promptCommands).toEqual([plan]);
    expect(state.features).toContain('promptCommands');
    expect(state.features).not.toContain('commands');

    const update = expectEvent(slot, 'conversation_prompt_commands');
    commands.length = 0;
    const emit = await opened.promise;
    emit({ type: 'commands_changed' });
    const event = await update;
    expect(event.promptCommands).toEqual([]);
    expect(event.features).not.toContain('promptCommands');
    expect(slot.sync(cursor, replayId).events).toContainEqual(event);
    expect(slot.sync().state.promptCommands).toEqual([]);

    const settled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: '/new treat this as a prompt' });
    await settled;
    expect(transcript(slot)?.at(-1)?.content).toEqual([{ type: 'text', text: 'Received: /new treat this as a prompt' }]);
  });

  it('adds each reported turn once and restores token totals without a price on cold reopen', async () => {
    const adapter = harness(async ({ emit }) =>
      session({
        async prompt(text) {
          emit({ type: 'context_usage', used: 112, size: 1024 });
          if (text === 'first') {
            emit({ type: 'turn_usage', tokens: { input: 20, output: 3, total: 27, cacheRead: 4, reasoning: 2 } });
          }
          if (text === 'second') {
            emit({ type: 'turn_usage', tokens: { input: 10, output: 3, total: 19, cacheRead: 6 } });
          }
          emit({ type: 'tool', id: 'lookup', title: 'Look up fixture', status: 'completed' });
          emit({ type: 'text', text: `Done: ${text}` });
          return 'completed';
        },
      }),
    );
    const service = await load(adapter);
    const slot = await service.create(folder, harnessId);
    expect(slot.sync().state.features).not.toContain('usage');
    const send = async (text: string) => {
      const settled = expectEvent(slot, 'agent_settled');
      await slot.prompt({ text });
      await settled;
    };
    const announced = expectEvent(slot, 'conversation_settings_changed');
    await send('first');
    expect((await announced).features).toContain('usage');
    await send('second');
    await send('no usage');
    const expected = { input: 30, output: 6, total: 46, cacheRead: 10 };
    expect(slot.meta().tokenUsage).toEqual(expected);
    expect(slot.meta().contextUsage?.contextWindow).toBe(1024);
    expect(slot.meta().lifetimeCostUsd).toBeUndefined();
    await service.shutdown();

    const restarted = await load(adapter);
    const reopened = await restarted.reopen(slot.id);
    expect(reopened.sync().state.features).toContain('usage');
    expect(reopened.sync().state.tokenUsage).toEqual(expected);
    expect(reopened.meta().lifetimeCostUsd).toBeUndefined();
    const metered = transcript(reopened)?.flatMap((message) => (message.turnTokenUsage ? [{ reply: message.content[0]?.text, total: message.turnTokenUsage.total }] : []));
    expect(metered).toEqual([
      { reply: 'Done: first', total: 27 },
      { reply: 'Done: second', total: 19 },
    ]);
  });

  it('replaces cumulative session cost estimates across turns and restores them without adding them again', async () => {
    const adapter = harness(async ({ emit }) =>
      session({
        async prompt(text) {
          emit({ type: 'turn_usage', tokens: { input: 6, output: 1, total: 7 }, lifetimeCostUsd: Number(text) });
          emit({ type: 'text', text: 'Done' });
          return 'completed';
        },
      }),
    );
    const service = await load(adapter);
    const slot = await service.create(folder, harnessId);
    for (const cost of [0.02, 0.05, Number.NaN, -1]) {
      const settled = expectEvent(slot, 'agent_settled');
      await slot.prompt({ text: String(cost) });
      expect((await settled).meta?.lifetimeCostUsd).toBe(cost === 0.02 ? cost : 0.05);
    }
    await service.shutdown();
    const restored = await (await load(adapter)).reopen(slot.id);
    expect(restored.meta()).toMatchObject({ lifetimeCostUsd: 0.05, tokenUsage: { total: 28 } });
  });

  it('shows a reported refusal in the normal transcript without inventing an answer', async () => {
    const service = await load(harness(async () => session({ prompt: async () => ({ failure: 'refused' }) })));
    const slot = await service.create(folder, harnessId);
    const ended = expectEvent(slot, 'agent_end');
    const settled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: 'Fixture prompt' });
    expect(await ended).toMatchObject({ error: 'The harness declined this prompt.' });
    await settled;
    expect(transcript(slot)?.at(-1)).toMatchObject({ role: 'assistant', errorMessage: 'The harness declined this prompt.' });
  });

  it('does not send image input to a harness that did not advertise it', async () => {
    const service = await load(harness(async () => session()));
    const slot = await service.create(folder, harnessId);
    expect(slot.sync().state.features).not.toContain('imageInput');
    expect(slot.sync().state.features).not.toContain('folderInstructions');
    expect(slot.sync().state.features).not.toContain('fileReferences');
    await expect(slot.completeFileRefs('@')).rejects.toThrow('does not offer file references');
    await expect(slot.prompt({ text: 'Describe this.', images: ['data:image/png;base64,YQ=='] })).rejects.toThrow('does not accept image prompts');
    expect(transcript(slot)).toEqual([]);
  });

  it('keeps passage anchors in the transcript but out of external prompts and staged context', async () => {
    const calls: Array<string> = [];
    const service = await load(
      harness(async () =>
        session({
          acceptsPromptContext: true,
          async prompt(text, _images, context) {
            calls.push(...(context ?? []).map((post) => post.text), text);
            return 'completed';
          },
        }),
      ),
    );
    const slot = await service.create(folder, harnessId);
    const observer = { clientId: 'mira' };
    slot.attach(observer, () => true);
    const passage = { conversationId: 'private', message: 'entry:1', block: 'b', start: 0, end: 6, excerpt: 'Quoted' };
    const quote = encodeReply([{ ref: 'p', source: 'p', title: 'Title', body: '', passage }], '');
    await slot.stageContext({ text: quote }, observer, 'Mira');
    const settled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: quote });
    await settled;
    const projected = '<quote>\n  <excerpt>Quoted</excerpt>\n</quote>';
    expect(calls).toEqual([projected, projected]);
    expect(
      transcript(slot)
        ?.filter(({ role }) => role === 'user')
        .map(({ content }) => content[0]?.text),
    ).toEqual([quote, quote]);
  });

  it('keeps attributed staged context across reopen and sends it once, without changing slash commands', async () => {
    const calls: Array<{ text: string; context: ReadonlyArray<ExternalPromptContext> | undefined }> = [];
    const adapter = harness(async ({ emit }) =>
      session({
        acceptsPromptContext: true,
        acceptsImages: true,
        async prompt(text, _images, context) {
          calls.push({ text, context });
          emit({ type: 'text', text: `Answer: ${text}` });
          return 'completed';
        },
      }),
    );
    const service = await load(adapter);
    const slot = await service.create(folder, harnessId);
    const mira = { clientId: 'mira' };
    const ivo = { clientId: 'ivo' };
    slot.attach(mira, () => true);
    slot.attach(ivo, () => true);
    expect(slot.sync().state.features).toContain('stageContext');
    await slot.stageContext({ text: 'Mira note', images: ['data:image/png;base64,YQ=='] }, mira, 'Mira');
    await slot.stageContext({ text: 'Ivo note' }, ivo, 'Ivo');
    await expect(slot.stageContext({ text: '/compact' }, ivo, 'Ivo')).rejects.toThrow('cannot be staged');
    expect(slot.sync().state.isStreaming).toBe(false);
    expect(calls).toEqual([]);
    await service.shutdown();

    const restarted = await load(adapter);
    const reopened = await restarted.reopen(slot.id);
    const send = async (text: string) => {
      const settled = expectEvent(reopened, 'agent_settled');
      await reopened.prompt({ text });
      await settled;
    };
    await send('/compact');
    await send('Use the notes');
    await send('Ordinary reply');
    expect(calls).toEqual([
      { text: '/compact', context: undefined },
      {
        text: 'Use the notes',
        context: [
          { username: 'Mira', text: 'Mira note', images: [expect.objectContaining({ mimeType: 'image/png', data: 'YQ==' })] },
          { username: 'Ivo', text: 'Ivo note' },
        ],
      },
      { text: 'Ordinary reply', context: undefined },
    ]);
    expect(
      transcript(reopened)
        ?.filter(({ role }) => role === 'user')
        .map(({ content }) => content[0]?.text),
    ).toEqual(['Mira note', 'Ivo note', '/compact', 'Use the notes', 'Ordinary reply']);
  });

  it('keeps a guest wake during a running turn as a single attributed next turn', async () => {
    const first = Promise.withResolvers<void>();
    const prompts: Array<{ text: string; context?: ReadonlyArray<ExternalPromptContext> }> = [];
    const service = await load(
      harness(async () =>
        session({
          acceptsPromptContext: true,
          prompt: async (text, _images, context) => {
            prompts.push({ text, context });
            if (prompts.length === 1) {
              await first.promise;
            }
            return 'completed';
          },
        }),
      ),
    );
    const slot = await service.create(folder, harnessId);
    const { observer } = collect(slot);
    const guest = { kind: 'agent' as const, id: 'review', handle: 'reviewer', name: 'Reviewer' };
    const settled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: 'First task.' });
    await slot.appendContext('Check the contrast.', guest, 'context', false);
    await slot.appendContext('@coding adjust it.', guest, 'wake', true);
    await slot.appendContext('@coding adjust it.', guest, 'wake', true);
    expect(prompts).toHaveLength(1);
    first.resolve();
    await settled;
    const finished = expectEvent(slot, 'agent_settled');
    await slot.runKickoff(observer);
    await finished;
    expect(prompts[1].text).toContain('From @reviewer:');
    expect(prompts[1].context).toMatchObject([{ username: 'reviewer', text: 'Check the contrast.' }]);
    expect(
      slot
        .messages()
        .filter((row) => row.author)
        .map((row) => row.submissionId),
    ).toEqual(['context', 'wake']);
    expect(service.getRecord(slot.id)?.stagedContext).toBeUndefined();
  });

  it('shares an attributed kickoff, keeps it held on reopen, and starts one turn without echoing the posted messages', async () => {
    const calls: Array<{ text: string; context: ReadonlyArray<ExternalPromptContext> | undefined }> = [];
    const adapter = harness(async ({ emit }) =>
      session({
        acceptsPromptContext: true,
        async prompt(text, _images, context) {
          calls.push({ text, context });
          emit({ type: 'text', text: `Answer: ${text}` });
          return 'completed';
        },
      }),
    );
    const service = await load(adapter);
    const slot = await service.create(folder, harnessId);
    const mira = { clientId: 'mira' };
    const ivo = { clientId: 'ivo' };
    slot.attach(mira, () => true, 'Mira');
    slot.attach(ivo, () => true, 'Ivo');
    expect(slot.sync().snapshot?.chat?.participants).toEqual(['Ivo', 'Mira']);
    expect(slot.sync().state.features).toContain('sharedChat');
    expect(slot.sync().state.features).not.toContain('promptWhileRunning');
    await expect(slot.submitChat({ text: 'Read our notes' }, mira, 'Mira')).resolves.toBe('queued');
    slot.holdKickoff(true);
    await slot.stageContext({ text: 'Note from Ivo' }, ivo, 'Ivo');
    expect(slot.sync().snapshot?.chat?.kickoff?.held).toBe(true);
    expect(calls).toEqual([]);
    const ownCommand = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: '/compact' });
    await ownCommand;
    expect(calls).toEqual([{ text: '/compact', context: undefined }]);
    expect(slot.sync().snapshot?.chat?.kickoff?.held).toBe(true);
    await service.shutdown();

    const dispatched: Array<ReadonlyArray<string>> = [];
    const restarted = await load(adapter, directory, undefined, {
      async dispatch(_id, users) {
        dispatched.push(users);
      },
    });
    const reopened = await restarted.reopen(slot.id);
    expect(dispatched).toEqual([]);
    expect(reopened.sync().snapshot?.chat?.kickoff?.held).toBe(true);
    expect(calls).toHaveLength(1);
    reopened.attach(ivo, () => true, 'Ivo');
    const settled = expectEvent(reopened, 'agent_settled');
    await reopened.runKickoff(ivo);
    await settled;
    expect(dispatched.map((users) => [...users].sort())).toEqual([['Ivo', 'Mira']]);
    expect(reopened.sync().snapshot?.chat?.kickoff).toBeUndefined();
    expect(calls).toEqual([
      { text: '/compact', context: undefined },
      { text: 'Read our notes', context: [{ username: 'Ivo', text: 'Note from Ivo' }] },
    ]);
    expect(
      transcript(reopened)
        ?.filter(({ role }) => role === 'user')
        .map(({ content }) => content[0]?.text),
    ).toEqual(['Read our notes', 'Note from Ivo', '/compact']);
  });

  it('shares recallable follow-ups across observers and runs them in order after the active turn', async () => {
    const firstTurn = Promise.withResolvers<void>();
    const pushes: Array<PushNotificationPayload> = [];
    const service = await load(
      harness(async ({ emit }) =>
        session({
          async prompt(text) {
            if (text === 'first') {
              await firstTurn.promise;
            }
            emit({ type: 'text', text: `Answered: ${text}` });
            return 'completed';
          },
        }),
      ),
      directory,
      pushes,
    );
    const slot = await service.create(folder, harnessId);
    const alice = { clientId: 'alice' };
    const bob = { clientId: 'bob' };
    const events: Array<PimoteEvent> = [];
    slot.attach(alice, () => true);
    slot.attach(bob, (event) => {
      events.push(event);
      return true;
    });
    try {
      await slot.prompt({ text: 'first' });
      await expect(slot.followUp({ text: 'second' }, alice, 'alice')).resolves.toBe('queued');
      await expect(slot.followUp({ text: 'recall me' }, bob, 'bob')).resolves.toBe('queued');
      await expect(slot.followUp({ text: 'third' }, alice, 'alice')).resolves.toBe('queued');
      const pending = slot.sync().snapshot?.chat?.pending;
      expect(pending?.map(({ message }) => message)).toEqual(['second', 'recall me', 'third']);
      const recalled = pending?.find(({ message }) => message === 'recall me');
      expect(recalled).toBeDefined();
      expect(() => slot.recallFollowUp(recalled?.submissionId ?? '', 'alice')).toThrow();
      slot.recallFollowUp(recalled?.submissionId ?? '', 'bob');
      const latest = events.filter((event) => event.type === 'conversation_chat').at(-1);
      expect(latest?.chat.pending.map(({ message }) => message)).toEqual(['second', 'third']);
      expect(transcript(slot)?.map(({ role }) => role)).toEqual(['user']);
    } finally {
      firstTurn.resolve();
    }
    await expect
      .poll(() => transcript(slot)?.map(({ content }) => content[0]?.text))
      .toEqual(['first', 'Answered: first', 'second', 'Answered: second', 'third', 'Answered: third']);
    expect(slot.sync().snapshot?.chat?.pending).toEqual([]);
    expect(pushes).toEqual([expect.objectContaining({ reason: 'idle', lastAgentMessage: 'Answered: third' })]);
  });

  it('recovers text and attachments for the right observers without sending follow-ups after Stop', async () => {
    const active = Promise.withResolvers<'cancelled'>();
    const calls: Array<string> = [];
    const pushes: Array<PushNotificationPayload> = [];
    const service = await load(
      harness(async () =>
        session({
          acceptsImages: true,
          async prompt(text) {
            calls.push(text);
            return active.promise;
          },
          async cancel() {
            active.resolve('cancelled');
          },
        }),
      ),
      directory,
      pushes,
    );
    const slot = await service.create(folder, harnessId);
    const alice = { clientId: 'alice' };
    const bob = { clientId: 'bob' };
    slot.attach(alice, () => true);
    slot.attach(bob, () => true);
    try {
      await slot.prompt({ text: 'first' });
      await slot.followUp({ text: 'Alice draft' }, alice, 'alice');
      await slot.followUp({ text: '', images: ['data:image/png;base64,YQ=='] }, bob, 'bob');
      slot.detach(bob);
      const settled = expectEvent(slot, 'agent_settled');
      expect(await slot.cancel(alice)).toMatchObject({ drafts: { steering: [], followUp: ['Alice draft'] } });
      await settled;
      const restored: Array<PimoteEvent> = [];
      const reconnected = { clientId: 'bob' };
      slot.attach(reconnected, (event) => {
        restored.push(event);
        return true;
      });
      slot.restoreFollowUpDraft(reconnected);
      expect(restored).toContainEqual(expect.objectContaining({ type: 'queued_drafts_restored', followUp: [], images: [expect.stringMatching(/^\/i\//)] }));
      expect(slot.sync().snapshot?.chat?.pending).toEqual([]);
      expect(calls).toEqual(['first']);
      expect(pushes).not.toContainEqual(expect.objectContaining({ reason: 'idle' }));
    } finally {
      active.resolve('cancelled');
    }
  });

  it('sends interaction notifications for pending questions', async () => {
    const pushes: Array<PushNotificationPayload> = [];
    const service = await load(
      harness(async ({ askQuestion }) =>
        session({
          async prompt() {
            await askQuestion?.({ title: 'Pick a mode', options: ['Fast', 'Thorough'] });
            return 'completed';
          },
        }),
      ),
      directory,
      pushes,
    );
    const slot = await service.create(folder, harnessId);
    const awaiting = expectEvent(slot, 'extension_ui_request');
    const settled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: 'Run checks' });
    const request = await awaiting;
    try {
      expect(pushes).toEqual([
        expect.objectContaining({
          reason: 'interaction',
          conversationId: slot.id,
          interaction: { method: 'select', title: 'Pick a mode', options: ['Fast', 'Thorough'] },
        }),
      ]);
    } finally {
      slot.answer(request.requestId, 'Fast');
    }
    await settled;
  });

  it('forks at an idle assistant tip, preserves the source, and reopens the durable copy', async () => {
    const forkId = 'harness/fork:2';
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    const opened = new Set<string | undefined>();
    const adapter = harness(async ({ externalId: requested, emit }) => {
      opened.add(requested);
      return session({
        externalId: requested ?? externalId,
        async prompt(text) {
          if (text !== 'no answer') {
            emit({ type: 'text', text: `Answered: ${text}` });
          }
          return 'completed';
        },
        forkConversation: () => {
          entered.resolve();
          return release.promise;
        },
      });
    });
    const service = await load(adapter);
    const source = await service.create(folder, harnessId);
    const send = async (text: string) => {
      const done = expectEvent(source, 'agent_settled');
      await source.prompt({ text });
      await done;
    };
    expect(source.sync().state.features).toContain('forkConversation');
    await send('first');
    const first = transcript(source)?.at(-1)?.entryId;
    await send('second');
    const beforeFork = transcript(source);
    const tip = beforeFork?.at(-1)?.entryId;
    expect(first).toBeTruthy();
    expect(tip).toBeTruthy();
    await expect(service.forkConversation(source.id, first ?? '')).rejects.toThrow('final assistant message');
    const copying = service.forkConversation(source.id, tip ?? '');
    await entered.promise;
    try {
      await expect(service.closeIdleConversationsAt([folder])).resolves.toEqual([folder]);
      await expect(source.prompt({ text: 'Too early' })).rejects.toThrow('fork');
    } finally {
      release.resolve(forkId);
    }
    const copied = await copying;
    expect(copied.conversationId).not.toBe(source.id);
    expect(copied.workspacePath).toBe(folder);
    expect(transcript(source)).toEqual(beforeFork);
    await send('no answer');
    await expect(service.forkConversation(source.id, tip ?? '')).rejects.toThrow('final assistant message');

    await service.shutdown();
    const restarted = await load(adapter);
    const reopened = await restarted.reopen(copied.conversationId);
    expect(opened.has(forkId)).toBe(true);
    expect(transcript(reopened)).toEqual(beforeFork);
    expect((await restarted.reopen(source.id)).id).toBe(source.id);
  });

  it('keeps the source and does not persist a fork if the harness returns the source ID', async () => {
    const adapter = harness(async ({ emit }) =>
      session({
        async prompt() {
          emit({ type: 'text', text: 'Ready' });
          return 'completed';
        },
        forkConversation: async () => externalId,
      }),
    );
    const service = await load(adapter);
    const source = await service.create(folder, harnessId);
    const done = expectEvent(source, 'agent_settled');
    await source.prompt({ text: 'Answer' });
    await done;
    const tip = transcript(source)?.at(-1)?.entryId;
    await expect(service.forkConversation(source.id, tip ?? '')).rejects.toThrow('distinct fork ID');
    expect(service.summaries().map(({ id }) => id)).toEqual([source.id]);
  });

  it('forks from an earlier assistant message cursor and slices the saved display transcript', async () => {
    const requestedCursors: Array<string | undefined> = [];
    let turn = 0;
    const service = await load(
      harness(async ({ emit, externalId: requested }) =>
        session({
          externalId: requested ?? externalId,
          acceptsForkCursor: true,
          async prompt(text) {
            turn++;
            emit({ type: 'fork_cursor', cursor: `cursor-${turn}` });
            emit({ type: 'text', text: `reply:${text}` });
            return 'completed';
          },
          async forkConversation(cursor) {
            requestedCursors.push(cursor);
            return `fork-${cursor ?? 'tip'}`;
          },
        }),
      ),
    );
    const source = await service.create(folder, harnessId);
    const settled1 = expectEvent(source, 'agent_settled');
    await source.prompt({ text: 'one' });
    await settled1;
    const settled2 = expectEvent(source, 'agent_settled');
    await source.prompt({ text: 'two' });
    await settled2;

    const messages = transcript(source);
    const firstAssistant = messages.find((m) => m.role === 'assistant');
    expect(firstAssistant?.canFork).toBe(true);
    const forked = await service.forkConversation(source.id, firstAssistant?.entryId ?? '');
    expect(requestedCursors).toEqual(['cursor-1']);
    const openedFork = await service.reopen(forked.conversationId);
    expect(transcript(openedFork).map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(transcript(openedFork)[1]?.content).toEqual([{ type: 'text', text: 'reply:one' }]);
  });

  it('syncs rename and permanent delete to harnesses that advertise them', async () => {
    const renamed: Array<{ cwd: string; externalId: string; title: string }> = [];
    const deleted: Array<{ cwd: string; externalId: string }> = [];
    const customHarness: ExternalHarness = {
      id: harnessId,
      label: 'Test Harness',
      open: async () => session(),
      async renameConversation(options) {
        renamed.push(options);
      },
      async deleteConversation(options) {
        deleted.push(options);
      },
    };
    const service = await load(customHarness);
    const slot = await service.create(folder, harnessId);
    expect(slot.sync().state.features).toContain('delete');
    expect(await service.rename(slot.id, folder, 'Pinned title')).toBe(true);
    expect(renamed).toEqual([{ cwd: folder, externalId, title: 'Pinned title' }]);
    await service.close(slot.id);
    expect(service.list(folder, false)[0]?.features).toContain('delete');
    expect(await service.deleteConversation(slot.id, folder)).toBe(true);
    expect(deleted).toEqual([{ cwd: folder, externalId }]);
    expect(service.has(slot.id)).toBe(false);
    expect(service.list(folder, true)).toEqual([]);
  });

  it('reopens the same conversation without duplicating streamed display history', async () => {
    const opened: Array<string | undefined> = [];
    const prompts: Array<string> = [];
    const adapter = harness(async (options) => {
      opened.push(options.externalId);
      if (options.externalId) {
        options.emit({ type: 'text', text: 'Provider history replay' });
      }
      return session({
        async prompt(text) {
          prompts.push(text);
          options.emit({ type: 'text', text: 'Editing' });
          options.emit({ type: 'tool', id: 'call', title: 'Edit files', status: 'in_progress' });
          options.emit({ type: 'tool', id: 'call', status: 'in_progress', output: 'Wrote', diff: [{ path: 'doc.txt', oldText: 'old', newText: 'new' }] });
          options.emit({ type: 'tool', id: 'call', status: 'completed', output: 'Wrote doc.txt' });
          options.emit({ type: 'text', text: 'Finished' });
          return 'completed';
        },
      });
    });
    const service = await load(adapter);
    const slot = await service.create(folder, harnessId);
    const before = slot.sync();
    const { events } = collect(slot);
    const settled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: 'Update the file', clientMessageId: 'draft-1', username: 'Ada' });
    await settled;
    expect(events.find((event) => event.type === 'message_end' && event.message.role === 'user')).toMatchObject({ clientMessageId: 'draft-1', message: { username: 'Ada' } });
    expect(events.find((event) => event.type === 'tool_execution_update')).toMatchObject({ content: expect.stringContaining('+ new') });
    const toolResult = events.find((event) => event.type === 'tool_execution_end');
    expect(toolResult?.result).toContain('- old');
    expect(toolResult?.result).toContain('Wrote doc.txt');
    const replay = slot.sync(before.cursor, before.replayId);
    expect(replay.events?.map((event) => event.type)).toContain('agent_settled');
    const saved = transcript(slot);
    expect(saved?.filter((row) => row.role === 'user')).toHaveLength(1);
    expect(saved?.filter((row) => row.role === 'toolResult')).toHaveLength(1);
    await service.shutdown();

    const restored = await load(adapter);
    expect(restored.list(folder, false)).toEqual([expect.objectContaining({ id: slot.id, harnessId, harnessLabel: 'Test Harness', liveStatus: null })]);
    const reopened = await restored.reopen(slot.id);
    expect(restored.summaries()).toEqual([expect.objectContaining({ id: slot.id, cwd: folder, harnessId, liveStatus: 'idle' })]);
    expect(opened).toEqual([undefined, externalId]);
    expect(prompts).toEqual(['Update the file']);
    expect(reopened.sync(before.cursor, before.replayId).snapshot?.messages).toEqual(saved);
  });

  it('streams external thinking apart from reply text and saves both on reopen', async () => {
    const streamed = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const adapter = harness(async ({ emit }) =>
      session({
        async prompt() {
          emit({ type: 'thinking', text: 'Compare ' });
          emit({ type: 'thinking', text: 'options.' });
          emit({ type: 'text', text: 'Choose blue.' });
          streamed.resolve();
          await finish.promise;
          return 'completed';
        },
      }),
    );
    const service = await load(adapter);
    const slot = await service.create(folder, harnessId);
    const { events } = collect(slot);
    const settled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: 'Which color?' });
    await streamed.promise;
    try {
      expect(events).toContainEqual(expect.objectContaining({ type: 'message_update', subtype: 'delta', content: { type: 'thinking', text: 'options.' } }));
      expect(slot.sync().snapshot?.streamingMessage?.content).toEqual([
        { type: 'thinking', text: 'Compare options.' },
        { type: 'text', text: 'Choose blue.', streaming: true },
      ]);
    } finally {
      finish.resolve();
    }
    await settled;
    await service.shutdown();

    const reopened = await (await load(adapter)).reopen(slot.id);
    expect(transcript(reopened)?.at(-1)?.content).toEqual([
      { type: 'thinking', text: 'Compare options.' },
      { type: 'text', text: 'Choose blue.' },
    ]);
  });

  it('shares questions across observers and keeps them alive when all observers detach', async () => {
    const decision = Promise.withResolvers<string | undefined>();
    const service = await load(
      harness(async ({ emit, askQuestion }) =>
        session({
          async prompt() {
            emit({ type: 'tool', id: 'question-tool', status: 'in_progress', title: 'Edit doc.txt' });
            emit({ type: 'text', text: 'Waiting for choice' });
            decision.resolve(await askQuestion?.({ title: 'Choose target', options: ['Primary', 'Backup'] }));
            emit({ type: 'tool', id: 'question-tool', status: 'completed' });
            return 'completed';
          },
        }),
      ),
    );
    const slot = await service.create(folder, harnessId);
    const a = collect(slot);
    const b = collect(slot);
    const requested = expectEvent(slot, 'extension_ui_request');
    await slot.prompt({ text: 'Edit the file' });
    const request = await requested;
    expect(request).toMatchObject({ title: 'Choose target', options: ['Primary', 'Backup'] });
    expect(a.events).toContainEqual(request);
    expect(b.events).toContainEqual(request);
    service.detach(a.observer);
    slot.detach(b.observer);
    expect(slot.isAttached(a.observer)).toBe(false);
    const reattached = await service.reopen(slot.id);
    expect(reattached).toBe(slot);
    expect([...reattached.pendingDialogs()]).toEqual([request]);
    const snapshot = reattached.sync().snapshot;
    expect(snapshot?.streamingMessage?.content).toEqual([expect.objectContaining({ text: 'Waiting for choice' })]);
    const toolCall = snapshot?.messages.flatMap(({ content }) => content).find((block) => block.type === 'tool_call');
    expect(toolCall).toMatchObject({ toolName: 'Edit doc.txt' });
    expect(snapshot?.runningToolCallIds).toContain(toolCall?.toolCallId);
    const c = collect(slot);
    const settled = expectEvent(slot, 'agent_settled');
    slot.answer(request.requestId, true);
    expect([...slot.pendingDialogs()]).toEqual([request]);
    slot.answer(request.requestId, 'Primary');
    slot.answer(request.requestId, 'Backup');
    expect(await decision.promise).toBe('Primary');
    await settled;
    expect(c.events.filter((event) => event.type === 'extension_ui_resolved')).toEqual([{ type: 'extension_ui_resolved', conversationId: slot.id, requestId: request.requestId }]);
    expect([...slot.pendingDialogs()]).toEqual([]);
  });

  it('dismisses only the aborted requests, rejects unlisted choices, and clears outstanding dialogs on turn settlement', async () => {
    const question = new AbortController();
    const options = ['Blue', 'Green'];
    const answers: Array<Promise<string | undefined>> = [];
    const ready = Promise.withResolvers<void>();
    const pushes: Array<PushNotificationPayload> = [];
    const service = await load(
      harness(async ({ askQuestion }) =>
        session({
          async prompt() {
            if (!askQuestion) {
              throw new Error('Questions unavailable');
            }
            answers.push(
              askQuestion({ title: 'Which file?', options: ['README.md', 'LICENSE'], signal: question.signal }),
              askQuestion({ title: 'Colour?', options }),
              askQuestion({ title: 'Size?', options: ['S', 'M', 'L'] }),
            );
            ready.resolve();
            await answers[1];
            return 'completed';
          },
        }),
      ),
      directory,
      pushes,
    );
    const slot = await service.create(folder, harnessId);
    const { events } = collect(slot);
    const settled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: 'Configure the project' });
    await ready.promise;
    const [file, colour, size] = [...slot.pendingDialogs()];
    expect(pushes).toContainEqual(expect.objectContaining({ reason: 'interaction', interaction: { method: 'select', title: 'Colour?', options: ['Blue', 'Green'] } }));
    question.abort();
    slot.answer(file.requestId, 'README.md');
    expect([...slot.pendingDialogs()]).toEqual([colour, size]);
    options.push('Orange');
    slot.answer(colour.requestId, 'Orange');
    expect([...slot.pendingDialogs()]).toEqual([colour, size]);
    slot.answer(colour.requestId, 'Green');
    await settled;
    slot.answer(size.requestId, 'L');
    expect(await Promise.all(answers)).toEqual([undefined, 'Green', undefined]);
    expect([...slot.pendingDialogs()]).toEqual([]);
    const resolved = events.filter((event) => event.type === 'extension_ui_resolved');
    expect(resolved.map((event) => event.requestId)).toEqual([file.requestId, colour.requestId, size.requestId]);
  });

  it('does not publish or push pre-aborted or malformed dialog requests', async () => {
    const answers: Array<Promise<string | undefined>> = [];
    const pushes: Array<PushNotificationPayload> = [];
    const service = await load(
      harness(async ({ askQuestion }) =>
        session({
          async prompt() {
            if (!askQuestion) {
              throw new Error('Questions unavailable');
            }
            const signal = AbortSignal.abort();
            answers.push(
              askQuestion({ title: 'Which file?', options: ['README.md'], signal }),
              askQuestion({ title: '  ', options: ['README.md'] }),
              askQuestion({ title: 'Which file?', options: [] }),
              askQuestion({ title: 'Which file?', options: ['README.md', '  '] }),
              askQuestion({ title: 'Which file?', options: ['README.md', 'README.md'] }),
            );
            return 'completed';
          },
        }),
      ),
      directory,
      pushes,
    );
    const slot = await service.create(folder, harnessId);
    const { events } = collect(slot);
    const settled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: 'Configure the project' });
    await settled;
    expect(await Promise.all(answers)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(events.some((event) => event.type === 'extension_ui_request')).toBe(false);
    expect(pushes.some((push) => push.reason === 'interaction')).toBe(false);
  });

  it('preserves queue archive attribution after reload and replaces it on a later manual archive', async () => {
    const adapter = harness(async () => session());
    const service = await load(adapter);
    const slot = await service.create(folder, harnessId);
    const { id } = slot;
    const settled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: 'A previous contribution', username: 'pat' });
    await settled;
    await service.archiveForRotation(id, folder, undefined, () => {}, 'ana');
    await service.shutdown();
    const loaded = await load(adapter);
    expect(loaded.summaries()).toMatchObject([{ id, archived: true, archivedBy: 'ana', archivedAt: expect.any(String), contributors: ['pat'] }]);
    await loaded.archive(id, folder, false);
    await loaded.archive(id, folder, true, 'sam');
    expect(loaded.summaries()).toMatchObject([{ id, archived: true, archivedBy: 'sam' }]);
  });

  it('holds one opener per ID and makes concurrent archive and reopen respect archive', async () => {
    const entered = Promise.withResolvers<void>();
    const releaseOpen = Promise.withResolvers<void>();
    const disposing = Promise.withResolvers<void>();
    const releaseDispose = Promise.withResolvers<void>();
    const opened: Array<string | undefined> = [];
    const service = await load(
      harness(async (options) => {
        opened.push(options.externalId);
        if (!options.externalId) {
          return session();
        }
        entered.resolve();
        await releaseOpen.promise;
        return session({
          async dispose() {
            disposing.resolve();
            await releaseDispose.promise;
          },
        });
      }),
    );
    const { id } = await service.create(folder, harnessId);
    await service.close(id);
    const reopen = service.reopen(id);
    const concurrent = service.reopen(id);
    await entered.promise;
    releaseOpen.resolve();
    expect(await concurrent).toBe(await reopen);

    const archive = service.archive(id, folder, true);
    await disposing.promise;
    const reopenWhileClosing = service.reopen(id);
    const rejected = expect(reopenWhileClosing).rejects.toThrow('conversation_archived');
    releaseDispose.resolve();
    expect(await archive).toBe(true);
    await rejected;
    expect(service.list(folder, false)).toEqual([]);
    expect(service.list(folder, true)).toEqual([expect.objectContaining({ id, archived: true, liveStatus: null })]);
    expect(opened).toEqual([undefined, externalId]);
    await service.shutdown();

    const restored = await load(
      harness(async (options) => {
        expect(options.externalId).toBe(externalId);
        return session();
      }),
    );
    expect(await restored.rename(id, '/elsewhere', 'Ignored')).toBe(false);
    expect(await restored.rename(id, folder, 'Saved name')).toBe(true);
    expect(await restored.archive(id, folder, false)).toBe(true);
    expect((await restored.reopen(id)).summary().name).toBe('Saved name');
  });

  it('resumes the archived original once and keeps subsequent title writes unarchived', async () => {
    const opening = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const opened: Array<string | undefined> = [];
    const title: HarnessTitleState = { current: 'Original title' };
    const callbacks: Array<ExternalHarnessOpenOptions['emit']> = [];
    const adapter = harness(async (options) => {
      opened.push(options.externalId);
      callbacks.push(options.emit);
      if (options.externalId) {
        opening.resolve();
        await release.promise;
      }
      return {
        ...session(),
        get title() {
          return title.current;
        },
      };
    });
    const service = await load(adapter);
    const { id } = await service.create(folder, harnessId);
    await service.archive(id, folder, true);
    const failPreparation = async () => {
      throw new Error('Unexpected preparation');
    };
    expect(await service.resume('unknown', failPreparation)).toBeUndefined();
    expect(service.getSummary('unknown')).toBeUndefined();
    const prepared: Array<string> = [];
    const resumed = service.resume(id, async (cwd) => {
      prepared.push(cwd);
    });
    const alreadyOpen = service.resume(id, failPreparation);
    try {
      await opening.promise;
      expect(prepared).toEqual([folder]);
      expect(service.getSummary(id)).toMatchObject({ archived: true, liveStatus: null });
      expect(service.getLive(id)).toBeUndefined();
      expect(service.liveManagementSummaries()).toEqual([]);
      const before = await load(adapter);
      expect(before.getSummary(id)?.archived).toBe(true);
    } finally {
      release.resolve();
    }
    const result = await resumed;
    expect(result).toMatchObject({ alreadyOpen: false, wasArchived: true, slot: { id } });
    const reused = await alreadyOpen;
    expect(reused).toMatchObject({ alreadyOpen: true, wasArchived: false });
    expect(reused?.slot).toBe(result?.slot);
    expect(opened).toEqual([undefined, externalId]);
    expect(service.getSummary(id)).toMatchObject({ archived: false, liveStatus: 'idle' });
    expect(service.liveManagementSummaries()).toMatchObject([{ conversationId: id, workspacePath: folder, name: 'Original title', status: 'idle', needsAttention: false }]);

    title.current = 'Updated after resume';
    callbacks[1]({ type: 'title_changed' });
    await expect.poll(() => service.getSummary(id)).toMatchObject({ name: 'Updated after resume', archived: false });
    await service.shutdown();
    const after = await load(adapter);
    expect(after.getSummary(id)).toMatchObject({ name: 'Updated after resume', archived: false, liveStatus: null });
  });

  it('keeps the original archived after preparation failure or a different provider session', async () => {
    const opened: Array<string | undefined> = [];
    const retired = Promise.withResolvers<void>();
    const adapter = harness(async (options) => {
      opened.push(options.externalId);
      return options.externalId ? session({ externalId: 'unexpected-new-session', dispose: async () => retired.resolve() }) : session();
    });
    const service = await load(adapter);
    const { id } = await service.create(folder, harnessId);
    await service.archive(id, folder, true);
    const denied = new Error('Workspace unavailable');
    await expect(
      service.resume(id, async () => {
        throw denied;
      }),
    ).rejects.toBe(denied);
    expect(opened).toEqual([undefined]);
    expect(service.getSummary(id)).toMatchObject({ archived: true, liveStatus: null });

    await expect(service.resume(id)).rejects.toThrow('did not open the requested external session');
    await retired.promise;
    expect(opened).toEqual([undefined, externalId]);
    expect(service.getLive(id)).toBeUndefined();
    expect(service.summaries().map((summary) => summary.id)).toEqual([id]);
    const restarted = await load(adapter);
    expect(restarted.getSummary(id)).toMatchObject({ archived: true, liveStatus: null });
  });

  it('retires the resumed adapter when unarchiving fails to persist', async () => {
    const retired = Promise.withResolvers<void>();
    const adapter = harness(async (options) => (options.externalId ? session({ title: 'Resumed title', dispose: async () => retired.resolve() }) : session()));
    const service = await load(adapter);
    const { id } = await service.create(folder, harnessId);
    await service.archive(id, folder, true);
    const saved = join(temporary, 'archived-state');
    await rename(directory, saved);
    await writeFile(directory, 'Storage blocked');
    await expect(service.resume(id)).rejects.toThrow();
    await retired.promise;
    expect(service.getLive(id)).toBeUndefined();
    const restarted = await load(adapter, saved);
    expect(restarted.getSummary(id)).toMatchObject({ archived: true, liveStatus: null });
  });

  it('reports runtime closure only for the manager archive that closes it', async () => {
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const service = await load(
      harness(async () =>
        session({
          async dispose() {
            closing.resolve();
            await release.promise;
          },
        }),
      ),
    );
    const { id } = await service.create(folder, harnessId);
    const archived = service.archiveForManager(id);
    const concurrent = service.archiveForManager(id);
    try {
      await closing.promise;
      expect(service.getSummary(id)?.archived).toBe(false);
    } finally {
      release.resolve();
    }
    expect(await archived).toEqual({ workspacePath: folder, closedRuntime: true });
    expect(await concurrent).toEqual({ workspacePath: folder, closedRuntime: false });
    expect(await service.archiveForManager('unknown')).toBeUndefined();
    expect(service.getSummary(id)).toMatchObject({ archived: true, liveStatus: null });
  });

  it('prevents manual and Manager archives from interrupting an active conversation', async () => {
    const finish = Promise.withResolvers<'completed'>();
    const service = await load(harness(async () => session({ prompt: async () => finish.promise })));
    const slot = await service.create(folder, harnessId);
    const settled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: 'Continue working' });
    try {
      await expect(service.archive(slot.id, folder, true)).rejects.toThrow('busy');
      await expect(service.archiveForManager(slot.id)).rejects.toThrow('busy');
    } finally {
      finish.resolve('completed');
    }
    await settled;
    expect(await service.archive(slot.id, folder, true)).toBe(true);
  });

  it('dismisses a pending question on cancel and does not dispatch a second prompt', async () => {
    const decision = Promise.withResolvers<string | undefined>();
    const cancelled = Promise.withResolvers<void>();
    const prompts: Array<string> = [];
    const service = await load(
      harness(async ({ askQuestion }) =>
        session({
          async prompt(text) {
            prompts.push(text);
            decision.resolve(await askQuestion?.({ title: 'Choose target', options: ['Primary', 'Backup'] }));
            await cancelled.promise;
            return 'cancelled';
          },
          async cancel() {
            cancelled.resolve();
          },
        }),
      ),
    );
    const slot = await service.create(folder, harnessId);
    const settled = expectEvent(slot, 'agent_settled');
    const requested = expectEvent(slot, 'extension_ui_request');
    await slot.prompt({ text: 'First prompt' });
    const request = await requested;
    await expect(slot.prompt({ text: 'Second prompt' })).rejects.toThrow('already in progress');
    await slot.cancel();
    slot.answer(request.requestId, 'Primary');
    expect(await decision.promise).toBeUndefined();
    expect(await settled).toMatchObject({ aborted: true });
    expect(prompts).toEqual(['First prompt']);
  });

  it('retains the prompt and marks a cold interruption without resending it', async () => {
    const copied = Promise.withResolvers<void>();
    const crashDirectory = join(temporary, 'crash');
    const source = await load(
      harness(async () =>
        session({
          async prompt() {
            await cp(directory, crashDirectory, { recursive: true });
            copied.resolve();
            return new Promise(() => {});
          },
        }),
      ),
    );
    const original = await source.create(folder, harnessId);
    await original.prompt({ text: 'Never resend this' });
    await copied.promise;

    let restoredPrompts = 0;
    const restored = await load(
      harness(async (options) => {
        expect(options.externalId).toBe(externalId);
        return session({
          async prompt() {
            restoredPrompts++;
            return 'completed';
          },
        });
      }),
      crashDirectory,
    );
    const slot = await restored.reopen(original.id);
    expect(restoredPrompts).toBe(0);
    expect(transcript(slot)).toEqual([
      expect.objectContaining({ role: 'user', content: [{ type: 'text', text: 'Never resend this' }] }),
      expect.objectContaining({ role: 'assistant', aborted: true, errorMessage: expect.stringContaining('stopped') }),
    ]);
    await restored.close(slot.id);
    const again = await restored.reopen(slot.id);
    expect(transcript(again)).toHaveLength(2);
  });

  it('dismisses a pending question and settles a hung turn when the runtime crashes', async () => {
    const decision = Promise.withResolvers<string | undefined>();
    const adapterOptions: Array<ExternalHarnessOpenOptions> = [];
    const service = await load(
      harness(async (options) => {
        adapterOptions.push(options);
        return session({
          async prompt() {
            decision.resolve(await options.askQuestion?.({ title: 'Choose target', options: ['Primary', 'Backup'] }));
            return new Promise(() => {});
          },
        });
      }),
    );
    const slot = await service.create(folder, harnessId);
    const settled = expectEvent(slot, 'agent_settled');
    const requested = expectEvent(slot, 'extension_ui_request');
    await slot.prompt({ text: 'Edit the file' });
    const request = await requested;
    adapterOptions[0].onExit('The process crashed.');
    slot.answer(request.requestId, 'Primary');
    expect(service.getLive(slot.id)).toBeUndefined();
    expect(adapterOptions[0].signal.aborted).toBe(true);
    const reopen = service.reopen(slot.id);
    expect(await decision.promise).toBeUndefined();
    await settled;
    const reopened = await reopen;
    expect(reopened).not.toBe(slot);
    expect(transcript(reopened)).toEqual([
      expect.objectContaining({ role: 'user' }),
      expect.objectContaining({ role: 'assistant', aborted: true, errorMessage: 'The process crashed.' }),
    ]);
  });

  it('retires idle observerless slots only in the requested subtrees', async () => {
    const service = await load(harness(async () => session()));
    const idle = await service.create(`${folder}/api/src`, harnessId);
    const outside = await service.create(`${folder}-other`, harnessId);
    const observed = await service.create(`${folder}/web`, harnessId);
    const observer = { clientId: 'observer' };
    observed.attach(observer, () => true);

    await expect(service.closeIdleConversationsAt([folder, `${folder}/api`, `${folder}/web`])).resolves.toEqual([folder, `${folder}/web`]);

    expect(service.getLive(idle.id)).toBeUndefined();
    expect(service.has(idle.id)).toBe(true);
    expect(service.getLive(outside.id)).toBeDefined();
    expect(observed.isAttached(observer)).toBe(true);
  });

  it('keeps an unobserved working slot and delivers its queued follow-up', async () => {
    const release = Promise.withResolvers<void>();
    const followUp = Promise.withResolvers<string>();
    const service = await load(
      harness(async () =>
        session({
          async prompt(text) {
            if (text === 'First') {
              await release.promise;
            } else {
              followUp.resolve(text);
            }
            return 'completed';
          },
        }),
      ),
    );
    const slot = await service.create(folder, harnessId);
    const observer = { clientId: 'observer' };
    slot.attach(observer, () => true);
    await slot.prompt({ text: 'First' });
    await expect(slot.followUp({ text: 'Second' }, observer, 'user')).resolves.toBe('queued');
    slot.detach(observer);
    try {
      await expect(service.closeIdleConversationsAt([folder])).resolves.toEqual([folder]);
    } finally {
      release.resolve();
    }
    await expect(followUp.promise).resolves.toBe('Second');
  });

  it('reports an opening slot without waiting for the harness', async () => {
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const service = await load(
      harness(async ({ signal }) => {
        entered.resolve();
        const aborted = new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        await Promise.race([release.promise, aborted]);
        return session();
      }),
    );
    const opening = service.create(`${folder}/api`, harnessId);
    try {
      await expect(service.closeIdleConversationsAt([folder])).resolves.toEqual([folder]);
      await entered.promise;
      await expect(service.closeIdleConversationsAt([folder])).resolves.toEqual([folder]);
    } finally {
      release.resolve();
      await opening;
    }
  });

  it('reports a new open that starts while retiring an idle slot', async () => {
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const service = await load(
      harness(async ({ cwd }) =>
        session({
          async dispose() {
            if (cwd === `${folder}/api`) {
              closing.resolve();
              await release.promise;
            }
          },
        }),
      ),
    );
    const idle = await service.create(`${folder}/api`, harnessId);
    const busy = service.closeIdleConversationsAt([folder, `${folder}/api`, `${folder}/web`]);
    await closing.promise;
    try {
      await service.create(`${folder}/web`, harnessId);
    } finally {
      release.resolve();
    }

    await expect(busy).resolves.toEqual([folder, `${folder}/web`]);
    expect(service.getLive(idle.id)).toBeUndefined();
  });

  it('rejects a failed reopen without creating a replacement conversation', async () => {
    const original = await load(harness(async () => session()));
    const { id } = await original.create(folder, harnessId);
    await original.shutdown();
    const opened: Array<string | undefined> = [];
    const restored = await load(
      harness(async ({ externalId }) => {
        opened.push(externalId);
        throw new Error('Conversation is unavailable');
      }),
    );
    await expect(restored.reopen(id)).rejects.toThrow('Conversation is unavailable');
    expect(opened).toEqual([externalId]);
    expect(restored.list(folder, false)).toEqual([expect.objectContaining({ id, liveStatus: null })]);
  });

  it('formats device attachment previews in firstMessage and forwards hostContext env and instructions', async () => {
    const captured: Array<Pick<ExternalHarnessOpenOptions, 'env' | 'instructions'>> = [];
    const service = await ExternalConversations.load({
      directory,
      harnesses: () => [
        harness(async ({ env, instructions }) => {
          captured.push({ env, instructions });
          return session({ acceptsPromptContext: true });
        }),
      ],
      registerMcp: async () => ({ server: { name: 'pimote', url: 'http://127.0.0.1:4321/mcp', headers: [] } }),
      hostContext: async (id, cwd) => ({
        env: { AGENT_BROWSER_NAMESPACE: `pi-${id}`, AGENT_BROWSER_SESSION: 'root' },
        instructions: `<pimote-docs>docs for ${cwd}</pimote-docs>`,
      }),
    });
    services.push(service);
    const slot = await service.create(folder, harnessId);
    expect(captured).toEqual([
      {
        env: { AGENT_BROWSER_NAMESPACE: `pi-${slot.id}`, AGENT_BROWSER_SESSION: 'root' },
        instructions: `<pimote-docs>docs for ${folder}</pimote-docs>`,
      },
    ]);
    await slot.prompt({ text: 'Check this\n\nAttached files (local paths):\n[{"name":"notes.txt","bytes":12,"path":"/tmp/pimote/attachments/1/notes.txt"}]' });
    expect(slot.summary().firstMessage).toBe('Check this [notes.txt]');
  });

  it('tracks typing indicators, expires untouched empty drafts, and wires RotationFacts done + reply-archive', async () => {
    const { RotationFacts } = await import('./rotation-facts.js');
    const facts = new RotationFacts(join(directory, 'facts.json'), () => {});
    const archivedReplies: Array<{ by: string; id: string; cwd: string }> = [];
    const slots: Array<ExternalSlot> = [];
    const service = await ExternalConversations.load({
      directory,
      harnesses: () => [
        harness(async () =>
          session({
            acceptsPromptContext: true,
            async prompt(text) {
              if (text === 'Finish task') {
                slots[0]?.declareDone({ root: 'a'.repeat(40) }, { taskGoalComplete: true, assessedGoalVersion: 1 });
              }
              return 'completed';
            },
          }),
        ),
      ],
      registerMcp: async () => ({ server: { name: 'pimote', url: 'http://127.0.0.1:4321/mcp', headers: [] } }),
      rotationFacts: facts,
      onArchiveAfterReply: async (by, id, cwd) => {
        archivedReplies.push({ by, id, cwd });
      },
    });
    services.push(service);

    const empty = await service.create(folder, harnessId);
    const alice = { clientId: 'alice' };
    const bob = { clientId: 'bob' };
    empty.attach(alice, () => true, 'Alice');
    empty.attach(bob, () => true, 'Bob');
    await expect(service.expireEmptyDraft(empty.id, alice)).resolves.toBe(false);
    empty.detach(bob);
    await expect(service.expireEmptyDraft(empty.id, alice)).resolves.toBe(true);
    expect(service.has(empty.id)).toBe(false);

    const slot = await service.create(folder, harnessId);
    slots.push(slot);
    slot.attach(alice, () => true, 'Alice');
    expect(slot.sync().state.features).toContain('chatTyping');
    slot.setTyping('Alice', true);
    expect(slot.sync().snapshot?.chat?.typingUsers).toEqual(['Alice']);
    slot.setTyping('Alice', false);
    expect(slot.sync().snapshot?.chat?.typingUsers).toBeUndefined();

    const firstSettled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: 'Finish task', username: 'Alice' });
    await firstSettled;
    const doneFact = facts.get(slot.id);
    expect(doneFact).toMatchObject({ phase: 'done', taskGoalComplete: true, assessedGoalVersion: 1 });
    expect(facts.landed(slot.id)).toEqual({ root: 'a'.repeat(40) });

    const replySettled = expectEvent(slot, 'agent_settled');
    await slot.submitChat({ text: 'Thanks!', archiveAfterReplyRevision: doneFact!.revision }, alice, 'Alice');
    await replySettled;
    expect(archivedReplies).toEqual([{ by: 'Alice', id: slot.id, cwd: folder }]);
    await service.shutdown();
    await facts.flush();
  });

  it('advertises promptWhileRunning only when steer exists, steers mid-turn in chronological order, and preserves follow-ups', async () => {
    const { RotationFacts } = await import('./rotation-facts.js');
    const facts = new RotationFacts(join(directory, 'facts.json'), () => {});
    const archivedReplies: Array<{ by: string; id: string; cwd: string }> = [];
    const participation: Array<{ username: string; conversationId: string; entryId: string }> = [];
    const steered: Array<{ text: string; images?: ReadonlyArray<{ mimeType: string; data: string }> }> = [];
    const prompts: Array<string> = [];
    const streamed = Promise.withResolvers<void>();
    const finishTurn = Promise.withResolvers<void>();
    const slots: Array<ExternalSlot> = [];
    const adapter = harness(async ({ emit }) =>
      session({
        acceptsImages: true,
        acceptsPromptContext: true,
        async prompt(text) {
          prompts.push(text);
          if (text === 'Finish task') {
            slots[0]?.declareDone({ root: 'b'.repeat(40) }, { taskGoalComplete: true, assessedGoalVersion: 1 });
            emit({ type: 'text', text: 'All set.' });
            return 'completed';
          }
          if (text === 'Thanks!') {
            emit({ type: 'text', text: 'Opening part.' });
            streamed.resolve();
            await finishTurn.promise;
            emit({ type: 'text', text: 'After steer.' });
            return 'completed';
          }
          emit({ type: 'text', text: `Reply: ${text}` });
          return 'completed';
        },
        async steer(text, images) {
          if (text === '/clear') {
            throw new Error('Cannot reset a Claude conversation');
          }
          steered.push({ text, images });
          if (images?.length) {
            emit({ type: 'text', text: 'Fixing typo.' });
          }
        },
      }),
    );
    const service = await ExternalConversations.load({
      directory,
      harnesses: () => [adapter],
      registerMcp: async () => ({ server: { name: 'pimote', url: 'http://localhost/mcp', headers: [] } }),
      rotationFacts: facts,
      onArchiveAfterReply: async (by, id, cwd) => {
        archivedReplies.push({ by, id, cwd });
      },
      recordParticipation: async (username, conversationId, entryId) => {
        participation.push({ username, conversationId, entryId });
      },
    });
    services.push(service);

    const slot = await service.create(folder, harnessId);
    slots.push(slot);
    const alice = { clientId: 'alice' };
    const events: Array<PimoteEvent> = [];
    slot.attach(
      alice,
      (event) => {
        events.push(event);
        return true;
      },
      'Alice',
    );
    expect(slot.sync().state.features).toContain('promptWhileRunning');

    const nextSettled = () => {
      const start = events.length;
      return expect.poll(() => events.slice(start).find((event) => event.type === 'agent_settled')).toBeDefined();
    };

    // Idle slash command submitted via submitChat runs directly without staging.
    const slashSettled = nextSettled();
    await expect(slot.submitChat({ text: '/context' }, alice, 'Alice')).resolves.toBe('started');
    await slashSettled;
    expect(prompts).toEqual(['/context']);

    // Mark conversation done, then start a reply-archive turn and steer it mid-turn.
    const doneSettled = nextSettled();
    await slot.prompt({ text: 'Finish task', username: 'Alice' });
    await doneSettled;
    const doneFact = facts.get(slot.id);
    expect(doneFact?.phase).toBe('done');

    const turnSettled = nextSettled();
    await expect(slot.submitChat({ text: 'Thanks!', archiveAfterReplyRevision: doneFact!.revision }, alice, 'Alice')).resolves.toBe('started');
    await streamed.promise;

    // A rejected steer must not pollute the transcript or break the running turn.
    await expect(slot.submitChat({ text: '/clear' }, alice, 'Alice')).rejects.toThrow('Cannot reset');

    // Mid-turn steer with image and clientMessageId flushes open streaming text and clears reply-archive.
    await expect(slot.submitChat({ text: 'Actually fix the typo too', images: ['data:image/png;base64,YQ=='], clientMessageId: 'steer-1' }, alice, 'Alice')).resolves.toBe(
      'queued',
    );

    const corrected = events.findLast((event) => event.type === 'full_resync');
    expect(corrected?.messages.at(-1)?.content[0]?.text).toBe('Actually fix the typo too');
    expect(corrected?.streamingMessage?.content[0]?.text).toBe('Fixing typo.');

    // Mid-turn incoming conversation message steers when steer() is supported.
    await expect(slot.receiveConversationMessage({ conversationId: 'peer-1', conversationName: 'Reviewer', workspacePath: folder }, 'Check edge cases')).resolves.toBe('queued');

    // Explicit followUp still queues for after the active turn.
    await expect(slot.followUp({ text: 'After turn check' }, alice, 'Alice')).resolves.toBe('queued');

    // Reconnect snapshot mid-turn preserves chronological order without duplicates.
    const midSnapshot = slot.sync().snapshot;
    expect(midSnapshot?.streamingMessage).toBeUndefined();
    expect(midSnapshot?.messages.slice(-5).map((m) => [m.role, m.content[0]?.text])).toEqual([
      ['user', 'Thanks!'],
      ['assistant', 'Opening part.'],
      ['user', 'Actually fix the typo too'],
      ['assistant', 'Fixing typo.'],
      ['custom', expect.stringContaining('Reviewer')],
    ]);

    finishTurn.resolve();
    await turnSettled;
    // Wait for the queued follow-up turn to finish as well.
    await expect.poll(() => prompts).toEqual(['/context', 'Finish task', 'Thanks!', 'After turn check']);

    // Steering cleared reply-archive and moved RotationFacts out of done.
    expect(archivedReplies).toEqual([]);
    expect(facts.get(slot.id)?.phase).not.toBe('done');
    expect(steered).toEqual([
      { text: 'Actually fix the typo too', images: [expect.objectContaining({ mimeType: 'image/png', data: 'YQ==' })] },
      { text: expect.stringContaining('Check edge cases'), images: undefined },
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'message_end',
        clientMessageId: 'steer-1',
        message: expect.objectContaining({ role: 'user', username: 'Alice' }),
      }),
    );
    expect(participation.some((entry) => entry.username === 'Alice')).toBe(true);

    // Cold reopen preserves exact chronological transcript without duplicating steered messages.
    const beforeClose = transcript(slot);
    expect(beforeClose?.filter((m) => m.content[0]?.text === 'Actually fix the typo too')).toHaveLength(1);
    await service.shutdown();
    await facts.flush();
    const reopened = await (await load(adapter)).reopen(slot.id);
    expect(transcript(reopened)).toEqual(beforeClose);
  });

  it('preserves bounded raw tool input and fallback raw output across live updates and cold reopen', async () => {
    const huge = 'x'.repeat(24_000);
    const adapter = harness(async ({ emit }) =>
      session({
        async prompt() {
          // Tool with late rawInput and fallback rawOutput (no display content/diff).
          emit({ type: 'tool', id: 'steps', title: 'update_steps', status: 'in_progress' });
          emit({
            type: 'tool',
            id: 'steps',
            status: 'completed',
            input: { steps: [{ title: 'Ship it', status: 'done' }] },
            rawOutput: { ok: true },
          });
          // Tool with display output: rawOutput must not duplicate it.
          emit({
            type: 'tool',
            id: 'edit',
            title: 'Edit file',
            status: 'completed',
            input: { path: 'a.txt' },
            output: 'Applied edit',
            rawOutput: { duplicate: 'should not appear' },
          });
          // Tool with oversized payloads: bounded before persistence.
          emit({
            type: 'tool',
            id: 'big',
            title: 'manage_task',
            status: 'completed',
            input: { blob: huge },
            rawOutput: huge,
          });
          return 'completed';
        },
      }),
    );

    const service = await load(adapter);
    const slot = await service.create(folder, harnessId);
    const { events } = collect(slot);
    const settled = expectEvent(slot, 'agent_settled');
    await slot.prompt({ text: 'Run tools' });
    await settled;

    const starts = events.filter((event) => event.type === 'tool_execution_start');
    expect(starts.some((event) => event.toolName === 'update_steps' && JSON.stringify(event.args)?.includes('Ship it'))).toBe(true);

    const saved = transcript(slot) ?? [];
    const callByName = (name: string) => saved.flatMap((row) => row.content).find((block) => block.type === 'tool_call' && block.toolName === name);
    const resultByName = (name: string) => saved.flatMap((row) => row.content).find((block) => block.type === 'tool_result' && block.toolName === name);

    expect(callByName('update_steps')?.args).toEqual({ steps: [{ title: 'Ship it', status: 'done' }] });
    expect(resultByName('update_steps')?.args).toBeUndefined();
    expect(resultByName('update_steps')?.result).toBe(JSON.stringify({ ok: true }, null, 2));

    expect(callByName('Edit file')?.args).toEqual({ path: 'a.txt' });
    expect(resultByName('Edit file')?.result).toBe('Applied edit');

    const bigArgs = callByName('manage_task')?.args as { blob: string };
    expect(bigArgs.blob.endsWith('…')).toBe(true);
    expect(bigArgs.blob.length).toBeLessThan(huge.length);
    const bigResult = resultByName('manage_task')?.result as string;
    expect(bigResult.endsWith('…')).toBe(true);
    expect(bigResult.length).toBeLessThan(huge.length);

    await service.shutdown();
    const reopened = await (await load(adapter)).reopen(slot.id);
    expect(transcript(reopened)).toEqual(saved);
  });
});
