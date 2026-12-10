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
        requestPermission: async () => false,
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
  const edited = fixture.events.find((event) => event.type === 'tool' && event.id === 'edit' && event.status === 'completed');
  assert.deepEqual(edited?.diff, [{ path: join(fixture.cwd, 'guide.md'), oldText: null, newText: 'Welcome' }]);
  assert.equal(edited?.output, 'Wrote one file');
});

void test('reopens the same conversation without emitting ACP replay', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t);
  const first = await fixture.open({ mcpServers });
  await first.prompt('previous reply');
  await first.dispose();
  fixture.events.length = 0;

  const reopened = await fixture.open({ externalId: first.externalId, mcpServers });
  assert.equal(reopened.externalId, first.externalId);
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
    ],
    modelChange: { configId: 'inference-model', value: carbon.value, configOptions: [modelConfig(carbon.value, [current])] },
  });
  const { models } = await fixture.open();
  assert.equal(models.snapshot().current.id, flash.value);
  assert.deepEqual(models.snapshot().available, [
    { id: flash.value, name: flash.name },
    { id: carbon.value, name: carbon.name },
  ]);
  await models.select(carbon.value);
  assert.deepEqual(models.snapshot().current, { id: carbon.value, name: current.name });
  assert.deepEqual(models.snapshot().available.map(({ id }) => id), [carbon.value]);
  assert.deepEqual(fixture.events.filter(({ type }) => type === 'models_changed'), [{ type: 'models_changed' }]);
});

void test('reads the current model from session/load', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, { loadConfigOptions: [modelConfig(carbon.value)] });
  await writeFile(join(fixture.cwd, 'history.json'), '[]');
  const session = await fixture.open({ externalId: 'fixture:conversation' });
  assert.equal(session.models.snapshot().current.id, carbon.value);
  assert.deepEqual(session.models.snapshot().available.map(({ id }) => id), [flash.value, carbon.value]);
});

void test('does not offer model selection for other settings or legacy models', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, {
    newConfigOptions: [modeConfig, { id: 'model-toggle', name: 'Model', category: 'model', type: 'boolean', currentValue: true }],
    legacyModels: { currentModelId: flash.value, availableModels: [{ modelId: flash.value, name: flash.name }] },
  });
  const session = await fixture.open();
  assert.equal(session.models?.snapshot(), undefined);
});

void test('does not change the current model when the ID is unknown or the agent rejects it', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, {
    newConfigOptions: [modelConfig(flash.value)],
    modelChange: { configId: 'inference-model', value: carbon.value },
  });
  const { models } = await fixture.open();
  await assert.rejects(models.select(carbon.name), /Unknown ACP model/);
  await assert.rejects(models.select(carbon.value), { code: -32_602, data: 'Model selection rejected' });
  assert.equal(models.snapshot().current.id, flash.value);
  assert.equal(fixture.events.some(({ type }) => type === 'models_changed'), false);
});

void test('reports a selection mismatch and adopts the actual model', { timeout: 5000 }, async (t) => {
  const actual = { value: 'quartz', name: 'Quartz' };
  const fixture = await setup(t, {
    newConfigOptions: [modelConfig(flash.value)],
    modelChange: { configId: 'inference-model', value: carbon.value, configOptions: [modelConfig(actual.value, [actual, carbon])] },
  });
  const { models } = await fixture.open();
  await assert.rejects(models.select(carbon.value), /did not select ACP model/);
  assert.deepEqual(models.snapshot().current, { id: actual.value, name: actual.name });
  assert.equal(fixture.events.some(({ type }) => type === 'models_changed'), true);
});

void test('reports an unsuccessful selection when the agent removes the model options', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, {
    newConfigOptions: [modelConfig(flash.value)],
    modelChange: { configId: 'inference-model', value: carbon.value, configOptions: [] },
  });
  const session = await fixture.open();
  await assert.rejects(session.models.select(carbon.value), /did not select ACP model/);
  assert.equal(session.models?.snapshot(), undefined);
});

void test('applies only model changes for the owned ACP conversation while it is idle', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t, {
    newConfigOptions: [modelConfig(flash.value)],
    idleModelUpdates: [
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
  await writeFile(join(fixture.cwd, 'publish-model-update'), '');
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

void test('selects only one-time permission options and refuses foreign requests', { timeout: 5000 }, async (t) => {
  const requests = [];
  const fixture = await setup(t);
  const session = await fixture.open({
    async requestPermission(request) {
      requests.push(request);
      return requests.length === 1;
    },
  });
  for (const prompt of ['permission', 'permission', 'permission no-reject', 'permission persistent-only', 'permission other-session', 'permission no-details']) {
    assert.equal(await session.prompt(prompt), 'completed');
  }
  assert.deepEqual(fixture.text(), ['once', 'deny', 'cancelled', 'cancelled', 'cancelled', 'deny']);
  assert.deepEqual(
    requests.map(({ title, details }) => ({ title, input: JSON.parse(details) })),
    Array.from({ length: 3 }, () => ({ title: 'Edit guide', input: { file: 'guide.md' } })),
  );
});

void test('cancels an outstanding approval without waiting for a response', { timeout: 5000 }, async (t) => {
  const fixture = await setup(t);
  const shown = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const session = await fixture.open({
    requestPermission: () => {
      shown.resolve();
      return pending.promise;
    },
  });
  const turn = session.prompt('permission wait-cancel');
  await shown.promise;
  await session.cancel();
  assert.equal(await turn, 'cancelled');
  pending.resolve(true);
  assert.deepEqual(fixture.text(), ['cancelled']);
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
