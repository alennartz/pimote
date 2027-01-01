import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadAgentExtensions } from './extensions.js';

let folder: string;
beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), 'agent-extras-')));
});
afterEach(() => rm(folder, { recursive: true, force: true }));

it('requires server approval for this canonical folder and exact local extras before running any code', async () => {
  await symlink(folder, join(folder, 'alias'));
  await writeFile(
    join(folder, 'local.ts'),
    `
    import { writeFileSync } from 'node:fs';
    import { defineExtension } from '@earendil-works/pi-durable';
    export default ({ cwd, onClose }) => {
      writeFileSync(cwd + '/event', 'opened');
      onClose(() => writeFileSync(cwd + '/event', 'closed'));
      return defineExtension({ name: 'local' });
    };
  `,
  );
  const local = { extensions: ['local.ts'] };
  const error = await loadAgentExtensions(folder, {}, local).catch(String);
  expect(error).toContain('agents.trustedExtras');
  const digest = String(error).match(/[0-9a-f]{64}/)?.[0];
  expect(digest).toBeDefined();
  const trusted = { trustedExtras: { [folder]: digest! } };
  await expect(loadAgentExtensions(folder, trusted, { ...local, mcpServers: { extra: { command: 'unknown' } } })).rejects.toThrow('Untrusted');
  await expect(readFile(join(folder, 'event'))).rejects.toMatchObject({ code: 'ENOENT' });
  const globalPath = join(folder, 'global.ts');
  await writeFile(globalPath, `export default { name: 'global' };`);
  const host = await loadAgentExtensions(join(folder, 'alias'), { ...trusted, extensions: [globalPath] }, local);
  expect(host.extensions.map((extension) => extension.name)).toEqual(expect.arrayContaining(['global', 'local']));
  expect(await readFile(join(folder, 'event'), 'utf8')).toBe('opened');
  await host.close();
  expect(await readFile(join(folder, 'event'), 'utf8')).toBe('closed');
  await expect(loadAgentExtensions(folder, { ...trusted, extensions: [join(folder, 'local.ts')] }, local)).rejects.toThrow('Duplicate');
  expect(await readFile(join(folder, 'event'), 'utf8')).toBe('closed');
});

it('exposes coding tools, Agent home and configured skills, and live MCP tools to a durable conversation', async () => {
  const skill = join(folder, 'configured');
  const homeSkill = join(folder, '.agents/skills/review');
  for (const [name, dir] of Object.entries({ configured: skill, review: homeSkill, ambient: join(folder, '.pi/skills/ambient') })) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Skill in ${dir}\n---\nRead me.`);
  }
  await writeFile(
    join(folder, 'fixture.cjs'),
    `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id == null) return;
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : method === 'tools/list'
        ? { tools: [{ name: 'greet', inputSchema: { type: 'object', properties: { whom: { type: 'string' } } } }] }
        : { content: [{ type: 'text', text: 'Hello ' + params.arguments.whom }] };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  `,
  );
  const host = await loadAgentExtensions(
    folder,
    {
      skills: [skill],
      mcpServers: { fixture: { command: process.execPath, args: ['fixture.cjs'], cwd: folder, timeout: 3 } },
    },
    {},
  );
  const fake = fauxProvider();
  const models = createModels();
  models.setProvider(fake.provider);
  const registry = createRegistry();
  for (const extension of host.extensions) {
    registry.install(extension);
  }
  const harness = await Harness.open(new MemoryStorage(), { models, registry, env: () => new NodeExecutionEnv({ cwd: folder }) }, context);
  try {
    const { provider, id: modelId } = fake.getModel();
    const thread = await harness.root(context, { agent: { model: { provider, modelId }, extensions: host.extensions, cwd: folder } });
    let prompt: string | undefined;
    fake.setResponses([
      (input) => {
        prompt = JSON.stringify(input.messages);
        return fauxAssistantMessage([fauxToolCall('mcp__fixture__greet', { whom: 'Ada' }), fauxToolCall('write', { path: 'created', content: 'written' })], {
          stopReason: 'toolUse',
        });
      },
      fauxAssistantMessage('Done'),
    ]);
    const submission = await thread.submit({ type: 'input', content: 'Greet and write' }, context);
    expect((await submission.wait(context)).status).toBe('done');
    expect(prompt).toContain(join(skill, 'SKILL.md'));
    expect(prompt).toContain(join(homeSkill, 'SKILL.md'));
    expect(prompt).not.toContain('ambient');
    const messages = (await thread.context(context)).contributions.flat();
    expect(messages).toContainEqual(expect.objectContaining({ role: 'toolResult', toolName: 'mcp__fixture__greet', content: [{ type: 'text', text: 'Hello Ada' }] }));
    expect(await readFile(join(folder, 'created'), 'utf8')).toBe('written');
  } finally {
    await harness.close(context);
    await host.close();
  }
});
