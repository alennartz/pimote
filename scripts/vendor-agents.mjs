import { execFileSync } from 'node:child_process';
import { readFileSync, renameSync } from 'node:fs';
import semver from 'semver';

const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { encoding: 'utf8' });
for (const cwd of ['../p-agents', '../second-brain']) {
  if (execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }).trim()) {
    throw new Error(`Commit changes in ${cwd} before refreshing the Agent runtime.`);
  }
}
npm('--prefix', '../p-agents', 'run', 'bundle');
const manifest = (dir) => JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'));
const { hostDependencies, webDependencies, sources: current } = manifest('../p-agents/dist');
const { dependencies } = manifest('.');
for (const [name, range] of Object.entries({ ...hostDependencies, ...webDependencies })) {
  if (!dependencies[name] || !semver.subset(dependencies[name], range)) {
    throw new Error(`Pimote must depend on ${name}@${range} before refreshing the Agent runtime.`);
  }
}
const [{ filename }] = JSON.parse(npm('pack', '../p-agents/dist', '--pack-destination', 'vendor', '--json'));
renameSync(`vendor/${filename}`, 'vendor/p-agents.tgz');
npm('install', './vendor/p-agents.tgz', '--ignore-scripts', '--no-audit', '--no-fund');
const { sources: installed } = manifest('node_modules/p-agents');
for (const [name, revision] of Object.entries(current)) {
  if (installed[name] !== revision) {
    throw new Error(`Stale ${name} runtime; expected ${revision}`);
  }
  console.log(`${name} ${revision}`);
}
