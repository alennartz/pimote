import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { DefaultPackageManager, ProjectTrustStore, SettingsManager } from '@earendil-works/pi-coding-agent';
import { installResources } from './resources.mjs';

async function put(path, text) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

void test('load installed resources and their filters without inheriting the live profile', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'ux-resources-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const host = join(tmp, 'host');
  const source = join(host, 'custom-agent');
  const xdg = join(host, 'custom-config');
  const home = join(tmp, 'child');
  const agentDir = join(home, '.pi', 'agent');
  const workspaceDir = join(home, 'project');
  const myPiPath = join(tmp, 'my-pi');
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  process.env = { PATH: env.PATH, HOME: host, PI_CODING_AGENT_DIR: source, XDG_CONFIG_HOME: xdg, PI_OFFLINE: '1' };

  const pkg = join(source, 'npm', 'node_modules', 'example');
  await put(join(pkg, 'package.json'), JSON.stringify({ name: 'example', version: '1.0.0', pi: { extensions: ['./extensions'], prompts: ['./prompts'] } }));
  for (const name of ['show', 'hide']) {
    await put(join(pkg, 'extensions', `${name}.ts`), 'export default () => {};');
  }
  await put(join(pkg, 'prompts', 'review.md'), 'review');
  const genetec = join(source, 'company-tools');
  await put(join(genetec, 'package.json'), '{"name":"pi-genetec"}');
  await put(join(genetec, 'extensions', 'genetec', 'index.ts'), 'export default () => {};');
  await put(join(source, 'extensions', 'enabled.ts'), 'export default () => {};');
  await put(join(source, 'extensions', 'disabled.ts'), 'export default () => {};');
  await put(join(source, 'auth.json'), 'sensitive');
  await put(join(source, 'sessions', 'real.jsonl'), 'private');
  const oldMyPi = join(source, 'old-my-pi');
  await put(join(oldMyPi, 'package.json'), '{"name":"my-pi"}');
  await put(join(myPiPath, 'package.json'), '{"name":"my-pi"}');
  for (const name of ['mock-provider', 'subagents', 'llm-gateway', 'excluded']) {
    await put(join(myPiPath, 'extensions', name, 'index.ts'), 'export default () => {};');
  }
  await put(
    join(source, 'settings.json'),
    JSON.stringify({
      defaultProvider: 'private-provider',
      defaultModel: 'private-model',
      privateSetting: 'private-value',
      packages: [
        { source: 'npm:example@1.0.0', extensions: ['extensions/show.ts'] },
        { source: './old-my-pi', extensions: ['extensions/subagents/index.ts', 'extensions/llm-gateway/index.ts'] },
        './company-tools',
        'git:github.com/example/not-installed',
      ],
      extensions: ['-extensions/disabled.ts'],
    }),
  );
  await put(join(xdg, 'pimote', 'extensions', 'global.mjs'), 'export default () => "loaded";');
  await put(join(xdg, 'pimote', 'extensions', 'secret.env'), 'sensitive');
  await installResources({ home, agentDir, workspaceDir, myPiPath });

  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.XDG_CONFIG_HOME = join(home, '.config');
  const settings = SettingsManager.create(workspaceDir, agentDir);
  const defaults = settings.getGlobalSettings();
  assert.equal(defaults.defaultProvider, 'mock');
  assert.equal(defaults.defaultModel, 'mock');
  assert.equal(defaults.privateSetting, undefined);
  assert.equal(new ProjectTrustStore(agentDir).get(workspaceDir), true);
  const manager = new DefaultPackageManager({ agentDir, cwd: workspaceDir, settingsManager: settings });
  const resolved = await manager.resolve(async () => assert.fail('sandbox tried to install a package'));
  const extensions = resolved.extensions.filter((r) => r.enabled).map((r) => r.path);
  for (const path of [
    join(pkg, 'extensions', 'show.ts'),
    join(source, 'extensions', 'enabled.ts'),
    join(myPiPath, 'extensions', 'mock-provider', 'index.ts'),
    join(myPiPath, 'extensions', 'subagents', 'index.ts'),
  ]) {
    assert.ok(extensions.includes(path), path);
  }
  assert.ok(extensions.some((path) => path.endsWith('/.pi/extensions/test-ui.ts')));
  assert.ok(extensions.some((path) => path.endsWith('/ux-shots/scene-prompts.mjs')));
  for (const suffix of ['/hide.ts', '/disabled.ts', '/excluded/index.ts', '/llm-gateway/index.ts', '/genetec/index.ts']) {
    assert.ok(!extensions.some((path) => path.endsWith(suffix)), suffix);
  }
  assert.ok(resolved.prompts.some((r) => r.enabled && r.path === join(pkg, 'prompts', 'review.md') && r.metadata.packageRoot === pkg));
  const pimoteDir = join(home, '.config', 'pimote');
  const module = await import(pathToFileURL(join(pimoteDir, 'extensions', 'global.mjs')));
  assert.equal(module.default(), 'loaded');
  for (const path of [join(agentDir, 'auth.json'), join(agentDir, 'sessions', 'real.jsonl'), join(pimoteDir, 'extensions', 'secret.env')]) {
    await assert.rejects(access(path), { code: 'ENOENT' });
  }
  assert.ok(!(await readFile(join(agentDir, 'settings.json'), 'utf8')).includes('private-'));
});
