import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openAcpSession } from '../dist/index.js';

const fixture = fileURLToPath(new URL('./fixture.mjs', import.meta.url));
const launch = { executable: process.execPath, args: [fixture] };
const mcpServers = [{ name: 'pimote', url: 'http://127.0.0.1:1234/mcp', headers: [{ name: 'Authorization', value: 'Bearer fixture' }] }];

async function setup(t, flags = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'pimote-acp-test-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const sessions = [];
  t.after(() => Promise.all(sessions.map((session) => session.dispose())));
  await writeFile(join(cwd, 'flags.json'), JSON.stringify(flags));
  const events = [];
  return {
    cwd,
    events,
    text() {
      return events.flatMap((event) => (event.type === 'text' ? [event.text] : []));
    },
    async open(options = {}) {
      const session = await openAcpSession(launch, {
        cwd,
        signal: new AbortController().signal,
        mcpServers: [],
        emit: (event) => events.push(event),
        onExit: () => {},
        ...options,
      });
      sessions.push(session);
      return session;
    },
  };
}

void test('rejects agents without the features of a durable ACP conversation before opening one', { timeout: 5000 }, async (t) => {
  for (const [flags, message] of [
    [{ version: 2 }, /Unsupported ACP version/],
    [{ noHttp: true }, /HTTP MCP/],
    [{ noLoad: true }, /session\/load support/],
  ]) {
    const fixture = await setup(t, flags);
    await assert.rejects(fixture.open({ mcpServers }), message);
    await assert.rejects(access(join(fixture.cwd, 'created')), { code: 'ENOENT' });
  }
});

void test('passes HTTP MCP configuration and streams tool diffs for the live session', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t);
  const session = await fixture.open({ mcpServers });
  assert.equal(await session.prompt('config'), 'completed');
  const { mcpServers: sent, cwd } = JSON.parse(fixture.text().join(''));
  assert.deepEqual(
    sent,
    mcpServers.map((server) => ({ type: 'http', ...server })),
  );
  assert.equal(cwd, fixture.cwd);
  fixture.events.length = 0;
  assert.equal(await session.prompt('write'), 'completed');
  assert.deepEqual(fixture.text(), ['Done']);
  assert.ok(fixture.events.some((event) => event.type === 'thinking' && event.text === 'reasoning'));
  const edited = fixture.events.find((event) => event.type === 'tool' && event.id === 'edit' && event.status === 'completed');
  assert.deepEqual(edited?.diff, [{ path: join(fixture.cwd, 'guide.md'), oldText: null, newText: 'Welcome' }]);
  assert.equal(edited?.output, 'Wrote one file');
});

void test('reports valid context usage only for the owned ACP conversation', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, {
    usageUpdates: [
      { used: 0, size: 10_000 },
      { used: 42, size: 10_000, cost: { amount: 0.01, currency: 'USD' } },
      { used: 50, size: 10_000, target: 'another' },
      { used: 0, size: 0 },
    ],
  });
  const session = await fixture.open();
  assert.equal(await session.prompt('context usage'), 'completed');
  assert.deepEqual(
    fixture.events.filter(({ type }) => type === 'context_usage' || type === 'turn_usage'),
    [
      { type: 'context_usage', used: 0, size: 10_000 },
      { type: 'context_usage', used: 42, size: 10_000 },
    ],
  );
});

void test('preserves known unsuccessful ACP stop reasons for display', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, { promptStopReason: { tokens: 'max_tokens', requests: 'max_turn_requests', refused: 'refusal' } });
  const session = await fixture.open();
  assert.deepEqual(await session.prompt('tokens'), { failure: 'token_limit' });
  assert.deepEqual(await session.prompt('requests'), { failure: 'request_limit' });
  assert.deepEqual(await session.prompt('refused'), { failure: 'refused' });
});

void test('reports only valid token counts from each ACP prompt reply', { timeout: 5000 }, async (t) => {
  const base = { inputTokens: 11_000, outputTokens: 92, totalTokens: 11_132 };
  const tooLarge = Number.MAX_SAFE_INTEGER + 1;
  const cases = [
    [
      'first reply',
      { ...base, cachedReadTokens: 8606, cachedWriteTokens: 23, thoughtTokens: 40 },
      { input: 11_000, output: 92, total: 11_132, cacheRead: 8606, cacheWrite: 23, reasoning: 40 },
    ],
    ['missing usage', undefined, undefined],
    ['missing total', { inputTokens: 100, outputTokens: 10 }, undefined],
    ['negative input', { ...base, inputTokens: -1 }, undefined],
    ['fractional output', { ...base, outputTokens: 0.5 }, undefined],
    ['unsafe total', { ...base, totalTokens: tooLarge }, undefined],
    ['explicit zero cache read', { ...base, cachedReadTokens: 0 }, { input: 11_000, output: 92, total: 11_132, cacheRead: 0 }],
    [
      'unknown optional counts',
      { inputTokens: 11_400, outputTokens: 0, totalTokens: 11_437, cachedReadTokens: null, cachedWriteTokens: tooLarge, thoughtTokens: -1 },
      { input: 11_400, output: 0, total: 11_437 },
    ],
  ];
  const fixture = await setup(t, { promptUsage: Object.fromEntries(cases.map(([prompt, usage]) => [prompt, usage])) });
  const session = await fixture.open();
  for (const [prompt, , tokens] of cases) {
    fixture.events.length = 0;
    assert.equal(await session.prompt(prompt), 'completed');
    assert.deepEqual(
      fixture.events.filter(({ type }) => type === 'turn_usage'),
      tokens ? [{ type: 'turn_usage', tokens }] : [],
      prompt,
    );
  }
});

void test('reads the latest advertised commands from before session/new completes', { timeout: 5000 }, async (t) => {
  const review = { name: 'review', description: 'Review changes' };
  const status = { name: 'status', description: 'Show status' };
  const fixture = await setup(t, {
    newCommandUpdates: [
      { availableCommands: [status] },
      {
        availableCommands: [
          { ...review, input: { hint: 'file or directory' } },
          { ...status, input: null },
        ],
      },
      { target: 'another', availableCommands: [] },
    ],
  });
  const session = await fixture.open();
  assert.deepEqual(session.promptCommands, [{ ...review, argumentHint: 'file or directory' }, status]);
});

void test('updates and revokes advertised commands while the conversation is idle', { timeout: 5000 }, async (t) => {
  const review = { name: 'review', description: 'Review changes' };
  const updated = { ...review, description: 'Review a file' };
  const fixture = await setup(t, {
    idleCommandUpdates: [
      { availableCommands: [review] },
      { target: 'another', availableCommands: [{ name: 'foreign', description: 'Foreign command' }] },
      { availableCommands: [{ ...review, input: null }] },
      { availableCommands: [updated] },
      { availableCommands: [{ ...updated, input: { hint: 'path' } }] },
      { availableCommands: [] },
    ],
  });
  const revoked = Promise.withResolvers();
  const snapshots = [];
  const session = await fixture.open({
    emit({ type }) {
      if (type === 'commands_changed') {
        const commands = session.promptCommands;
        snapshots.push(commands);
        if (commands.length === 0) {
          revoked.resolve();
        }
      }
    },
  });
  assert.equal(session.promptCommands?.length ?? 0, 0);
  await writeFile(join(fixture.cwd, 'publish-commands-update'), '');
  await revoked.promise;
  assert.deepEqual(snapshots, [[review], [updated], [{ ...updated, argumentHint: 'path' }], []]);
});

void test('reopens the same conversation with its commands but without emitting ACP replay', { timeout: 5000 }, async (t) => {
  const review = { name: 'review', description: 'Review changes' };
  const fixture = await setup(t, {
    loadCommandUpdates: [{ availableCommands: [review] }, { target: 'another', availableCommands: [] }],
  });
  const first = await fixture.open({ mcpServers });
  await first.prompt('previous reply');
  await first.dispose();
  fixture.events.length = 0;

  const reopened = await fixture.open({ externalId: first.externalId, mcpServers });
  assert.equal(reopened.externalId, first.externalId);
  assert.deepEqual(reopened.promptCommands, [review]);
  assert.deepEqual(fixture.events, []);
  await reopened.prompt('config');
  assert.deepEqual(
    JSON.parse(fixture.text().join('')).mcpServers,
    mcpServers.map((server) => ({ type: 'http', ...server })),
  );
  fixture.events.length = 0;
  assert.equal(await reopened.prompt('recall'), 'completed');
  assert.deepEqual(fixture.text(), ['previous reply']);
});

void test('reports the owned title from startup and cold reopen without replaying updates', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, {
    newTitleUpdates: [{ title: '  Start here  ' }, { target: 'another', title: 'Other title' }, { updatedAt: '2026-12-10T10:00:00Z' }],
    loadTitleUpdates: [{ title: 'Resumed conversation' }, { title: ' ' }, { target: 'another', title: null }],
  });
  const created = await fixture.open();
  assert.equal(created.title, 'Start here');
  assert.equal(await created.prompt('A message'), 'completed');
  await created.dispose();
  fixture.events.length = 0;
  const reopened = await fixture.open({ externalId: created.externalId });
  assert.equal(reopened.title, 'Resumed conversation');
  assert.deepEqual(fixture.events, []);
});

void test('updates and clears the owned title while idle', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, {
    newTitleUpdates: [{ title: 'Original title' }],
    idleTitleUpdates: [
      { updatedAt: '2026-12-10T10:00:00Z' },
      { title: 'Original title' },
      { target: 'another', title: 'Other title' },
      { title: null },
      { title: 'Restored title' },
    ],
  });
  const changed = Promise.withResolvers();
  const titles = [];
  const session = await fixture.open({
    emit({ type }) {
      if (type === 'title_changed') {
        titles.push(session.title);
        if (session.title === 'Restored title') {
          changed.resolve();
        }
      }
    },
  });
  await writeFile(join(fixture.cwd, 'publish-title-update'), '');
  await changed.promise;
  assert.deepEqual(titles, [null, 'Restored title']);
});

void test('offers whole-conversation forks only when the agent advertises support', { timeout: 5000 }, async (t) => {
  for (const forkCapability of [undefined, null, false]) {
    const fixture = await setup(t, { forkCapability });
    const session = await fixture.open();
    assert.equal('forkConversation' in session, false);
  }
});

void test('forks all context into a separately loadable conversation without changing the source', { timeout: 5000 }, async (t) => {
  const review = { name: 'review', description: 'Review changes' };
  const fixture = await setup(t, { forkCapability: {}, newCommandUpdates: [{ availableCommands: [review] }] });
  const source = await fixture.open({ mcpServers });
  assert.equal(await source.prompt('first turn'), 'completed');
  assert.equal(await source.prompt('second turn'), 'completed');
  fixture.events.length = 0;

  const forkId = await source.forkConversation();
  assert.notEqual(forkId, source.externalId);
  assert.deepEqual(source.promptCommands, [review]);
  assert.deepEqual(fixture.events, []);
  assert.equal(await source.prompt('source only'), 'completed');
  fixture.events.length = 0;

  const forkGrant = [{ ...mcpServers[0], headers: [{ name: 'Authorization', value: 'Bearer fork' }] }];
  const fork = await fixture.open({ externalId: forkId, mcpServers: forkGrant });
  assert.equal(fork.externalId, forkId);
  assert.deepEqual(fixture.events, []);
  assert.equal(await fork.prompt('recall'), 'completed');
  assert.deepEqual(fixture.text(), ['first turn second turn']);
  fixture.events.length = 0;
  assert.equal(await fork.prompt('config'), 'completed');
  assert.deepEqual(
    JSON.parse(fixture.text().join('')).mcpServers,
    forkGrant.map((server) => ({ type: 'http', ...server })),
  );
});

void test('rejects a fork during a turn and accepts it once the turn ends', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, { forkCapability: {} });
  const waiting = Promise.withResolvers();
  const source = await fixture.open({
    emit(event) {
      if (event.type === 'text' && event.text === 'waiting') {
        waiting.resolve();
      }
    },
  });
  const turn = source.prompt('hold');
  await waiting.promise;
  await assert.rejects(source.forkConversation(), /idle/);
  await source.cancel();
  assert.equal(await turn, 'cancelled');
  assert.notEqual(await source.forkConversation(), source.externalId);
});

void test('rejects missing, invalid, and unchanged fork IDs without closing the source', { timeout: 5000 }, async (t) => {
  for (const forkResponse of [{}, { sessionId: 42 }, { sessionId: ' ' }, { sessionId: 'fixture:conversation' }]) {
    const fixture = await setup(t, { forkCapability: {}, forkResponse });
    const source = await fixture.open();
    await assert.rejects(source.forkConversation(), /invalid or identical ACP fork session ID/);
    assert.equal(await source.prompt('still usable'), 'completed');
  }
});

void test('bounds an unresponsive fork without blocking future source prompts', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, { forkCapability: {}, stallFork: true });
  const source = await fixture.open();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timedOut = assert.rejects(source.forkConversation(), /ACP fork timed out/);
  await assert.rejects(source.forkConversation(), /idle/);
  await assert.rejects(source.prompt('overlap'), /fork already in progress/);
  t.mock.timers.tick(30_000);
  await timedOut;
  t.mock.timers.reset();
  assert.equal(await source.prompt('still usable'), 'completed');
});

const images = [
  { mimeType: 'image/gif', data: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' },
  { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=' },
];

void test('passes text and image content to an agent that advertises image support', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, { promptCapabilities: { image: true } });
  const session = await fixture.open();
  assert.equal(session.acceptsImages, true);
  assert.equal(await session.prompt('prompt content', images), 'completed');
  assert.deepEqual(JSON.parse(fixture.text().join('')), [{ type: 'text', text: 'prompt content' }, ...images.map((image) => ({ type: 'image', ...image }))]);
});

void test('sends attributed context and the active message in one ACP prompt', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, { promptCapabilities: { image: true }, echoPromptContent: true });
  const session = await fixture.open();
  assert.equal(session.acceptsPromptContext, true);
  assert.equal(
    await session.prompt(
      'What did they send?',
      [images[1]],
      [
        { username: 'Mira "Q"\n', text: 'First line\nSecond line', images: [images[0]] },
        { username: 'Ivo', text: 'Third line' },
      ],
    ),
    'completed',
  );
  assert.deepEqual(JSON.parse(fixture.text().join('')), [
    { type: 'text', text: 'From "Mira \\"Q\\"\\n":\nFirst line\nSecond line' },
    { type: 'image', ...images[0] },
    { type: 'text', text: 'From "Ivo":\nThird line' },
    { type: 'text', text: 'What did they send?' },
    { type: 'image', ...images[1] },
  ]);
});

void test('rejects images before dispatch when the agent does not advertise them', { timeout: 5000 }, async (t) => {
  for (const promptCapabilities of [undefined, { image: false }]) {
    const fixture = await setup(t, { promptCapabilities });
    const session = await fixture.open();
    assert.equal(session.acceptsImages, false);
    assert.equal(session.acceptsPromptContext, true);
    await assert.rejects(session.prompt('unsupported', images), /image support/);
    await assert.rejects(session.prompt('unsupported context', [], [{ username: 'Mira', text: 'A post', images }]), /image support/);
    assert.equal(await session.prompt('text only', []), 'completed');
    assert.deepEqual(JSON.parse(await readFile(join(fixture.cwd, 'history.json'), 'utf8')), ['text only']);
  }
});

const flash = { value: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' };
const carbon = { value: 'model:Carbon/preview', name: 'Carbon' };
const modelConfig = (currentValue, options = [flash, carbon]) => ({
  id: 'inference-model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue,
  options,
});
const light = { value: 'effort:light', name: 'Light' };
const deep = { value: 'effort:deep', name: 'Deep' };
const thinkingConfig = (currentValue, options = [light, deep]) => ({
  id: 'reasoning-effort',
  name: 'Reasoning Budget',
  category: 'thought_level',
  type: 'select',
  currentValue,
  options,
});
const modeConfig = { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'plan', options: [{ value: 'plan', name: 'Plan' }] };

void test('lists advertised model groups and selects the exact ACP value', { timeout: 5000 }, async (t) => {
  const current = { ...carbon, name: 'Carbon Preview' };
  const fixture = await setup(t, {
    newConfigOptions: [
      modeConfig,
      modelConfig(flash.value, [
        { group: 'general', name: 'General', options: [flash] },
        { group: 'preview', name: 'Preview', options: [carbon] },
      ]),
      thinkingConfig(light.value),
    ],
    configChange: { configId: 'inference-model', value: carbon.value, configOptions: [modelConfig(carbon.value, [current]), thinkingConfig(deep.value)] },
  });
  const changes = [];
  const session = await fixture.open({
    emit({ type }) {
      if (type === 'models_changed' || type === 'settings_changed') {
        changes.push({ type, thinkingId: session.thinking.snapshot().current.id });
      }
    },
  });
  assert.equal(session.models.snapshot().current.id, flash.value);
  assert.deepEqual(session.models.snapshot().available, [
    { id: flash.value, name: flash.name },
    { id: carbon.value, name: carbon.name },
  ]);
  await session.models.select(carbon.value);
  assert.deepEqual(session.models.snapshot().current, { id: carbon.value, name: current.name });
  assert.deepEqual(
    session.models.snapshot().available.map(({ id }) => id),
    [carbon.value],
  );
  assert.deepEqual(changes, [{ type: 'models_changed', thinkingId: deep.value }]);
});

void test('selects an advertised thinking level and adopts the canonical choices', { timeout: 5000 }, async (t) => {
  const current = { ...deep, name: 'Extended' };
  const fixture = await setup(t, {
    newConfigOptions: [modelConfig(flash.value), thinkingConfig(light.value, [{ group: 'effort', name: 'Effort', options: [light, deep] }])],
    configChange: { configId: 'reasoning-effort', value: deep.value, configOptions: [modelConfig(flash.value), thinkingConfig(deep.value, [current])] },
  });
  const { thinking } = await fixture.open();
  assert.equal(thinking.snapshot().current.id, light.value);
  assert.deepEqual(thinking.snapshot().available, [
    { id: light.value, name: light.name },
    { id: deep.value, name: deep.name },
  ]);
  await assert.rejects(thinking.select(deep.name), /Unknown ACP thinking level/);
  await thinking.select(deep.value);
  assert.deepEqual(thinking.snapshot().current, { id: deep.value, name: current.name });
  assert.deepEqual(
    thinking.snapshot().available.map(({ id }) => id),
    [deep.value],
  );
  assert.deepEqual(
    fixture.events.map(({ type }) => type),
    ['settings_changed'],
  );
});

void test('reads settings from session/load and applies thinking updates for the reopened conversation', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, {
    loadConfigOptions: [modelConfig(carbon.value), thinkingConfig(deep.value)],
    idleConfigUpdates: [
      { target: 'another', configOptions: [modelConfig(carbon.value), thinkingConfig(light.value)] },
      { configOptions: [modelConfig(carbon.value), thinkingConfig(deep.value), modeConfig] },
      { configOptions: [modelConfig(carbon.value)] },
      { configOptions: [modelConfig(carbon.value), thinkingConfig(light.value)] },
    ],
  });
  await writeFile(join(fixture.cwd, 'history.json'), '[]');
  const restored = Promise.withResolvers();
  const changes = [];
  const session = await fixture.open({
    externalId: 'fixture:conversation',
    emit({ type }) {
      if (type === 'settings_changed') {
        const current = session.thinking?.snapshot()?.current.id;
        changes.push(current);
        if (current === light.value) {
          restored.resolve();
        }
      }
    },
  });
  assert.equal(session.models.snapshot().current.id, carbon.value);
  assert.deepEqual(
    session.models.snapshot().available.map(({ id }) => id),
    [flash.value, carbon.value],
  );
  assert.equal(session.thinking.snapshot().current.id, deep.value);
  await writeFile(join(fixture.cwd, 'publish-config-update'), '');
  await restored.promise;
  assert.deepEqual(changes, [undefined, light.value]);
});

void test('does not offer model or thinking selection for other settings or legacy models', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, {
    newConfigOptions: [
      modeConfig,
      { id: 'model-toggle', name: 'Model', category: 'model', type: 'boolean', currentValue: true },
      { ...thinkingConfig(light.value), category: 'speed' },
    ],
    legacyModels: { currentModelId: flash.value, availableModels: [{ modelId: flash.value, name: flash.name }] },
  });
  const session = await fixture.open();
  assert.equal(session.models?.snapshot(), undefined);
  assert.equal(session.thinking, undefined);
});

void test('does not change the current model when the ID is unknown or the agent rejects it', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, {
    newConfigOptions: [modelConfig(flash.value)],
    configChange: { configId: 'inference-model', value: carbon.value },
  });
  const { models } = await fixture.open();
  await assert.rejects(models.select(carbon.name), /Unknown ACP model/);
  await assert.rejects(models.select(carbon.value), { code: -32_602, data: 'Configuration selection rejected' });
  assert.equal(models.snapshot().current.id, flash.value);
  assert.equal(
    fixture.events.some(({ type }) => type === 'models_changed'),
    false,
  );
});

void test('reports a selection mismatch and adopts the actual model', { timeout: 5000 }, async (t) => {
  const actual = { value: 'quartz', name: 'Quartz' };
  const fixture = await setup(t, {
    newConfigOptions: [modelConfig(flash.value)],
    configChange: { configId: 'inference-model', value: carbon.value, configOptions: [modelConfig(actual.value, [actual, carbon])] },
  });
  const { models } = await fixture.open();
  await assert.rejects(models.select(carbon.value), /did not select ACP model/);
  assert.deepEqual(models.snapshot().current, { id: actual.value, name: actual.name });
  assert.equal(
    fixture.events.some(({ type }) => type === 'models_changed'),
    true,
  );
});

void test('reports an unsuccessful selection when the agent removes the model options', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, {
    newConfigOptions: [modelConfig(flash.value)],
    configChange: { configId: 'inference-model', value: carbon.value, configOptions: [] },
  });
  const session = await fixture.open();
  await assert.rejects(session.models.select(carbon.value), /did not select ACP model/);
  assert.equal(session.models?.snapshot(), undefined);
});

void test('applies only model changes for the owned ACP conversation while it is idle', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, {
    newConfigOptions: [modelConfig(flash.value)],
    idleConfigUpdates: [
      { target: 'another', configOptions: [modelConfig(carbon.value)] },
      { configOptions: [modeConfig, modelConfig(flash.value)] },
      { configOptions: [modeConfig] },
      { configOptions: [modeConfig, modelConfig(carbon.value)] },
    ],
  });
  const restored = Promise.withResolvers();
  const changes = [];
  const session = await fixture.open({
    emit(event) {
      if (event.type === 'models_changed') {
        const current = session.models?.snapshot()?.current.id;
        changes.push(current);
        if (current === carbon.value) {
          restored.resolve();
        }
      }
    },
  });
  await writeFile(join(fixture.cwd, 'publish-config-update'), '');
  await restored.promise;
  assert.deepEqual(changes, [undefined, carbon.value]);
});

void test('refuses invalid IDs and failed reopens without creating replacements', { timeout: 5000 }, async (t) => {
  const invalid = await setup(t, { invalidId: true });
  await assert.rejects(invalid.open(), /invalid ACP session ID/);
  for (const [flags, externalId, message] of [
    [{}, '', /Invalid ACP session ID/],
    [{ noLoad: true }, 'existing', /session\/load support/],
    [{ failLoad: true }, 'existing', { code: -32_602 }],
    [{ wrongLoadId: true }, 'fixture:conversation', /different ACP session ID/],
  ]) {
    const fixture = await setup(t, flags);
    await writeFile(join(fixture.cwd, 'history.json'), '[]');
    await assert.rejects(fixture.open({ externalId }), message);
    await assert.rejects(access(join(fixture.cwd, 'created')), { code: 'ENOENT' });
  }
});

void test('auto-approves ACP permission requests for the active session and cancels foreign ones', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t);
  const session = await fixture.open();
  for (const prompt of ['permission', 'permission persistent-only', 'permission other-session', 'permission no-details']) {
    assert.equal(await session.prompt(prompt), 'completed');
  }
  assert.deepEqual(fixture.text(), ['persistent-allow', 'persistent-allow', 'cancelled', 'persistent-allow']);
});

void test('cancels a turn through ACP without closing the conversation', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t);
  const waiting = Promise.withResolvers();
  const session = await fixture.open({
    emit: (event) => {
      if (event.type === 'text' && event.text === 'waiting') {
        waiting.resolve();
      }
    },
  });
  const running = session.prompt('hold');
  await waiting.promise;
  await assert.rejects(session.prompt('overlap'), /already in progress/);
  await session.cancel();
  assert.equal(await running, 'cancelled');
  assert.equal(await session.prompt('next'), 'completed');
});

void test('reports a disconnected process and fails the active turn', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t);
  const exited = Promise.withResolvers();
  const session = await fixture.open({ onExit: exited.resolve });
  assert.equal(await session.prompt('exit'), 'failed');
  assert.match(await exited.promise, /closed/);
  await assert.rejects(session.prompt('next'), /closed/);
});

void test('stops an unresponsive startup when the owner aborts', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, { stall: true });
  const controller = new AbortController();
  const rejected = assert.rejects(fixture.open({ signal: controller.signal }), /aborted/);
  const pidPath = join(fixture.cwd, 'pid');
  for (;;) {
    try {
      const pid = Number(await readFile(pidPath, 'utf8'));
      controller.abort();
      await rejected;
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      await delay(10, undefined, { signal: t.signal });
    }
  }
});

void test('forwards standard ACP systemPrompt append and safe AGENT_BROWSER_* env only when advertised', { timeout: 5000 }, async (t) => {
  const unsupported = await setup(t);
  await unsupported.open({
    env: { AGENT_BROWSER_NAMESPACE: 'pi-ns', AGENT_BROWSER_SESSION: 'root', UNSAFE_VAR: 'nope' },
    instructions: '<pimote-docs>guides</pimote-docs>',
  });
  const first = JSON.parse(await readFile(join(unsupported.cwd, 'session-new.json'), 'utf8'));
  assert.deepEqual(first.env, { AGENT_BROWSER_NAMESPACE: 'pi-ns', AGENT_BROWSER_SESSION: 'root', UNSAFE_VAR: null });
  assert.equal(first.systemPrompt, null);
  assert.equal(first._meta, null);

  const supported = await setup(t, { systemPromptCapability: {} });
  await supported.open({ instructions: '<pimote-docs>guides</pimote-docs>' });
  const second = JSON.parse(await readFile(join(supported.cwd, 'session-new.json'), 'utf8'));
  assert.deepEqual(second.systemPrompt, { mode: 'append', content: [{ type: 'text', text: '<pimote-docs>guides</pimote-docs>' }] });
});

async function startSteerableTurn(t) {
  const fixture = await setup(t);
  const waiting = Promise.withResolvers();
  const steerPending = Promise.withResolvers();
  const events = [];
  const session = await openAcpSession(
    { ...launch, supportsSteering: true },
    {
      cwd: fixture.cwd,
      signal: new AbortController().signal,
      mcpServers: [],
      emit: (event) => {
        events.push(event);
        if (event.type === 'text' && event.text === 'waiting') {
          waiting.resolve();
        }
        if (event.type === 'text' && event.text === 'steer pending') {
          steerPending.resolve();
        }
      },
      onExit: () => {},
    },
  );
  t.after(() => session.dispose());
  await assert.rejects(session.steer('too early'), /No active ACP turn/);
  const running = session.prompt('hold');
  await waiting.promise;
  return { session, running, events, steerPending: steerPending.promise };
}

void test('steers an active ACP turn with overlapping session/prompt and merges usage', { timeout: 5000 }, async (t) => {
  const { session, running, events } = await startSteerableTurn(t);
  await session.steer('steer:COBALT');
  assert.equal(await running, 'completed');
  assert.equal(events.flatMap((event) => (event.type === 'text' ? [event.text] : [])).join(''), 'waitingCOBALT');
  assert.deepEqual(
    events.filter((event) => event.type === 'turn_usage'),
    [{ type: 'turn_usage', tokens: { input: 30, output: 13, total: 43 } }],
  );
});

void test('reports a rejected steer before the original prompt completes and retains the failure despite a later success', { timeout: 5000 }, async (t) => {
  const { session, running } = await startSteerableTurn(t);
  await assert.rejects(session.steer('reject steer'), /steering failed/);
  await session.steer('steer:finish');
  assert.equal(await running, 'failed');
  assert.equal(await session.prompt('next'), 'completed');
});

void test('continues streaming while a steer is pending and cancels both requests', { timeout: 5000 }, async (t) => {
  const { session, running, steerPending } = await startSteerableTurn(t);
  const cancelled = assert.rejects(session.steer('hold steer'), /steering cancelled/);
  await steerPending;
  await session.cancel();
  await cancelled;
  assert.equal(await running, 'cancelled');
});

void test('routes ACP form elicitations to askQuestion when supported', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t);
  const answers = ['Cobalt — Deep blue', 'fast', 'Done choosing', 'Yes'];
  const asked = [];
  const session = await fixture.open({
    async askQuestion(question) {
      asked.push(question);
      return answers.shift();
    },
  });
  const caps = JSON.parse(await readFile(join(fixture.cwd, 'init-client-capabilities.json'), 'utf8'));
  assert.deepEqual(caps.elicitation, { form: {} });
  assert.equal(await session.prompt('elicit'), 'completed');
  assert.equal(asked.length, 4);
  assert.deepEqual(JSON.parse(fixture.text().join('')), { action: 'accept', content: { color: 'cobalt', tags: ['fast'], confirm: true } });
});

void test('prefers session/resume, calls session/close on dispose, and forwards cursor fork metadata', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, { forkCapability: {}, resumeCapability: {}, closeCapability: {} });
  const events = [];
  const session = await openAcpSession(
    { ...launch, forkMeta: (messageId) => ({ jetbrains: { air: { fork: { messageId } } } }) },
    {
      cwd: fixture.cwd,
      signal: new AbortController().signal,
      mcpServers: [],
      emit: (event) => events.push(event),
      onExit: () => {},
    },
  );
  assert.equal(session.acceptsForkCursor, true);
  assert.equal(await session.prompt('write'), 'completed');
  assert.ok(events.some((event) => event.type === 'fork_cursor' && event.cursor === 'step-done'));
  const forkId = await session.forkConversation('step-done');
  assert.notEqual(forkId, session.externalId);
  assert.deepEqual(JSON.parse(await readFile(join(fixture.cwd, 'fork-meta.json'), 'utf8')), { jetbrains: { air: { fork: { messageId: 'step-done' } } } });
  await session.dispose();
  assert.equal(await readFile(join(fixture.cwd, 'closed'), 'utf8'), session.externalId);

  const resumed = await fixture.open({ externalId: forkId });
  assert.equal(resumed.externalId, forkId);
  assert.equal(await readFile(join(fixture.cwd, 'resumed'), 'utf8'), forkId);
});

void test('forwards raw tool input, raw output, and tool name fallback from ACP tool updates', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t);
  const session = await fixture.open();
  assert.equal(await session.prompt('raw-tool'), 'completed');
  const toolEvents = fixture.events.filter((event) => event.type === 'tool' && event.id === 'steps-1');
  assert.deepEqual(toolEvents, [
    {
      type: 'tool',
      id: 'steps-1',
      title: 'update_steps',
      status: 'in_progress',
      output: undefined,
      diff: undefined,
      input: { steps: [{ title: 'Check', status: 'in_progress' }] },
    },
    {
      type: 'tool',
      id: 'steps-1',
      title: undefined,
      status: 'completed',
      output: undefined,
      diff: undefined,
      rawOutput: { ok: true, count: 1 },
    },
  ]);
});

void test('applies preferred thinking level before the first prompt', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, {
    newConfigOptions: [thinkingConfig(light.value)],
    configChange: { configId: 'reasoning-effort', value: deep.value, configOptions: [thinkingConfig(deep.value)] },
  });
  const session = await fixture.open({ thinkingLevel: deep.value });
  assert.equal(session.thinking.snapshot().current.id, deep.value);
});

void test('applies preferred modelId on a new ACP session best-effort without failing open', { timeout: 5000 }, async (t) => {
  const selected = await setup(t, {
    newConfigOptions: [modelConfig(flash.value)],
    configChange: { configId: 'inference-model', value: carbon.value, configOptions: [modelConfig(carbon.value)] },
  });
  const session = await selected.open({ modelId: carbon.value });
  assert.equal(session.models.snapshot().current.id, carbon.value);
  assert.deepEqual(selected.events, []);

  const unavailable = await setup(t, { newConfigOptions: [modelConfig(flash.value)] });
  const fallback = await unavailable.open({ modelId: 'unknown-model' });
  assert.equal(fallback.models.snapshot().current.id, flash.value);

  const rejected = await setup(t, {
    newConfigOptions: [modelConfig(flash.value)],
    configChange: { configId: 'inference-model', value: carbon.value },
  });
  const stillOpen = await rejected.open({ modelId: carbon.value });
  assert.equal(stillOpen.models.snapshot().current.id, flash.value);
});

void test('filters compact from promptCommands, exposes session.compact dynamically, and captures compaction updates', { timeout: 5000 }, async (t) => {
  const compactCmd = { name: 'compact', description: 'Compact context' };
  const reviewCmd = { name: 'review', description: 'Review changes' };

  const structured = await setup(t, {
    newCommandUpdates: [{ availableCommands: [compactCmd, reviewCmd] }],
    compactMode: 'structured',
  });
  const session = await structured.open();
  const caps = JSON.parse(await readFile(join(structured.cwd, 'init-client-capabilities.json'), 'utf8'));
  assert.deepEqual(caps.session, { compaction: {} });
  assert.deepEqual(session.promptCommands, [reviewCmd]);
  assert.equal(typeof session.compact, 'function');

  const result = await session.compact('focus on API');
  assert.equal(await readFile(join(structured.cwd, 'compact-command.txt'), 'utf8'), '/compact focus on API');
  assert.deepEqual(result, { summary: 'Part 1. Part 2.' });
  assert.deepEqual(
    structured.events.filter((e) => e.type === 'compacted' || e.type === 'text'),
    [{ type: 'compacted', summary: 'Part 1. Part 2.' }],
  );

  // Unsolicited auto-compaction during a normal prompt emits compacted as well.
  structured.events.length = 0;
  assert.equal(await session.prompt('auto-compact'), 'completed');
  assert.deepEqual(
    structured.events.filter((e) => e.type === 'compacted' || e.type === 'text'),
    [
      { type: 'compacted', summary: 'Auto summary' },
      { type: 'text', text: 'After compact' },
    ],
  );

  // Replacement summary and failed compaction handling.
  const replaced = await setup(t, {
    newCommandUpdates: [{ availableCommands: [compactCmd] }],
    compactMode: 'replace',
  });
  const replacedSession = await replaced.open();
  assert.deepEqual(await replacedSession.compact(), { summary: 'Final summary' });
  assert.equal(await readFile(join(replaced.cwd, 'compact-command.txt'), 'utf8'), '/compact');

  const failed = await setup(t, {
    newCommandUpdates: [{ availableCommands: [compactCmd] }],
    compactMode: 'failed',
  });
  const failedSession = await failed.open();
  await assert.rejects(failedSession.compact(), /Nothing to compact/);
  assert.deepEqual(
    failed.events.filter((e) => e.type === 'compacted'),
    [],
  );

  // Fallback text summary when agent does not send compaction_update notifications.
  const fallback = await setup(t, {
    newCommandUpdates: [{ availableCommands: [compactCmd] }],
  });
  const fallbackSession = await fallback.open();
  assert.deepEqual(await fallbackSession.compact(), { summary: 'Fallback compact summary' });

  // Dynamic exposure via live available_commands_update while idle.
  const dynamic = await setup(t, {
    idleCommandUpdates: [{ availableCommands: [compactCmd] }, { availableCommands: [] }],
  });
  const changes = [];
  const done = Promise.withResolvers();
  const dynSession = await dynamic.open({
    emit({ type }) {
      if (type === 'commands_changed') {
        changes.push(typeof dynSession.compact === 'function');
        if (changes.length === 2) {
          done.resolve();
        }
      }
    },
  });
  assert.equal(typeof dynSession.compact, 'undefined');
  await writeFile(join(dynamic.cwd, 'publish-commands-update'), '');
  await done.promise;
  assert.deepEqual(changes, [true, false]);
  assert.equal(typeof dynSession.compact, 'undefined');
});
