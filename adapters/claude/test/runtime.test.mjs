import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openClaudeSession } from '../dist/runtime.js';

const account = { apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' };
const init = { account, models: [], commands: [{ name: 'context', builtin: true, description: 'View context usage' }] };

function harness(t) {
  const home = mkdtempSync(join(tmpdir(), 'claude-runtime-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'workspace');
  mkdirSync(cwd);
  const events = [];
  const exits = [];
  const queries = [];
  const forks = [];
  const sdk = {
    createQueryOptions: () => ({ env: { HOME: home } }),
    initialize: async () => init,
    interrupt: async () => {},
    async getSessionInfo() {},
    async forkSession(id, { dir }) {
      forks.push({ id, dir });
      return { sessionId: randomUUID() };
    },
    query({ prompt, options }) {
      const input = prompt.getReader();
      const started = Promise.withResolvers();
      const session_id = options.sessionId ?? options.resume;
      const stream = {
        options,
        next: async () => (await input.read()).value,
        send: (frame) => stream.output.enqueue({ uuid: randomUUID(), session_id, ...frame }),
        finish(uuid, text = 'done') {
          stream.send({ type: 'result', subtype: 'success', result: text, user_message_uuids: [uuid], usage: { input_tokens: 2, output_tokens: 1 } });
        },
        interrupts: 0,
        closed: false,
        returned: false,
        interrupted: started.promise,
      };
      const output = new ReadableStream({
        start(controller) {
          stream.output = controller;
        },
      });
      queries.push(stream);
      const iterator = output.values();
      return {
        [Symbol.asyncIterator]: () => iterator,
        initializationResult: () => sdk.initialize(),
        getContextUsage: async () => ({}),
        async interrupt() {
          stream.interrupts++;
          started.resolve();
          await sdk.interrupt();
        },
        close() {
          stream.closed = true;
          stream.output.close();
        },
        async return() {
          stream.returned = true;
          return iterator.return();
        },
      };
    },
  };
  function open(overrides = {}, mode = 'isolated') {
    const options = {
      cwd,
      signal: new AbortController().signal,
      mcpServers: [],
      emit: (event) => events.push(event),
      onExit: (reason) => exits.push(reason),
      ...overrides,
    };
    return openClaudeSession(options, { stateDirectory: home, mode }, sdk);
  }
  return { open, sdk, cwd, home, queries, events, exits, forks };
}

void test('refuses to open before sending any input if the CLI cannot confirm first-party API-key-only access', async (t) => {
  const { open, sdk, queries, exits, events } = harness(t);
  for (const identity of [
    undefined,
    { ...account, apiProvider: undefined },
    { ...account, apiProvider: 'gateway' },
    { ...account, apiKeySource: 'apiKeyHelper' },
    { ...account, tokenSource: 'oauth' },
    { ...account, subscriptionType: 'max' },
    { ...account, email: 'private@example.invalid' },
  ]) {
    sdk.initialize = async () => ({ ...init, account: identity });
    await assert.rejects(open(), (error) => !error.message.includes('private'));
    const stream = queries.at(-1);
    assert.ok(stream.closed && stream.returned);
    assert.equal(await stream.next(), undefined);
  }
  assert.deepEqual(events, []);
  assert.deepEqual(exits, []);
});

void test('ambient sessions leave auth to the CLI, never reopening an isolated conversation or dispatching identity changes', async (t) => {
  const { open, sdk, queries } = harness(t);
  const isolated = await open();
  await isolated.dispose();
  await assert.rejects(open({ externalId: isolated.externalId }, 'ambient'));
  sdk.initialize = async () => ({
    ...init,
    account: { apiKeySource: 'apiKeyHelper' },
    commands: ['plugin:review', 'clear', 'resume'].map((name) => ({ name, description: 'A local command' })),
  });
  const session = await open({}, 'ambient');
  assert.deepEqual(
    session.promptCommands.map(({ name }) => name),
    ['plugin:review'],
  );
  await assert.rejects(session.prompt('/resume'));
  const pending = session.prompt('/plugin:review xyz');
  const stream = queries.at(-1);
  const message = await stream.next();
  assert.ok(!message.client_composed);
  stream.send({ type: 'system', subtype: 'init', apiKeySource: 'apiKeyHelper', slash_commands: ['plugin:review'] });
  stream.finish(message.uuid);
  assert.equal(await pending, 'completed');
  await session.dispose();
});

void test('a different credential source at turn start closes the session without publishing output', async (t) => {
  const { open, queries, events, exits } = harness(t);
  const session = await open();
  const pending = session.prompt('test');
  const stream = queries[0];
  const { uuid } = await stream.next();
  stream.send({ type: 'system', subtype: 'init', apiKeySource: 'oauth' });
  stream.finish(uuid, 'unexpected output');
  assert.equal(await pending, 'failed');
  await assert.rejects(session.prompt('follow-up'));
  await session.dispose();
  assert.equal(exits.length, 1);
  assert.deepEqual(events, []);
});

void test('only a known empty conversation can be recreated; starts and forks always resume, scoped to the canonical workspace', async (t) => {
  const { open, sdk, queries, home, cwd, forks } = harness(t);
  const first = await open();
  const externalId = first.externalId;
  assert.equal(queries[0].options.sessionId, externalId);
  assert.equal(queries[0].options.persistSession, true);
  await assert.rejects(first.forkConversation());
  await first.dispose();
  await assert.rejects(open({ externalId, cwd: home }));
  await assert.rejects(open({ externalId: randomUUID() }));
  await assert.rejects(open({ externalId: '../other' }));
  const alias = join(home, 'alias');
  symlinkSync(cwd, alias);
  const second = await open({ externalId, cwd: alias });
  const stream = queries.at(-1);
  assert.equal(stream.options.sessionId, externalId);
  for (const command of ['/clear', '  /new', '\n/reset x']) {
    await assert.rejects(second.prompt(command));
  }
  const running = second.prompt('/context');
  const message = await stream.next();
  assert.equal(message.message.content, '/context');
  assert.equal(message.session_id, externalId);
  assert.ok(!message.client_composed);
  await assert.rejects(second.prompt('overlap'));
  await assert.rejects(second.forkConversation());
  stream.finish(message.uuid);
  assert.equal(await running, 'completed');
  for (const text of ['/unknown', '/tmp/file.md explain this']) {
    const pending = second.prompt(text);
    const literal = await stream.next();
    assert.equal(literal.message.content, text);
    assert.equal(literal.client_composed, true);
    stream.finish(literal.uuid);
    await pending;
  }
  const fork = await second.forkConversation();
  assert.notEqual(fork, externalId);
  assert.deepEqual(forks, [{ id: externalId, dir: cwd }]);
  await second.dispose();
  for (const id of [externalId, fork]) {
    const reopened = await open({ externalId: id });
    assert.equal(queries.at(-1).options.resume, id);
    assert.equal(queries.at(-1).options.sessionId, undefined);
    await reopened.dispose();
  }
  sdk.initialize = async () => {
    throw new Error('sensitive missing transcript detail');
  };
  await assert.rejects(open({ externalId }), (error) => !error.message.includes('sensitive'));
  assert.equal(queries.at(-1).options.resume, externalId);
  assert.ok(queries.at(-1).closed && queries.at(-1).returned);
});

void test('only one opener can consume an empty reservation', async (t) => {
  const { open, queries } = harness(t);
  const source = await open();
  const other = await open({ externalId: source.externalId });
  const pending = source.prompt('first');
  const message = await queries[0].next();
  assert.equal(await other.prompt('second'), 'failed');
  assert.equal(await queries[1].next(), undefined);
  queries[0].finish(message.uuid);
  assert.equal(await pending, 'completed');
  await Promise.all([source.dispose(), other.dispose()]);
});

void test('cancel latches until the CLI starts the turn, interrupts once, and stale replies cannot finish the next turn', async (t) => {
  const { open, queries, events, exits } = harness(t);
  const session = await open();
  const stream = queries[0];
  const first = session.prompt('stop this');
  await session.cancel();
  const message = await stream.next();
  assert.equal(stream.interrupts, 0);
  stream.send({ type: 'system', subtype: 'init', apiKeySource: account.apiKeySource, slash_commands: ['context'] });
  await stream.interrupted;
  await session.cancel();
  assert.equal(stream.interrupts, 1);
  stream.finish(message.uuid, '');
  assert.equal(await first, 'cancelled');
  const second = session.prompt('continue');
  const next = await stream.next();
  assert.notEqual(next.uuid, message.uuid);
  stream.finish(message.uuid, 'stale');
  const assistant = { type: 'assistant', user_message_uuid: next.uuid, message: { content: [{ type: 'text', text: 'hidden' }] } };
  stream.send({ ...assistant, isReplay: true });
  stream.send({ ...assistant, parent_tool_use_id: 'child' });
  stream.send({ ...assistant, message: { content: [{ type: 'text', text: 'current' }] } });
  stream.finish(next.uuid, 'current');
  stream.finish(next.uuid, 'duplicate');
  assert.equal(await second, 'completed');
  assert.deepEqual(
    events.filter((e) => e.type === 'text'),
    [{ type: 'text', text: 'current' }],
  );
  assert.equal(events.filter((e) => e.type === 'turn_usage').length, 2);
  await session.dispose();
  assert.deepEqual(exits, []);
});

void test('aborted initialization rejects promptly even when the CLI does not respond', async (t) => {
  const { open, sdk, queries, exits } = harness(t);
  const controller = new AbortController();
  sdk.initialize = () => new Promise(() => {});
  const pending = open({ signal: controller.signal });
  controller.abort();
  await assert.rejects(pending);
  assert.ok(queries[0].closed && queries[0].returned);
  assert.deepEqual(exits, []);
});

void test('dispose drains the pump and releases a pending turn even if the interrupt is never acknowledged', async (t) => {
  const { open, sdk, queries, events, exits } = harness(t);
  sdk.interrupt = () => new Promise(() => {});
  const session = await open();
  const stream = queries[0];
  const pending = session.prompt('stop');
  const { uuid } = await stream.next();
  await session.cancel();
  stream.send({ type: 'assistant', user_message_uuid: uuid, message: { content: [] } });
  await stream.interrupted;
  stream.finish(uuid, 'late text');
  await session.dispose();
  assert.equal(await pending, 'failed');
  assert.deepEqual(events, []);
  assert.deepEqual(exits, []);
  assert.ok(stream.closed && stream.returned);
});

void test('a CLI stream failure releases the prompt and reports a single safe exit', async (t) => {
  const { open, queries, events, exits } = harness(t);
  const session = await open();
  const pending = session.prompt('test');
  await queries[0].next();
  queries[0].output.error(new Error('sensitive SDK error'));
  assert.equal(await pending, 'failed');
  await session.dispose();
  assert.equal(exits.length, 1);
  assert.doesNotMatch(exits[0], /sensitive/);
  assert.deepEqual(events, []);
});

void test('unexpected session identity drift stops the pump without publishing foreign output', async (t) => {
  const { open, queries, exits, events } = harness(t);
  const session = await open();
  const pending = session.prompt('test');
  const stream = queries[0];
  const { uuid } = await stream.next();
  stream.send({ type: 'result', subtype: 'success', session_id: randomUUID(), user_message_uuid: uuid, result: 'other session' });
  assert.equal(await pending, 'failed');
  await session.dispose();
  assert.equal(exits.length, 1);
  assert.deepEqual(events, []);
});
