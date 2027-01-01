import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compile } from '@earendil-works/pi-schema';
import { expect, it, onTestFinished, vi } from 'vitest';
import { readAgentConfig, writeAgentConfig } from '../agents/config.js';
import { agentConversationId } from '../agents/id.js';
import { parseConfig } from '../config.js';
import { ConfigRuntime } from '../config-runtime.js';
import { ConversationDirectoryStore } from '../conversations/directory.js';
import type { JsonToolResult } from '../tool-result.js';
import type { ToolRegistry } from './registry.js';
import { registerSettingsTools } from './settings-tools.js';

const secret = 'private-credential';
const sharedMcp = { command: 'demo', env: { API_KEY: secret }, enabled: false };
const localMcp = { url: 'https://example.org/mcp', headers: { Authorization: secret }, enabled: false };
const portraitSvg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8"/></svg>';

async function fixture() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'manager-settings-')));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const folder = join(home, 'ada');
  const managerRoot = join(home, 'manager');
  const configPath = join(home, 'config.json');
  const agentId = agentConversationId(folder);
  for (const path of [folder, managerRoot]) {
    await mkdir(path);
    await writeFile(join(path, 'SOUL.md'), 'Initial instructions.');
  }
  const agents = {
    memory: { enabled: false, idleFlushMs: 999 },
    skills: ['/global'],
    mcpServers: { shared: sharedMcp },
    embedding: { model: 'local', dimensions: 384, apiKeyFile: secret },
    trustedExtras: { '/another-agent': secret },
  };
  const raw = JSON.stringify({ roots: [home], managerRoot, agents });
  await writeFile(configPath, raw);
  const runtime = new ConfigRuntime({ configPath, config: parseConfig(raw, configPath) });
  const directory = new ConversationDirectoryStore({
    stateDir: home,
    managerRoot,
    users: () => ['sam'],
    primary: (path) => path,
    workspaces: async () => [{ path: folder, name: 'Ada', nature: 'agent' }],
  });
  const changed = vi.fn();
  const requester = vi.fn(() => 'sam');
  const tools = new Map<string, Parameters<ToolRegistry['registerTool']>[0]>();
  registerSettingsTools(
    {
      registerTool(tool) {
        tools.set(tool.name, tool);
      },
    },
    {
      runtime,
      changed,
      resolveAgentFolder: async (id) => [folder, managerRoot].find((path) => agentConversationId(path) === id),
      saveAgentIcon: (id, svg) => directory.saveAgentIcon(id, svg),
    },
    requester,
  );
  async function call(name: string, args: unknown, signal?: AbortSignal) {
    const tool = tools.get(name)!;
    const result = await tool.execute('test', args, signal, undefined, { cwd: managerRoot, sessionManager: { getSessionId: () => 'manager', getSessionName: () => 'Manager' } });
    expect(JSON.stringify(result)).not.toContain(secret);
    if (!result.isError) {
      expect(compile(tool.outputSchema!).errors(result.structuredContent)).toEqual([]);
    }
    return result;
  }
  const get = (id = agentId) => call('pimote_get_agent_settings', { agentId: id });
  const update = (previous: JsonToolResult, patch: Record<string, unknown>, signal?: AbortSignal) => {
    const data = previous.structuredContent;
    if (!data || typeof data !== 'object' || !('revision' in data) || !('agentId' in data)) {
      throw new Error(`Expected settings: ${previous.content[0].text}`);
    }
    return call('pimote_update_agent_settings', { agentId: data.agentId, revision: data.revision, ...patch }, signal);
  };
  return { get, update, changed, requester, folder, managerRoot, configPath, agents, runtime };
}

it('merges individual settings by field and resets only explicit overrides, preserving unapproved extras', async () => {
  const { get, update, changed, folder, runtime } = await fixture();
  await writeAgentConfig(folder, { memory: { enabled: true, dreamEnabled: false }, skills: ['./tools'], mcpServers: { local: localMcp } });
  const initial = await get();
  expect(initial.structuredContent).toMatchObject({
    requiresApproval: true,
    instructions: 'Initial instructions.',
    effective: { memory: { enabled: true, idleFlushMs: 999, dreamEnabled: false }, skills: ['/global', './tools'], mcpServers: ['shared', 'local'] },
    overrides: { memory: { enabled: true, dreamEnabled: false }, mcpServers: ['local'] },
  });
  const profile = { name: 'Ada', workspaces: ['~/work/*'], description: 'Design' };
  const saved = await update(initial, { set: { ...profile, memory: { idleFlushMs: 0 } }, reset: ['memory.enabled'], instructions: 'Review designs.' });
  expect(saved.structuredContent).toMatchObject({
    requiresApproval: true,
    effective: { ...profile, memory: { enabled: false, dreamEnabled: false, idleFlushMs: 0 } },
    instructions: 'Review designs.',
  });
  expect(await readAgentConfig(folder)).toEqual({ ...profile, memory: { dreamEnabled: false, idleFlushMs: 0 }, skills: ['./tools'], mcpServers: { local: localMcp } });
  expect(await readFile(join(folder, 'SOUL.md'), 'utf8')).toBe('Review designs.');
  expect(runtime.snapshot().agents?.trustedExtras?.[folder]).toBeUndefined();
  expect(changed).toHaveBeenCalledWith(folder);
  expect((await update(saved, { approveExtras: true })).structuredContent).toMatchObject({ requiresApproval: false });
});

it('changes shared defaults without exposing or replacing installation-only settings', async () => {
  const { get, update, configPath, agents } = await fixture();
  const shared = await get('defaults');
  expect((await update(shared, { instructions: 'Not global' })).isError).toBe(true);
  expect((await update(shared, { set: { extensions: ['/new'] } })).isError).toBe(true);
  const saved = await update(shared, { set: { extensions: ['/new'], memory: { enabled: true } }, approveExtras: true });
  expect(saved.structuredContent).toMatchObject({ agentId: 'defaults', effective: { memory: { enabled: true, idleFlushMs: 999 } } });
  expect(JSON.parse(await readFile(configPath, 'utf8'))).toMatchObject({ agents: { ...agents, memory: { ...agents.memory, enabled: true }, extensions: ['/new'] } });
  expect((await get()).structuredContent).toMatchObject({ effective: { extensions: ['/new'] }, overrides: {} });
  expect((await update(shared, { reset: ['memory.enabled'] })).isError).toBe(true);
});

it('requires approval for extras and applies named MCP changes without leaking credentials on success or error', async () => {
  const { get, update, folder } = await fixture();
  await writeAgentConfig(folder, { mcpServers: { local: localMcp } });
  const current = await get();
  const set = { mcpServersJson: JSON.stringify({ another: sharedMcp }) };
  expect((await update(current, { set })).isError).toBe(true);
  for (const mcpServersJson of [`{${secret}`, JSON.stringify({ another: { url: secret } })]) {
    expect((await update(current, { set: { mcpServersJson }, approveExtras: true })).isError).toBe(true);
  }
  const saved = await update(current, { set, approveExtras: true });
  expect(saved.structuredContent).toMatchObject({ overrides: { mcpServers: ['local', 'another'] }, requiresApproval: false });
  expect((await readAgentConfig(folder)).mcpServers).toEqual({ local: localMcp, another: sharedMcp });
  expect((await update(saved, { reset: ['mcpServers'] })).isError).toBe(true);
  const removed = await update(saved, { set: { mcpServersJson: '{"another":null}' }, approveExtras: true });
  expect(removed.structuredContent).toMatchObject({ overrides: { mcpServers: ['local'] } });
});

it('serializes portraits with policy edits, validates SVG and rejects stale revisions', async () => {
  const { get, update, folder } = await fixture();
  const initial = await get();
  expect((await update(initial, { portraitSvg: '<script/>' })).isError).toBe(true);
  expect((await update(initial, { portraitSvg, instructions: 'Mixed' })).isError).toBe(true);
  const results = await Promise.all([update(initial, { portraitSvg }), update(initial, { set: { web: 'off' } })]);
  expect(results.filter((row) => row.isError)).toHaveLength(1);
  const current = await get();
  const withIcon = (await readAgentConfig(folder)).iconSvg ? current : await update(current, { portraitSvg });
  expect(withIcon.structuredContent).toMatchObject({ portraitRevision: expect.any(String) });
  expect((await readAgentConfig(folder)).iconSvg).toBe(portraitSvg);
  expect((await update(initial, { reset: ['portrait'] })).isError).toBe(true);
  const removed = await update(withIcon, { reset: ['portrait'] });
  expect(removed.isError).not.toBe(true);
  expect((await readAgentConfig(folder)).iconSvg).toBeUndefined();
});

it('requires a requester and rejects invalid targets, hidden fields, ambiguous changes, and cancelled writes', async () => {
  const { get, update, requester, managerRoot, changed } = await fixture();
  expect((await get('/tmp/other')).isError).toBe(true);
  const manager = await get(agentConversationId(managerRoot));
  expect((await update(manager, { set: { name: 'Other' } })).isError).toBe(true);
  const current = await get();
  for (const bad of [{ set: { iconSvg: portraitSvg } }, { set: { trustedExtras: {} } }, { reset: ['missing'] }, { set: { web: 'off' }, reset: ['web'] }]) {
    expect((await update(current, bad)).isError).toBe(true);
  }
  await expect(update(current, { instructions: 'Cancelled' }, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  requester.mockReturnValue('');
  expect((await get()).isError).toBe(true);
  expect((await update(current, { instructions: 'No owner' })).isError).toBe(true);
  expect(changed).not.toHaveBeenCalled();
});
