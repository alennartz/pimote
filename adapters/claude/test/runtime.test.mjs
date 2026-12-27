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
        async interrupt(options) {
          stream.interrupts++;
          started.resolve(options);
          return sdk.interrupt();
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

void test('mid-turn steer writes priority now, accepts folded and continuation results, and guards commands and lifecycle', async (t) => {
  const { open, queries, events, exits } = harness(t);
  const session = await open();
  const stream = queries[0];

  // Idle steer must reject without writing to stdin.
  await assert.rejects(session.steer('too early'));

  // Folded steer: CLI folds u2 into the running turn and stamps user_message_uuids with [u1, u2].
  const foldedTurn = session.prompt('start work');
  const first = await stream.next();
  stream.send({ type: 'system', subtype: 'init', apiKeySource: account.apiKeySource, slash_commands: ['context'] });
  stream.send({ type: 'assistant', user_message_uuid: first.uuid, message: { id: 'm1', content: [{ type: 'text', text: 'working ' }] } });

  // Conversation-changing commands are rejected without harming the running turn.
  for (const command of ['/clear', '  /new', '/reset']) {
    await assert.rejects(session.steer(command));
  }

  await session.steer('/tmp/notes.md use this');
  const steered = await stream.next();
  assert.equal(steered.priority, 'now');
  assert.equal(steered.client_composed, true);
  assert.equal(steered.message.content, '/tmp/notes.md use this');
  assert.notEqual(steered.uuid, first.uuid);

  stream.send({ type: 'assistant', user_message_uuid: steered.uuid, user_message_uuids: [first.uuid, steered.uuid], message: { id: 'm2', content: [{ type: 'text', text: 'steered' }] } });
  stream.send({
    type: 'result',
    subtype: 'success',
    result: 'steered',
    user_message_uuid: steered.uuid,
    user_message_uuids: [first.uuid, steered.uuid],
    usage: { input_tokens: 4, output_tokens: 2 },
    total_cost_usd: 0.01,
  });
  assert.equal(await foldedTurn, 'completed');
  assert.deepEqual(
    events.filter((e) => e.type === 'text'),
    [{ type: 'text', text: 'working ' }, { type: 'text', text: 'steered' }],
  );
  assert.equal(events.filter((e) => e.type === 'turn_usage').length, 1);

  // Non-folded continuation: first result only consumes u1; turn waits for u2's result and sums usage.
  events.length = 0;
  const splitTurn = session.prompt('write draft');
  const u1 = await stream.next();
  stream.send({ type: 'assistant', user_message_uuid: u1.uuid, message: { id: 'm3', content: [{ type: 'text', text: 'draft ' }] } });
  await session.steer('make it short');
  const u2 = await stream.next();
  assert.equal(u2.priority, 'now');
  assert.equal(u2.client_composed, undefined);

  stream.send({
    type: 'result',
    subtype: 'success',
    result: 'draft ',
    user_message_uuid: u1.uuid,
    user_message_uuids: [u1.uuid],
    queued_turn_count: 1,
    usage: { input_tokens: 10, output_tokens: 5 },
    total_cost_usd: 0.02,
  });
  // Turn must still be active while u2 executes.
  stream.send({ type: 'assistant', user_message_uuid: u2.uuid, user_message_uuids: [u2.uuid], message: { id: 'm4', content: [{ type: 'text', text: 'short' }] } });
  stream.send({
    type: 'result',
    subtype: 'success',
    result: 'short',
    user_message_uuid: u2.uuid,
    user_message_uuids: [u2.uuid],
    queued_turn_count: 0,
    usage: { input_tokens: 6, output_tokens: 3 },
    total_cost_usd: 0.03,
  });
  assert.equal(await splitTurn, 'completed');
  assert.deepEqual(
    events.filter((e) => e.type === 'text'),
    [{ type: 'text', text: 'draft ' }, { type: 'text', text: 'short' }],
  );
  assert.deepEqual(
    events.filter((e) => e.type === 'turn_usage'),
    [{ type: 'turn_usage', tokens: { input: 16, output: 8, total: 24 }, lifetimeCostUsd: 0.03 }],
  );

  // Cancelling rejects further steers and resolves cleanly even if a steer was pending.
  const cancelling = session.prompt('long task');
  const u3 = await stream.next();
  stream.send({ type: 'assistant', user_message_uuid: u3.uuid, message: { id: 'm5', content: [] } });
  await session.steer('queued before stop');
  await stream.next();
  await session.cancel();
  await assert.rejects(session.steer('after cancel'));
  stream.finish(u3.uuid, '');
  assert.equal(await cancelling, 'cancelled');

  await session.dispose();
  await assert.rejects(session.steer('after dispose'));
  assert.deepEqual(exits, []);
});

void test('a failed turn drops outstanding steers before allowing another prompt and retains the failure', { timeout: 5000 }, async (t) => {
  const { open, queries, sdk, events } = harness(t);
  const session = await open();
  t.after(() => session.dispose());
  const stream = queries[0];
  const receipt = Promise.withResolvers();
  sdk.interrupt = () => receipt.promise;
  const running = session.prompt('first');
  const first = await stream.next();
  await session.steer('must not run after failure');
  const pending = await stream.next();
  stream.send({ type: 'result', subtype: 'error_max_turns', is_error: true, user_message_uuid: first.uuid, queued_turn_count: 1 });
  assert.deepEqual(await stream.interrupted, { cancelQueued: true });
  await assert.rejects(session.prompt('too soon'));
  receipt.resolve({ still_queued: [], cancelled: [pending.uuid] });
  assert.deepEqual(await running, { failure: 'request_limit' });

  const next = session.prompt('next');
  const current = await stream.next();
  stream.finish(pending.uuid, 'stale');
  stream.finish(current.uuid, 'ok');
  assert.equal(await next, 'completed');
  assert.deepEqual(events.filter((event) => event.type === 'text'), [{ type: 'text', text: 'ok' }]);
});

void test('a refusal with a queued steer closes a CLI that cannot drop it', { timeout: 5000 }, async (t) => {
  const { open, queries, sdk, exits } = harness(t);
  const session = await open();
  const stream = queries[0];
  const running = session.prompt('first');
  const first = await stream.next();
  await session.steer('queued');
  const pending = await stream.next();
  sdk.interrupt = async () => ({ still_queued: [pending.uuid] });
  stream.send({ type: 'result', subtype: 'success', stop_reason: 'refusal', result: '', user_message_uuid: first.uuid });
  assert.deepEqual(await running, { failure: 'refused' });
  await assert.rejects(session.prompt('next'));
  assert.equal(exits.length, 1);
  await session.dispose();
});

void test('compacts via /compact without client_composed, emits compacted with summary, and guards idle state', async (t) => {
  const { open, queries, events, exits } = harness(t);
  const session = await open();
  const stream = queries[0];
  assert.equal(typeof session.compact, 'function');

  const compacting = session.compact('preserve schema decisions');
  const m1 = await stream.next();
  assert.equal(m1.message.content, '/compact preserve schema decisions');
  assert.equal(m1.client_composed, undefined);
  await assert.rejects(session.prompt('overlap'));
  await assert.rejects(session.steer('cannot steer compact'));

  stream.send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 9000, post_tokens: 1500 } });
  stream.finish(m1.uuid, 'Kept schema decisions.');
  assert.deepEqual(await compacting, { summary: 'Kept schema decisions.' });
  assert.deepEqual(
    events.filter((e) => e.type === 'compacted' || e.type === 'text'),
    [{ type: 'compacted', summary: 'Kept schema decisions.' }],
  );

  events.length = 0;
  const plain = session.compact();
  const m2 = await stream.next();
  assert.equal(m2.message.content, '/compact');
  stream.send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 2000, post_tokens: 800 } });
  stream.send({ type: 'system', subtype: 'local_command_output', content: 'Local compact summary' });
  stream.finish(m2.uuid, '');
  assert.deepEqual(await plain, { summary: 'Local compact summary' });
  assert.deepEqual(
    events.filter((e) => e.type === 'compacted'),
    [{ type: 'compacted', summary: 'Local compact summary' }],
  );

  events.length = 0;
  const failing = session.compact();
  const m3 = await stream.next();
  stream.send({ type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'Nothing to compact' });
  stream.finish(m3.uuid, '');
  await assert.rejects(failing, /Could not compact/);
  assert.deepEqual(
    events.filter((e) => e.type === 'compacted'),
    [],
  );

  await session.dispose();
  assert.deepEqual(exits, []);
});
