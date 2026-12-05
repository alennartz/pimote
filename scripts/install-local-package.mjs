#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { access, mkdir, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const __dirname = import.meta.dirname;
const repoRoot = join(__dirname, '..');
const xdgDataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
const deployRoot = process.env.PIMOTE_INSTALL_ROOT || join(xdgDataHome, 'pimote');
const releasesDir = join(deployRoot, 'releases');
const currentLink = join(deployRoot, 'current');
const keepReleases = Number.parseInt(process.env.PIMOTE_KEEP_RELEASES || '3', 10);

function timestamp() {
  return new Date()
    .toISOString()
    .replaceAll(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

async function pathExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function assertBuiltArtifacts() {
  const required = [join(repoRoot, 'client', 'build', 'index.html'), join(repoRoot, 'server', 'dist', 'cli.js'), join(repoRoot, 'packages', 'sdk', 'dist', 'activity', 'index.js')];

  for (const path of required) {
    if (!(await pathExists(path))) {
      throw new Error(`[pimote] Missing build artifact: ${path}\nRun \`npm run build\` first.`);
    }
  }
}

async function assertPatchedPi(piPackageRoot) {
  const sessionPath = join(piPackageRoot, 'dist', 'core', 'agent-session.js');
  const sessionSource = await readFile(sessionPath, 'utf8');
  const settlementMarkers = [
    'try {\n            this._activeAgentRun = undefined;\n            this._cacheWarmer?.onAgentSettled();',
    'finally {\n            this._resolveIdleWaitIfIdle();',
    'catch (error) {\n                try {\n                    await this._emitAgentSettled();',
  ];

  if (settlementMarkers.some((marker) => !sessionSource.includes(marker))) {
    throw new Error(`[pimote] Bundled Pi is not patched: ${sessionPath}`);
  }

  const promptPath = join(piPackageRoot, 'dist', 'core', 'system-prompt.js');
  const promptSource = await readFile(promptPath, 'utf8');
  const preambleMarkers = ['customSections.preamble ??', 'if (!SYSTEM_PROMPT_SECTION_NAME.test(name)) {', 'if (content && name !== "preamble")'];

  if (preambleMarkers.some((marker) => !promptSource.includes(marker)) || promptSource.includes('|| name === "preamble"')) {
    throw new Error(`[pimote] Bundled Pi preamble override is not patched: ${promptPath}`);
  }

  const bundleDirectory = join(piPackageRoot, 'dist', 'bundle', 'chunks');
  const promptBundles = [];
  for (const entry of await readdir(bundleDirectory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) {
      continue;
    }
    const bundlePath = join(bundleDirectory, entry.name);
    const bundleSource = await readFile(bundlePath, 'utf8');
    const start = bundleSource.indexOf('function buildSystemPromptSections(');
    if (start === -1) {
      continue;
    }
    const end = bundleSource.indexOf('function buildSystemPromptState(', start);
    if (end === -1) {
      continue;
    }
    promptBundles.push({ path: bundlePath, source: bundleSource.slice(start, end) });
  }

  if (promptBundles.length !== 1) {
    throw new Error(`[pimote] Could not find one bundled Pi prompt builder under ${bundleDirectory}`);
  }

  const [promptBundle] = promptBundles;
  const bundleMarkers = [
    'if(!SYSTEM_PROMPT_SECTION_NAME.test(name))throw new Error',
    'promptSections.preamble=customSections.preamble??',
    'content&&name!=="preamble"&&(promptSections[name]=content);',
  ];
  if (bundleMarkers.some((marker) => !promptBundle.source.includes(marker)) || promptBundle.source.includes('name==="preamble"')) {
    throw new Error(`[pimote] Bundled Pi CLI preamble override is not patched: ${promptBundle.path}`);
  }
}

function packPackage(cwd) {
  const output = execFileSync('npm', ['pack', '--ignore-scripts', '--silent'], {
    cwd,
    encoding: 'utf8',
  });
  const filename = output.trim().split(/\r?\n/).at(-1);
  if (!filename) {
    throw new Error(`[pimote] npm pack returned no filename for ${cwd}`);
  }
  return filename;
}

function runInherit(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

async function updateCurrentSymlink(target) {
  const tempLink = join(deployRoot, '.current.tmp');
  await rm(tempLink, { recursive: true, force: true });
  await symlink(target, tempLink);
  try {
    await rename(tempLink, currentLink);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
      await rm(currentLink, { recursive: true, force: true });
      await rename(tempLink, currentLink);
      return;
    }
    throw error;
  }
}

async function pruneOldReleases() {
  if (!Number.isInteger(keepReleases) || keepReleases < 1) {
    return;
  }

  const currentTarget = await realpath(currentLink).catch(() => null);
  const entries = await readdir(releasesDir, { withFileTypes: true });
  const releases = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(releasesDir, entry.name))
    .sort()
    .reverse();

  let kept = 0;
  for (const releasePath of releases) {
    const resolved = await realpath(releasePath).catch(() => releasePath);
    if (currentTarget && resolved === currentTarget) {
      kept += 1;
      continue;
    }
    if (kept < keepReleases) {
      kept += 1;
      continue;
    }
    await rm(releasePath, { recursive: true, force: true });
  }
}

async function main() {
  await assertBuiltArtifacts();
  await mkdir(releasesDir, { recursive: true });

  const packageManifest = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  const packageName = packageManifest.name;
  const version = packageManifest.version;
  if (typeof packageName !== 'string' || typeof version !== 'string') {
    throw new Error('[pimote] Root package.json is missing name or version.');
  }

  const tarballFilename = packPackage(repoRoot);
  const tarballPath = join(repoRoot, tarballFilename);
  const releaseDir = join(releasesDir, `${timestamp()}-v${version}`);
  const releasePackageRoot = join(releaseDir, 'node_modules', ...packageName.split('/'));
  const sdkPackageRoot = join(releasePackageRoot, 'node_modules', '@pimote', 'sdk');
  const piPackageRoot = join(releasePackageRoot, 'node_modules', '@earendil-works', 'pi-coding-agent');

  try {
    await mkdir(releaseDir, { recursive: true });
    await writeFile(join(releaseDir, 'package.json'), JSON.stringify({ name: 'pimote-local-install', private: true }, null, 2) + '\n', 'utf8');

    console.log(`[pimote] Installing ${tarballFilename} into ${releaseDir}`);
    runInherit('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-save', '--package-lock=false', tarballPath], releaseDir);

    if (!(await pathExists(join(releasePackageRoot, 'bin', 'pimote.js')))) {
      throw new Error(`[pimote] Installed package is missing ${join(releasePackageRoot, 'bin', 'pimote.js')}`);
    }
    if (!(await pathExists(join(sdkPackageRoot, 'dist', 'activity', 'index.js')))) {
      throw new Error(`[pimote] Installed bundled SDK is missing ${join(sdkPackageRoot, 'dist', 'activity', 'index.js')}`);
    }
    if (!(await pathExists(join(piPackageRoot, 'package.json')))) {
      throw new Error(`[pimote] Installed bundled pi is missing ${join(piPackageRoot, 'package.json')}`);
    }
    await assertPatchedPi(piPackageRoot);

    await updateCurrentSymlink(releaseDir);
    await pruneOldReleases();

    const currentTarget = await readlink(currentLink).catch(() => releaseDir);
    console.log(`[pimote] Installed release: ${releaseDir}`);
    console.log(`[pimote] Current symlink: ${currentLink} -> ${currentTarget}`);
    console.log(`[pimote] Package root: ${releasePackageRoot}`);
  } finally {
    await rm(tarballPath, { force: true });
  }
}

try {
  await main();
} catch (/** @type {unknown} */ error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
