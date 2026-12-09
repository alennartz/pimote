import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startAntigravitySession } from './antigravity.js';
import type { AntigravitySession, AntigravitySessionOptions } from './antigravity.js';

let cwd: string;
const sessions: Array<AntigravitySession> = [];
const executable = fileURLToPath(new URL('./antigravity-fixture.mjs', import.meta.url));
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'pimote-acp-'));
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.dispose()));
  await rm(cwd, { force: true, recursive: true });
  vi.unstubAllEnvs();
});

async function start(options: Partial<AntigravitySessionOptions> = {}) {
  const session = await startAntigravitySession({ executable, cwd, mcpServers: [], onText: () => {}, ...options });
  sessions.push(session);
  return session;
}

const mcpServers: AntigravitySessionOptions['mcpServers'] = [
  { type: 'http', name: 'pimote', url: 'http://127.0.0.1:1234/mcp', headers: [{ name: 'Authorization', value: 'Bearer fixture' }] },
];

it('refuses to register tools with an agent that does not support HTTP MCP', async () => {
  await writeFile(join(cwd, 'no-http'), '');
  await expect(start({ mcpServers })).rejects.toThrow(/HTTP MCP/);
});

it('passes the cwd and HTTP MCP configuration, then streams multiple turns in the same session', async () => {
  const chunks: Array<string> = [];
  const tools: Array<unknown> = [];
  const session = await start({ mcpServers, onText: (text) => chunks.push(text), onTool: (tool) => tools.push(tool) });
  await session.prompt('config');
  expect(JSON.parse(chunks.join(''))).toMatchObject({ cwd, mcpServers });
  chunks.length = 0;
  expect(await session.prompt('one')).toBe('end_turn');
  expect(await session.prompt('two')).toBe('end_turn');
  expect(chunks.join('')).toBe('one!one two!');
  expect(tools).toContainEqual({ id: 'tool-1', title: 'List guides', status: 'completed' });
});

it('cancels permissions by default', async () => {
  const chunks: Array<string> = [];
  const session = await start({ onText: (text) => chunks.push(text) });
  await session.prompt('permission');
  expect(chunks).toEqual(['cancelled']);
});

it('only honors explicit one-time approval for this session', async () => {
  const chunks: Array<string> = [];
  const consent = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Disconnected'));
  const session = await start({ onText: (text) => chunks.push(text), requestPermission: consent });
  for (const text of ['permission', 'permission', 'permission']) {
    await session.prompt(text);
  }
  const [shown] = consent.mock.calls[0];
  expect(shown.title).toBe('Read a guide');
  expect(JSON.parse(shown.details)).toEqual({ path: 'sessions.md' });
  consent.mockClear();
  for (const text of ['permission other-session', 'permission forever-only']) {
    await session.prompt(text);
  }
  expect(consent).not.toHaveBeenCalled();
  expect(chunks).toEqual(['once', 'cancelled', 'cancelled', 'cancelled', 'cancelled']);
});

it('does not change the login method without opt-in, even with a configured API key', async () => {
  await writeFile(join(cwd, 'auth'), '');
  vi.stubEnv('GEMINI_API_KEY', 'fixture-key');
  await expect(start()).rejects.toMatchObject({ code: -32_000 });
  const session = await start({ authMethod: 'gemini-api-key' });
  expect(await session.prompt('hello')).toBe('end_turn');
});

it('stops an unresponsive startup when its owner aborts', async () => {
  await writeFile(join(cwd, 'stall'), '');
  const controller = new AbortController();
  const starting = start({ signal: controller.signal });
  const rejected = expect(starting).rejects.toThrow();
  const pid = Number(await vi.waitFor(() => readFile(join(cwd, 'pid'), 'utf8')));
  controller.abort();
  await rejected;
  expect(() => process.kill(pid, 0)).toThrow();
});

it('rejects overlapping prompts and ends a pending turn on disposal', async () => {
  const waiting = Promise.withResolvers<void>();
  const session = await start({ onText: () => waiting.resolve() });
  const pending = session.prompt('wait');
  const rejected = expect(pending).rejects.toThrow();
  await waiting.promise;
  await expect(session.prompt('two')).rejects.toThrow(/in progress/);
  await session.dispose();
  await rejected;
  await expect(session.prompt('three')).rejects.toThrow(/closed/);
});

it('reports unexpected transport closure and rejects a pending turn', async () => {
  const lost = Promise.withResolvers<string>();
  const session = await start({ onExit: lost.resolve });
  await expect(session.prompt('exit')).rejects.toThrow();
  expect(await lost.promise).toMatch(/closed/);
});

it('reports a missing executable', async () => {
  await expect(start({ executable: join(cwd, 'absent') })).rejects.toThrow(/ENOENT/);
});
