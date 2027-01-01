import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseConfig } from '../config.js';
import { ConfigRuntime } from '../config-runtime.js';
import { agentConversationId } from './id.js';
import { agentSettings } from './settings.js';
import { loadAgentExtensions } from './extensions.js';
import { readAgentConfig } from './config.js';

let home: string;
let folder: string;
let path: string;
let runtime: ConfigRuntime;
let models: ModelRuntime;
const embedding = { model: 'local', dimensions: 384, cacheDir: './cache' };

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'agent-settings-')));
  folder = join(home, 'reviewer');
  path = join(home, 'config.json');
  await mkdir(folder);
  await writeFile(join(folder, 'SOUL.md'), 'Review designs.');
  const content = JSON.stringify({ roots: [home], agents: { embedding }, appName: 'Personal' });
  await writeFile(path, content);
  runtime = new ConfigRuntime({ configPath: path, config: parseConfig(content, path) });
  vi.stubEnv('PI_CODING_AGENT_DIR', join(home, 'pi'));
  models = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await models.dispose();
  await rm(home, { recursive: true, force: true });
});

const get = () => agentSettings(runtime, models, { type: 'get_agent_settings', agentId: agentConversationId(folder) }, folder);

it('saves defaults and sparse overrides independently without replacing installation settings or stale drafts', async () => {
  const initial = await get();
  const global = await agentSettings(runtime, models, { type: 'get_agent_settings' });
  const master = { type: 'save_agent_settings', revision: global.revision, settings: { subagents: { maxConcurrent: 5 }, memory: { enabled: false } } } as const;
  const local = {
    type: 'save_agent_settings' as const,
    agentId: initial.agentId,
    revision: initial.revision,
    soul: 'Review interfaces.',
    settings: { workspaces: ['**/design'], subagents: { maxDepth: 3 } },
  };
  await Promise.all([agentSettings(runtime, models, master), agentSettings(runtime, models, local, folder)]);
  expect(await get()).toMatchObject({ settings: local.settings, defaults: master.settings, soul: local.soul });
  expect(await readAgentConfig(folder)).toEqual(local.settings);
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ roots: [home], appName: 'Personal', agents: { embedding, ...master.settings } });
  await expect(agentSettings(runtime, models, { ...master, settings: {} })).rejects.toThrow(/changed/);
  await expect(agentSettings(runtime, models, { ...local, settings: {} }, folder)).rejects.toThrow(/changed/);
  const current = await get();
  await expect(agentSettings(runtime, models, { ...local, revision: current.revision, settings: { subagents: { maxDepth: 0 } }, soul: 'Invalid' }, folder)).rejects.toThrow();
  expect((await get()).soul).toBe(local.soul);
});

it('keeps profile icons separate from settings drafts', async () => {
  const { agentId, revision } = await get();
  const iconSvg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8"/></svg>';
  await mkdir(join(folder, '.pimote'));
  await writeFile(join(folder, '.pimote', 'agent.json'), JSON.stringify({ iconSvg }));
  const settings = { name: 'Mira' };
  const command = { type: 'save_agent_settings' as const, agentId, revision, settings };
  const saved = await agentSettings(runtime, models, command, folder);
  expect(saved.settings).toEqual(settings);
  expect(await readAgentConfig(folder)).toEqual({ ...settings, iconSvg });
  const patch = { ...settings, iconSvg: 'not an icon' };
  await expect(agentSettings(runtime, models, { ...command, revision: saved.revision, settings: patch }, folder)).rejects.toThrow(/icon/);
});

it('trusts only the exact extras reviewed in the editor, even after external changes or an unrelated profile save', async () => {
  const { agentId, revision } = await get();
  const command = { type: 'save_agent_settings', agentId, revision, approveExtras: true, settings: { mcpServers: { demo: { command: 'example', enabled: false } } } } as const;
  const saved = await agentSettings(runtime, models, command, folder);
  const open = async () => loadAgentExtensions(folder, runtime.snapshot().agents ?? {}, await readAgentConfig(folder));
  await (await open()).close();
  await writeFile(join(folder, '.pimote', 'agent.json'), JSON.stringify({ mcpServers: { demo: { command: 'different', enabled: false } } }));
  await expect(agentSettings(runtime, models, { ...command, revision: saved.revision }, folder)).rejects.toThrow(/changed/);
  const external = await get();
  expect(external.requiresApproval).toBe(true);
  const profile = await agentSettings(
    runtime,
    models,
    { ...command, revision: external.revision, approveExtras: false, settings: { ...external.settings, name: 'Tester' } },
    folder,
  );
  await expect(open()).rejects.toThrow('Untrusted');
  const approved = await agentSettings(runtime, models, { ...command, revision: profile.revision, settings: profile.settings }, folder);
  expect(approved.requiresApproval).toBe(false);
  await (await open()).close();
  await agentSettings(runtime, models, { ...command, revision: approved.revision, settings: {} }, folder);
  expect(runtime.snapshot().agents?.trustedExtras?.[folder]).toBeUndefined();
});

it('keeps the original draft retryable when an approval cannot be written', async () => {
  const initial = await get();
  const content = await readFile(path, 'utf8');
  const unavailable = new ConfigRuntime({ configPath: home, config: runtime.snapshot(), reader: { read: async () => content } });
  const save = {
    type: 'save_agent_settings' as const,
    agentId: initial.agentId,
    revision: initial.revision,
    soul: 'New instructions',
    settings: { skills: ['design'] },
    approveExtras: true,
  };
  await expect(agentSettings(unavailable, models, save, folder)).rejects.toThrow('Not a regular file');
  expect((await get()).revision).toBe(initial.revision);
  await expect(agentSettings(runtime, models, save, folder)).resolves.toMatchObject({ soul: save.soul, settings: save.settings, requiresApproval: false });
});

it('refuses an unknown Agent or a linked settings directory rather than reading or approving it', async () => {
  await expect(agentSettings(runtime, models, { type: 'get_agent_settings', agentId: agentConversationId(home) }, folder)).rejects.toThrow('Agent not found');
  await symlink(home, join(folder, '.pimote'));
  await expect(get()).rejects.toThrow('Cannot read');
});
