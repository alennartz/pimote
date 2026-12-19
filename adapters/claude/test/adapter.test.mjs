import assert from 'node:assert/strict';
import { link, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import extension, { createClaudeExtension } from '../dist/index.js';

function register(factory) {
  const registrations = [];
  factory({ sessions: { registerHarness: (harness) => registrations.push(harness) } });
  return registrations;
}

async function isolated(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pimote-claude-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'workspace');
  await mkdir(cwd);
  const apiKeyFile = join(dir, 'credential');
  const home = join(dir, 'state');
  const options = { cwd, signal: new AbortController().signal, mcpServers: [], emit: () => {}, onExit: () => {}, requestPermission: async () => false };
  return { dir, apiKeyFile, home, options };
}

await test('registers by default and validates explicit overrides without requiring credentials at registration', () => {
  delete process.env.PIMOTE_CLAUDE_API_KEY_FILE;
  assert.equal(register(extension)[0].id, 'claude');
  assert.equal(register(createClaudeExtension())[0].label, 'Claude Agent');
  process.env.PIMOTE_CLAUDE_API_KEY_FILE = '';
  assert.throws(() => register(extension), /absolute/);
  process.env.PIMOTE_CLAUDE_API_KEY_FILE = '/var/lib/demo/api-key';
  process.env.PIMOTE_CLAUDE_ALLOW_BASH = '0';
  process.env.PIMOTE_CLAUDE_MAX_BUDGET_USD = '1';
  const [harness] = register(extension);
  assert.equal(harness.id, 'claude');
  assert.equal(harness.label, 'Claude Agent');
  process.env.PIMOTE_CLAUDE_MAX_BUDGET_USD = '-1';
  assert.throws(() => register(extension), /positive/);
  delete process.env.PIMOTE_CLAUDE_MAX_BUDGET_USD;
  process.env.PIMOTE_CLAUDE_ALLOW_BASH = 'yes';
  assert.throws(() => register(extension), /0 or 1/);
});

await test('rejects relative paths, login tokens, world-readable keys and keys in the workspace before startup', async (t) => {
  const { home, apiKeyFile, options } = await isolated(t);
  const using = (path) => register(createClaudeExtension({ apiKeyFile: path, home }))[0];
  assert.throws(() => using('relative'), /absolute/);
  const token = 'sk-ant-oat01-not-a-key';
  await writeFile(apiKeyFile, token, { mode: 0o600 });
  await assert.rejects(using(apiKeyFile).open(options), (error) => error.message.includes('Console') && !error.message.includes(token));
  await link(apiKeyFile, join(options.cwd, 'linked-key'));
  await assert.rejects(using(apiKeyFile).open(options), /private/);
  const other = apiKeyFile + '-shared';
  await writeFile(other, 'sk-ant-api03-dummy', { mode: 0o644 });
  await assert.rejects(using(other).open(options), /private/);
  const inWorkspace = join(options.cwd, 'unsafe-key');
  await writeFile(inWorkspace, 'sk-ant-api03-dummy', { mode: 0o600 });
  await assert.rejects(using(inWorkspace).open(options), /outside/);
  await symlink(inWorkspace, apiKeyFile + '-link');
  await assert.rejects(using(apiKeyFile + '-link').open(options), /outside/);
});

await test('pre-aborted opens never activate a runtime or read the key', async (t) => {
  const { home, apiKeyFile, options } = await isolated(t);
  const [harness] = register(createClaudeExtension({ home, apiKeyFile }));
  await assert.rejects(harness.open({ ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
});
