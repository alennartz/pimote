import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DefaultPackageManager, ProjectTrustStore, SettingsManager, getAgentDir } from '@earendil-works/pi-coding-agent';

const checkout = fileURLToPath(new URL('../../../', import.meta.url));
const scenePrompts = fileURLToPath(new URL('scene-prompts.mjs', import.meta.url));
const resourceTypes = ['extensions', 'skills', 'prompts', 'themes'];

async function packageName(root) {
  try {
    return JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).name;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return undefined;
    }
    throw error;
  }
}

function localPackage(root, name, myPi, spec = {}) {
  if (typeof spec === 'string' && root !== myPi.root && name !== 'pi-genetec') {
    return root;
  }
  const pkg = { source: root };
  for (const key of [...resourceTypes, 'autoload']) {
    if (Object.hasOwn(spec, key)) {
      pkg[key] = spec[key];
    }
  }
  if (root === myPi.root || name === 'pi-genetec') {
    // Pi represents “none enabled” with an empty filter, but adding a negative
    // pattern to that filter would enable every other extension in the package.
    const patterns = pkg.extensions?.length === 0 && pkg.autoload !== false ? ['!**/*'] : [...(pkg.extensions ?? [])];
    if (root === myPi.root) {
      const mock = 'extensions/mock-provider/index.ts';
      pkg.extensions = patterns.filter((p) => !p.startsWith('-') || resolve(root, p.slice(1)) !== join(root, mock));
      pkg.extensions.push(`+${mock}`, '-extensions/llm-gateway/index.ts');
    } else {
      pkg.extensions = [...patterns, '-extensions/genetec/index.ts'];
    }
  }
  return pkg;
}

async function installedPackages(manager, settings, scope, myPi) {
  const packages = [];
  for (const spec of settings.packages ?? []) {
    const root = manager.getInstalledPath(spec.source ?? spec, scope);
    if (!root) {
      continue;
    }
    const name = await packageName(root);
    packages.push(localPackage(name && name === myPi.name ? myPi.root : root, name, myPi, spec));
  }
  return packages;
}

async function writeSettings(dir, settings) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

// Keep standalone Pimote modules in their host scope. Forward imports to the installed code
// so its dependencies resolve in place, without linking its settings directory into HOME.
async function installPimoteExtensions(home) {
  const source = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'pimote', 'extensions');
  const dest = join(home, '.config', 'pimote', 'extensions');
  let entries;
  try {
    entries = await readdir(source, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    const path = join(source, entry.name);
    if (entry.isFile() && /\.[cm]?[jt]s$/u.test(entry.name)) {
      await forwardModule(join(dest, entry.name), path);
    } else if (entry.isDirectory()) {
      const names = await readdir(path);
      const main = names.includes('package.json') && JSON.parse(await readFile(join(path, 'package.json'), 'utf8')).main;
      const index = ['index.ts', 'index.js', 'index.mjs', 'index.cjs', 'index.mts', 'index.cts'].find((name) => names.includes(name));
      const module = typeof main === 'string' ? main : index;
      if (module) {
        const wrapper = join(dest, entry.name, 'index.ts');
        await forwardModule(wrapper, resolve(path, module));
      }
    }
  }
}

async function forwardModule(wrapper, source) {
  await mkdir(dirname(wrapper), { recursive: true });
  await writeFile(wrapper, `export { default } from ${JSON.stringify(source)};\n`, { flag: 'wx' });
}

/** Prepare resources for a fresh sandbox before launching Pimote with an isolated HOME and PI_OFFLINE=1. */
export async function installResources({ home, agentDir, workspaceDir, myPiPath }) {
  const sourceDir = getAgentDir();
  const settings = SettingsManager.create(checkout, sourceDir, { projectTrusted: true });
  const manager = new DefaultPackageManager({ cwd: checkout, agentDir: sourceDir, settingsManager: settings });
  const resolved = await manager.resolve(async () => 'skip');
  const myPi = { root: resolve(myPiPath), name: await packageName(myPiPath) };
  async function resources(scope, config) {
    const result = { packages: await installedPackages(manager, config, scope, myPi) };
    for (const type of resourceTypes) {
      result[type] = resolved[type].flatMap((r) => (r.enabled && r.metadata.scope === scope && r.metadata.origin === 'top-level' ? [r.path] : []));
    }
    result.extensions.push(...(config.extensions ?? []).filter((p) => /^[-+!]builtin:/u.test(p)));
    return result;
  }
  const user = await resources('user', settings.getGlobalSettings());
  const project = await resources('project', settings.getProjectSettings());
  if (![...user.packages, ...project.packages].some((p) => p.source === myPi.root)) {
    user.packages.push(localPackage(myPi.root, myPi.name, myPi));
  }
  user.extensions.push(scenePrompts);
  await writeSettings(agentDir, {
    ...user,
    defaultProvider: 'mock',
    defaultModel: 'mock',
    enabledModels: ['mock/mock'],
    defaultTools: ['+codemode', '+tool_search'],
    defaultProjectTrust: 'never',
  });
  await writeSettings(join(workspaceDir, '.pi'), project);
  new ProjectTrustStore(agentDir).set(workspaceDir, true);
  await installPimoteExtensions(home);
}
