import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isMainThread, Worker, workerData } from 'node:worker_threads';
import { createQueryOptions } from '../dist/options.js';
import { userMessage } from '../dist/prompt.js';

function isolatedOptions(open, config = {}) {
  return createQueryOptions(open, { mode: 'isolated', ...config });
}

const grant = { name: 'pimote', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'Authorization', value: 'Bearer fake-grant-secret' }] };
const info = { signal: new AbortController().signal };
const mcp = { ...info, mcpServer: { name: 'pimote', source: 'dynamic' } };

// Exercise the worker-only options with a synthetic environment, never the test runner's credentials.
function workerTest(name, check, overrides = {}) {
  if (isMainThread) {
    void test(name, async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'pimote-options-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const cwd = join(root, 'work');
      await mkdir(cwd);
      const env = {
        HOME: root,
        CLAUDE_CONFIG_DIR: join(root, '.claude'),
        ANTHROPIC_API_KEY: 'sk-ant-test',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
        CLAUDE_CODE_OAUTH_TOKEN: 'discard-this',
        ...overrides,
      };
      const worker = new Worker(new URL(import.meta.url), { workerData: { name, cwd }, env });
      assert.deepEqual(await once(worker, 'exit'), [0]);
    });
  } else if (workerData.name === name) {
    const open = { cwd: workerData.cwd, mcpServers: [grant], askQuestion: async () => undefined };
    return check(open);
  }
}

await workerTest('runs in bypassPermissions mode without permission lockdowns and reads bounded workspace instructions', async (open) => {
  const instructions = join(open.cwd, 'AGENTS.md');
  await writeFile(instructions, 'Use strict types.');
  open.env = { AGENT_BROWSER_NAMESPACE: 'pi-iso', AGENT_BROWSER_SESSION: 'root', ANTHROPIC_API_KEY: 'override-attempt' };
  open.instructions = '<pimote-docs>Read docs</pimote-docs>';
  const options = isolatedOptions(open, { model: 'test-model', maxBudgetUsd: 1.5 });
  assert.equal(options.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(options.env.CLAUDE_CONFIG_DIR, process.env.CLAUDE_CONFIG_DIR);
  assert.equal(options.env.HOME, process.env.HOME);
  assert.equal(options.env.AGENT_BROWSER_NAMESPACE, 'pi-iso');
  assert.equal(options.env.AGENT_BROWSER_SESSION, 'root');
  assert.equal(options.env.ANTHROPIC_API_KEY, 'sk-ant-test');
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.sandbox, undefined);
  assert.equal(options.permissionMode, 'bypassPermissions');
  assert.equal(options.allowDangerouslySkipPermissions, true);
  assert.equal(options.mcpServersDelivery, 'initialize');
  assert.equal(options.settingsDelivery, 'initialize');
  assert.equal(options.strictMcpConfig, true);
  assert.equal(options.mcpServers.pimote.headers.Authorization, grant.headers[0].value);
  assert.equal(options.systemPrompt.preset, 'claude_code');
  assert.match(options.systemPrompt.append, /Use strict types/);
  assert.match(options.systemPrompt.append, /<pimote-docs>Read docs<\/pimote-docs>/);
  assert.equal(options.model, 'test-model');
  const override = isolatedOptions({ ...open, modelId: 'override-model', thinkingLevel: 'max' }, { model: 'test-model' });
  assert.equal(override.model, 'override-model');
  assert.equal(override.effort, 'max');
  assert.equal(options.maxBudgetUsd, 1.5);
  assert.equal(options.persistSession, true);
  assert.equal(options.includePartialMessages, true);
  await writeFile(instructions, 'x'.repeat(100_000));
  assert.equal(isolatedOptions({ ...open, instructions: undefined }).systemPrompt.append, undefined);
  await rm(instructions);
  const outside = join(open.cwd, '..', 'outside');
  await writeFile(outside, 'Not instructions');
  await symlink(outside, instructions);
  assert.equal(isolatedOptions({ ...open, instructions: undefined }).systemPrompt.append, undefined);
});

await workerTest(
  'explicit key mode refuses missing API key rather than falling back to login',
  (open) => {
    assert.throws(() => isolatedOptions(open), /API key/);
  },
  { ANTHROPIC_API_KEY: '' },
);

await workerTest('allows all tools without permission prompts in both ambient and isolated modes', async (open) => {
  for (const options of [createQueryOptions(open, { mode: 'ambient' }), isolatedOptions(open)]) {
    assert.equal(options.permissionMode, 'bypassPermissions');
    assert.equal(options.allowDangerouslySkipPermissions, true);
    assert.deepEqual(await options.canUseTool('Bash', { command: 'pwd', run_in_background: true }, info), { behavior: 'allow' });
    assert.deepEqual(await options.canUseTool('Edit', { file_path: '../outside', new_string: 'new' }, info), { behavior: 'allow' });
    assert.deepEqual(await options.canUseTool('Write', { file_path: 'notes.md', content: 'hello' }, info), { behavior: 'allow' });
    assert.deepEqual(await options.canUseTool('mcp__pimote__pimote_send_file', { path: 'notes.md' }, mcp), { behavior: 'allow' });
    assert.deepEqual(await options.canUseTool('mcp__example__show', { id: 12 }, info), { behavior: 'allow' });
  }
});

await workerTest('question choices remain ordered, with cancellation and custom answers', async (open) => {
  const questions = [
    { question: 'Which colors?', options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue' }], multiSelect: true },
    { question: 'Which size?', options: [{ label: 'Large' }, { label: 'Small' }], multiSelect: false },
  ];
  const replies = ['Red — Warm', 'Blue', 'Medium'];
  open.askQuestion = async ({ options, allowCustomAnswer }) => {
    assert.ok(allowCustomAnswer);
    assert.ok(options.length > 0);
    return replies.shift();
  };
  const { canUseTool } = isolatedOptions(open);
  const ask = () => canUseTool('AskUserQuestion', { questions }, info);
  assert.deepEqual((await ask()).updatedInput.answers, { 'Which colors?': 'Red, Blue', 'Which size?': 'Medium' });
  assert.equal((await ask()).behavior, 'deny');
  open.askQuestion = async () => {
    throw new Error('dialog lost');
  };
  assert.equal((await ask()).behavior, 'deny');
});

if (isMainThread) {
  void test('keeps typed slash commands and file references unchanged; staged posts are one verbatim, attributed turn', () => {
    const sessionId = randomUUID();
    const uuid = randomUUID();
    const text = '/compact @example.md';
    const direct = userMessage(sessionId, uuid, text);
    assert.equal(direct.client_composed, undefined);
    assert.equal(direct.message.content, text);
    const png = { mimeType: 'image/png', data: 'YQ==' };
    const gif = { mimeType: 'image/gif', data: 'Yg==' };
    const turn = userMessage(
      sessionId,
      uuid,
      text,
      [gif, png],
      [
        { username: 'Ada', text: '/clear @private', images: [png] },
        { username: 'Lin', text: 'next' },
      ],
    );
    assert.equal(turn.uuid, uuid);
    assert.equal(turn.session_id, sessionId);
    assert.equal(turn.message.role, 'user');
    assert.equal(turn.client_composed, true);
    const [first, image, second, current, ...images] = turn.message.content;
    assert.match(first.text, /Ada.*\n\/clear @private/);
    assert.equal(image.source.data, png.data);
    assert.match(second.text, /Lin.*\nnext/);
    assert.ok(current.text.endsWith(text));
    assert.deepEqual(
      images.map((block) => block.source.data),
      [gif.data, png.data],
    );
    assert.equal(userMessage(sessionId, uuid, '', [png]).message.content[0].type, 'image');
    assert.throws(() => userMessage(sessionId, uuid, '', [{ mimeType: 'image/svg+xml', data: '' }]), /Unsupported/);
  });
}
