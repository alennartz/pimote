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
    const open = { cwd: workerData.cwd, mcpServers: [grant], requestPermission: async () => false, askQuestion: async () => undefined };
    return check(open);
  }
}

await workerTest('isolates project settings and grants, reads only bounded workspace instructions', async (open) => {
  const instructions = join(open.cwd, 'AGENTS.md');
  await writeFile(instructions, 'Use strict types.');
  const options = isolatedOptions(open, { model: 'test-model', maxBudgetUsd: 1.5 });
  assert.equal(options.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(options.env.CLAUDE_CONFIG_DIR, process.env.CLAUDE_CONFIG_DIR);
  assert.equal(options.env.HOME, process.env.HOME);
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.settings.disableAllHooks, true);
  assert.equal(options.sandbox, undefined);
  assert.equal(options.settings.permissions.blockReadsOutsideWorkingDirectories, true);
  assert.equal(options.settings.permissions.blockWritesOutsideWorkingDirectories, true);
  assert.equal(options.permissionMode, 'default');
  assert.equal(options.mcpServersDelivery, 'initialize');
  assert.equal(options.settingsDelivery, 'initialize');
  assert.equal(options.strictMcpConfig, true);
  assert.equal(options.mcpServers.pimote.headers.Authorization, grant.headers[0].value);
  assert.equal(options.systemPrompt.preset, 'claude_code');
  assert.match(options.systemPrompt.append, /Use strict types/);
  assert.equal(options.model, 'test-model');
  assert.equal(options.maxBudgetUsd, 1.5);
  assert.equal(options.persistSession, true);
  assert.equal(options.includePartialMessages, true);
  await writeFile(instructions, 'x'.repeat(100_000));
  assert.equal(isolatedOptions(open).systemPrompt.append, undefined);
  await rm(instructions);
  const outside = join(open.cwd, '..', 'outside');
  await writeFile(outside, 'Not instructions');
  await symlink(outside, instructions);
  assert.equal(isolatedOptions(open).systemPrompt.append, undefined);
});

await workerTest(
  'explicit key mode refuses missing API key rather than falling back to login',
  (open) => {
    assert.throws(() => isolatedOptions(open), /API key/);
  },
  { ANTHROPIC_API_KEY: '' },
);

await workerTest('ambient permissions ask once for CLI and third-party tools, and still enforce grant provenance and redaction', async (open) => {
  const prompts = [];
  open.requestPermission = async (request) => {
    prompts.push(request);
    return prompts.length === 1;
  };
  const { canUseTool } = createQueryOptions(open, { mode: 'ambient' });
  const invoke = (input) => canUseTool('mcp__example__show', input, { ...info, mcpServer: { name: 'example', source: 'plugin' } });
  assert.deepEqual(await invoke({ id: 12 }), { behavior: 'allow' });
  assert.equal((await invoke({ id: 12 })).behavior, 'deny');
  assert.equal((await canUseTool('Skill', { skill: 'sample' }, info)).behavior, 'deny');
  assert.equal(prompts.length, 3);
  for (const input of [{ password: 'hidden' }, { data: 'fake-grant-secret' }, { data: 'sk-ant-test' }]) {
    assert.equal((await invoke(input)).behavior, 'deny');
  }
  const fake = { ...info, mcpServer: { name: 'pimote', source: 'project' } };
  assert.equal((await canUseTool('mcp__pimote__pimote_docs', {}, fake)).behavior, 'deny');
  assert.equal((await canUseTool('mcp__pimote__unknown', {}, mcp)).behavior, 'deny');
  const disabled = createQueryOptions(open, { mode: 'ambient', allowBash: false });
  assert.equal((await disabled.canUseTool('Bash', { command: 'pwd' }, info)).behavior, 'deny');
  assert.equal(prompts.length, 3);
});

await workerTest('writes require one fresh, affirmative decision and never display raw tool input', async (open) => {
  const prompts = [];
  const approvals = [true, false, 'yes'];
  open.requestPermission = async (request) => {
    prompts.push(request);
    return approvals.shift();
  };
  const { canUseTool, tools } = isolatedOptions(open);
  assert.ok(!tools.includes('Bash'));
  const call = () => canUseTool('Write', { file_path: 'notes.md', content: 'sk-ant-test Bearer fake-grant-secret' }, { ...info, title: 'Authorization: bad' });
  assert.deepEqual(await call(), { behavior: 'allow' });
  assert.equal((await call()).behavior, 'deny');
  assert.equal((await call()).behavior, 'deny');
  assert.match(prompts[0].details, /notes.md/);
  assert.doesNotMatch(JSON.stringify(prompts), /sk-ant-test|fake-grant-secret|Authorization/);
  assert.equal((await canUseTool('Bash', { command: 'pwd' }, info)).behavior, 'deny');
  assert.equal((await canUseTool('Edit', { file_path: '../outside', new_string: 'new' }, info)).behavior, 'deny');
  assert.equal(prompts.length, 3);
  const controller = new AbortController();
  open.requestPermission = async ({ signal }) => {
    controller.abort();
    assert.ok(signal.aborted);
    return true;
  };
  assert.equal((await canUseTool('Edit', { file_path: 'notes.md', new_string: 'new' }, { signal: controller.signal })).behavior, 'deny');
});

await workerTest('only trusted MCP actions can ask, and delivery cannot follow paths out of the workspace', async (open) => {
  const { canUseTool } = isolatedOptions(open);
  const send = (path, provenance = mcp) => canUseTool('mcp__pimote__pimote_send_file', { path }, provenance);
  const outside = join(open.cwd, '..', 'outside');
  await writeFile(outside, 'private');
  await writeFile(join(open.cwd, 'notes.md'), 'public');
  await symlink(outside, join(open.cwd, 'link'));
  const prompts = [];
  open.requestPermission = async (request) => {
    prompts.push(request);
    return true;
  };
  assert.equal((await canUseTool('mcp__pimote__pimote_docs', {}, mcp)).behavior, 'allow');
  assert.equal((await canUseTool('mcp__pimote__pimote_session_done', {}, mcp)).behavior, 'allow');
  assert.equal((await canUseTool('mcp__pimote__pimote_ask_manager', { message: 'Check status' }, mcp)).behavior, 'allow');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].title, /pimote_ask_manager/);
  assert.match(prompts[0].details, /Check status/);
  prompts.length = 0;
  assert.equal((await send('link')).behavior, 'deny');
  assert.equal((await send(outside)).behavior, 'deny');
  assert.equal((await send('notes.md', { ...info, mcpServer: { name: 'pimote', source: 'project' } })).behavior, 'deny');
  assert.equal((await canUseTool('mcp__pimote__unknown', {}, mcp)).behavior, 'deny');
  assert.equal((await send('notes.md')).behavior, 'allow');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].details, /notes.md/);
  const reply = { sessionId: 'target-session', message: 'Two\nlines' };
  assert.equal((await canUseTool('mcp__pimote__pimote_send_message', reply, mcp)).behavior, 'allow');
  assert.match(prompts[1].details, /target-session/);
  assert.ok(prompts[1].details.includes(JSON.stringify(reply.message)));
  const folder = join(open.cwd, 'report');
  await mkdir(folder);
  await symlink(outside, join(folder, 'index.html'));
  assert.equal((await canUseTool('mcp__pimote__pimote_static_host', { slug: 'test', folder }, mcp)).behavior, 'deny');
  open.requestPermission = async () => {
    await rm(join(open.cwd, 'notes.md'));
    await symlink(outside, join(open.cwd, 'notes.md'));
    return true;
  };
  assert.equal((await send('notes.md')).behavior, 'deny');
});

await workerTest('opt-in Bash approves exactly one displayed command and refuses sensitive or hidden input', async (open) => {
  const prompts = [];
  open.requestPermission = async (request) => {
    prompts.push(request);
    return prompts.length === 1;
  };
  open.env = { AGENT_BROWSER_NAMESPACE: 'pi-iso', AGENT_BROWSER_SESSION: 'root', ANTHROPIC_API_KEY: 'override-attempt' };
  open.instructions = '<pimote-docs>Read docs</pimote-docs>';
  const options = isolatedOptions(open, { allowBash: true });
  const bash = (command, extra = {}) => options.canUseTool('Bash', { command, ...extra }, info);
  assert.ok(options.settings.permissions.ask.includes('Bash'));
  assert.equal(options.env.AGENT_BROWSER_NAMESPACE, 'pi-iso');
  assert.equal(options.env.AGENT_BROWSER_SESSION, 'root');
  assert.equal(options.env.ANTHROPIC_API_KEY, 'sk-ant-test');
  assert.match(options.systemPrompt.append, /<pimote-docs>Read docs<\/pimote-docs>/);
  assert.equal(options.sandbox.enabled, true);
  assert.equal(options.sandbox.failIfUnavailable, true);
  assert.equal(options.sandbox.autoAllowBashIfSandboxed, false);
  assert.equal(options.sandbox.allowUnsandboxedCommands, false);
  assert.deepEqual(options.sandbox.credentials.envVars, [{ name: 'ANTHROPIC_API_KEY', mode: 'deny' }]);
  assert.equal(options.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
  const command = 'pwd\nnpm run build';
  assert.deepEqual(await bash(command), { behavior: 'allow' });
  assert.equal(prompts[0].details, command);
  assert.equal((await bash(command)).behavior, 'deny');
  assert.equal((await bash('pwd', { run_in_background: true })).behavior, 'deny');
  assert.equal((await bash('pwd', { dangerouslyDisableSandbox: true })).behavior, 'deny');
  for (const unsafe of ['a'.repeat(5000), 'echo \u202edanger', 'echo fake-grant-secret', 'echo sk-ant-test', 'echo Authorization: Basic ABC']) {
    assert.equal((await bash(unsafe)).behavior, 'deny');
  }
  assert.equal(prompts.length, 2);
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
