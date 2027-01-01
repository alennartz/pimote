import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import antigravity, { createAntigravityExtension } from '../dist/index.js';

const executable = fileURLToPath(new URL('../../acp/test/fixture.mjs', import.meta.url));

async function register(config) {
  const harnesses = [];
  await createAntigravityExtension(config)({ conversations: { registerHarness: (harness) => harnesses.push(harness) } });
  assert.equal(harnesses.length, 1);
  return harnesses[0];
}

function environment(t, key, value) {
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  });
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

void test('the package entry registers only when the operator configures an executable', async (t) => {
  environment(t, 'PIMOTE_ANTIGRAVITY_BIN', undefined);
  environment(t, 'PIMOTE_ANTIGRAVITY_AUTH', undefined);
  const harnesses = [];
  const context = { conversations: { registerHarness: (harness) => harnesses.push(harness.id) } };
  await antigravity(context);
  assert.deepEqual(harnesses, []);
  process.env.PIMOTE_ANTIGRAVITY_BIN = executable;
  await antigravity(context);
  assert.deepEqual(harnesses, ['antigravity']);
});

void test('always passes --dangerously-skip-permissions and runs without permission prompts', { timeout: 5000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'pimote-antigravity-test-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  environment(t, 'PIMOTE_ANTIGRAVITY_BIN', executable);
  environment(t, 'PIMOTE_ANTIGRAVITY_AUTH', undefined);
  const harnesses = [];
  await antigravity({ conversations: { registerHarness: (harness) => harnesses.push(harness) } });
  assert.equal(harnesses[0].supportsDefaultModel, true);
  let text = '';
  const session = await harnesses[0].open({
    cwd,
    signal: new AbortController().signal,
    mcpServers: [],
    emit: (event) => {
      if (event.type === 'text') {
        text += event.text;
      }
    },
    onExit: () => {},
  });
  try {
    assert.equal(await session.prompt('permission'), 'completed');
    assert.equal(text, 'auto-approved');
  } finally {
    await session.dispose();
  }
});

void test('requires a trusted absolute executable path', () => {
  assert.throws(() => createAntigravityExtension({ executable: 'agy' }), /absolute path/);
});

void test('selects Gemini authentication only after an explicit operator opt-in', { timeout: 5000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'pimote-antigravity-test-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await writeFile(join(cwd, 'flags.json'), JSON.stringify({ requireAuth: true }));
  environment(t, 'GEMINI_API_KEY', 'fixture-key');
  const options = {
    cwd,
    signal: new AbortController().signal,
    mcpServers: [],
    emit: () => {},
    onExit: () => {},
  };

  const cached = await register({ executable });
  assert.equal(cached.id, 'antigravity');
  assert.equal(cached.label, 'Antigravity');
  assert.equal(cached.icon, 'antigravity');
  await assert.rejects(cached.open(options), { code: -32_000 });

  const gemini = await register({ executable, authMethod: 'gemini-api-key' });
  const session = await gemini.open(options);
  try {
    assert.equal(await session.prompt('hello'), 'completed');
  } finally {
    await session.dispose();
  }

  await writeFile(join(cwd, 'flags.json'), JSON.stringify({ requireAuth: true, noAuthMethod: true }));
  await assert.rejects(gemini.open(options), /does not advertise ACP authentication method/);
  delete process.env.GEMINI_API_KEY;
  await assert.rejects(gemini.open(options), /requires GEMINI_API_KEY/);
});

void test('forwards browser env, Antigravity systemPrompt append, eager MCP servers, steering, and tip-only forks', { timeout: 5000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'pimote-antigravity-meta-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await writeFile(join(cwd, 'flags.json'), JSON.stringify({ forkCapability: {}, agentMeta: { antigravity: { systemPrompt: { append: true } } } }));
  const harness = await register({ executable });
  const events = [];
  const session = await harness.open({
    cwd,
    signal: new AbortController().signal,
    mcpServers: [{ name: 'pimote', url: 'http://127.0.0.1:1234/mcp', headers: [] }],
    env: { AGENT_BROWSER_NAMESPACE: 'pi-abc', AGENT_BROWSER_SESSION: 'root', UNSAFE_VAR: 'nope' },
    instructions: '<pimote-docs>Read markdown.md</pimote-docs>',
    emit: (event) => events.push(event),
    onExit: () => {},
  });
  try {
    assert.equal(typeof session.steer, 'function');
    assert.equal(await session.prompt('write'), 'completed');
    assert.equal(await session.prompt('next'), 'completed');
    assert.notEqual(session.acceptsForkCursor, true);
    assert.equal(
      events.some((event) => event.type === 'fork_cursor'),
      false,
    );
    await assert.rejects(session.forkConversation('step-done'), /does not support cursor-based forking/);
    assert.notEqual(await session.forkConversation(), session.externalId);
    const recorded = JSON.parse(await readFile(join(cwd, 'session-new.json'), 'utf8'));
    assert.deepEqual(recorded.env, { AGENT_BROWSER_NAMESPACE: 'pi-abc', AGENT_BROWSER_SESSION: 'root', UNSAFE_VAR: null });
    assert.equal(recorded.systemPrompt, null);
    assert.deepEqual(recorded._meta, {
      antigravity: {
        systemPrompt: { append: '<pimote-docs>Read markdown.md</pimote-docs>' },
        eagerMcpServers: ['pimote'],
      },
    });
  } finally {
    await session.dispose();
  }
});
