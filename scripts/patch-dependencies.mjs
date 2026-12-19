#!/usr/bin/env node

import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';

const packageRoot = join(import.meta.dirname, '..');
const patchDir = join(packageRoot, 'patches');

async function listPatchFiles(dir = patchDir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.patch')).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * patch-package names files "<name>+<version>.patch"; scoped packages become
 * "@scope+name+version.patch" (the "/" in the name replaced by "+").
 */
function parsePatchFilename(fileName) {
  const stem = fileName.replace(/\.patch$/, '');
  if (stem.startsWith('@')) {
    const parts = stem.split('+');
    const version = parts.pop();
    return { name: parts.join('/'), version };
  }
  const versionStart = stem.lastIndexOf('+');
  return { name: stem.slice(0, versionStart), version: stem.slice(versionStart + 1) };
}

async function readInstalledVersion(name, targetRoot = packageRoot) {
  const manifestPath = join(targetRoot, 'node_modules', name, 'package.json');
  try {
    const manifest = await readFile(manifestPath, 'utf8');
    return JSON.parse(manifest).version;
  } catch {
    return undefined;
  }
}

async function checkPatchTargets(patchFiles, { packageRoot: targetRoot = packageRoot } = {}) {
  const missing = [];
  const mismatches = [];
  const applicable = [];

  for (const fileName of patchFiles) {
    const { name, version } = parsePatchFilename(fileName);
    const installed = await readInstalledVersion(name, targetRoot);
    if (installed === undefined) {
      missing.push(`[pimote] ${fileName}: ${name}@${version} is not installed`);
      continue;
    }
    if (installed !== version) {
      mismatches.push(`[pimote] ${fileName}: patch targets ${name}@${version}, but installed version is ${installed}`);
      continue;
    }
    applicable.push(fileName);
  }

  return { missing, mismatches, applicable };
}

function runGit(args, { cwd = packageRoot, stdio = 'ignore' } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    stdio,
  });
  if (result.error) {
    throw new Error(`[pimote] Could not run git while applying dependency patches: ${result.error.message}`);
  }
  return result.status === 0;
}

function runGitCaptured(args, { cwd, input } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    input,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`[pimote] Could not run git while repairing dependency patches: ${result.error.message}`);
  }
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function requireGitSuccess(result, action) {
  if (result.status !== 0) {
    const detail = result.stderr.trim();
    throw new Error(`[pimote] ${action}${detail ? `: ${detail}` : ''}`);
  }
}

function patchPath(fileName, targetPatchDir = patchDir) {
  return join(targetPatchDir, fileName);
}

function patchStatus(fileName, { packageRoot: targetRoot = packageRoot, patchDir: targetPatchDir = patchDir } = {}) {
  const path = patchPath(fileName, targetPatchDir);
  const applies = runGit(['apply', '--check', '--whitespace=nowarn', path], { cwd: targetRoot });
  const isApplied = runGit(['apply', '--reverse', '--check', '--whitespace=nowarn', path], { cwd: targetRoot });

  if (applies && isApplied) {
    throw new Error(`[pimote] ${fileName} is both cleanly applicable and cleanly applied`);
  }
  if (applies) {
    return 'pending';
  }
  if (isApplied) {
    return 'applied';
  }
  return 'drifted';
}

function pathsInPatch(patchText, fileName) {
  const paths = [];
  for (const line of patchText.split('\n')) {
    const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (!match) {
      continue;
    }

    const [, oldPath, newPath] = match;
    if (oldPath !== newPath || !oldPath.startsWith('node_modules/')) {
      throw new Error(`[pimote] Cannot safely repair ${fileName}: unsupported patch path ${oldPath} -> ${newPath}`);
    }
    if (oldPath.split('/').includes('..') || oldPath.split('/').includes('.')) {
      throw new Error(`[pimote] Cannot safely repair ${fileName}: invalid patch path ${oldPath}`);
    }
    if (!paths.includes(oldPath)) {
      paths.push(oldPath);
    }
  }

  if (paths.length === 0) {
    throw new Error(`[pimote] Cannot safely repair ${fileName}: patch contains no supported file paths`);
  }
  return paths;
}

async function rejectedHunks(tempRoot) {
  const found = [];
  const visit = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile() && entry.name.endsWith('.rej')) {
        found.push(path);
      }
    }
  };
  await visit(tempRoot);
  return found;
}

async function repairPatch(fileName, targetRoot, targetPatchDir) {
  const path = patchPath(fileName, targetPatchDir);
  const patchText = await readFile(path, 'utf8');
  const patchPaths = pathsInPatch(patchText, fileName);
  const tempRoot = await mkdtemp(join(tmpdir(), 'pimote-patch-repair-'));

  try {
    requireGitSuccess(runGitCaptured(['init', '--quiet'], { cwd: tempRoot }), `Could not prepare a temporary repair workspace for ${fileName}`);
    requireGitSuccess(runGitCaptured(['config', 'core.autocrlf', 'false'], { cwd: tempRoot }), `Could not configure a temporary repair workspace for ${fileName}`);

    for (const patchPath of patchPaths) {
      const source = resolve(targetRoot, patchPath);
      const sourceRelative = relative(resolve(targetRoot), source);
      if (sourceRelative === '..' || sourceRelative.startsWith(`..${sep}`) || isAbsolute(sourceRelative)) {
        throw new Error(`[pimote] Cannot safely repair ${fileName}: patch path escapes the package root`);
      }

      const info = await lstat(source).catch(() => undefined);
      if (!info?.isFile()) {
        throw new Error(`[pimote] Cannot safely repair ${fileName}: target ${patchPath} is not a regular file`);
      }

      const temporary = join(tempRoot, ...patchPath.split('/'));
      await mkdir(join(temporary, '..'), { recursive: true });
      await copyFile(source, temporary);
      await chmod(temporary, info.mode & 0o777);
    }

    requireGitSuccess(runGitCaptured(['add', '--', ...patchPaths], { cwd: tempRoot }), `Could not prepare files for ${fileName}`);

    const probe = runGitCaptured(['apply', '--reject', '--whitespace=nowarn', path], { cwd: tempRoot });
    const rejects = await rejectedHunks(tempRoot);
    if (probe.status !== 0 && probe.status !== 1) {
      requireGitSuccess(probe, `Could not safely repair ${fileName}`);
    }
    if (rejects.length === 0 && probe.status !== 0) {
      requireGitSuccess(probe, `Could not safely repair ${fileName}`);
    }

    for (const rejectPath of rejects) {
      const relativeReject = relative(tempRoot, rejectPath).split(sep).join('/');
      const rejectedTarget = relativeReject.slice(0, -'.rej'.length);
      const content = await readFile(rejectPath, 'utf8');
      const firstLineEnd = content.indexOf('\n');
      const hunks = firstLineEnd < 0 ? '' : content.slice(firstLineEnd + 1);
      if (!hunks.startsWith('@@')) {
        throw new Error(`[pimote] Cannot safely repair ${fileName}: could not inspect rejected hunks for ${rejectedTarget}`);
      }

      const reversePatch = `--- a/${rejectedTarget}\n+++ b/${rejectedTarget}\n${hunks}`;
      const reverseCheck = runGitCaptured(
        ['apply', '--reverse', '--check', '--whitespace=nowarn', '-'],
        { cwd: tempRoot, input: reversePatch },
      );
      if (reverseCheck.status !== 0) {
        throw new Error(`[pimote] ${fileName} has conflicting edits in ${rejectedTarget}; refusing to repair it`);
      }
    }

    const finalCheck = runGitCaptured(
      ['apply', '--reverse', '--check', '--whitespace=nowarn', path],
      { cwd: tempRoot },
    );
    if (finalCheck.status !== 0) {
      throw new Error(`[pimote] ${fileName} remains inconsistent after temporary repair; refusing to change installed files`);
    }

    const delta = runGitCaptured(['diff', '--binary', '--no-ext-diff', '--', ...patchPaths], { cwd: tempRoot });
    requireGitSuccess(delta, `Could not calculate a safe repair for ${fileName}`);
    if (delta.stdout.length === 0) {
      throw new Error(`[pimote] Cannot safely repair ${fileName}: no unapplied patch changes were found`);
    }

    const applied = runGitCaptured(['apply', '--whitespace=nowarn', '-'], { cwd: targetRoot, input: delta.stdout });
    requireGitSuccess(applied, `Could not apply the safe repair for ${fileName}`);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

async function applyPatch(fileName, { packageRoot: targetRoot = packageRoot, patchDir: targetPatchDir = patchDir } = {}) {
  const options = { packageRoot: targetRoot, patchDir: targetPatchDir };
  const status = patchStatus(fileName, options);
  if (status === 'applied') {
    return 'already-applied';
  }

  if (status === 'pending') {
    const result = spawnSync('git', ['apply', '--whitespace=nowarn', patchPath(fileName, targetPatchDir)], {
      cwd: targetRoot,
      stdio: 'inherit',
    });
    if (result.error) {
      throw new Error(`[pimote] Could not run git while applying ${fileName}: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(`[pimote] Could not apply ${fileName}`);
    }
  } else {
    await repairPatch(fileName, targetRoot, targetPatchDir);
  }

  if (patchStatus(fileName, options) !== 'applied') {
    throw new Error(`[pimote] ${fileName} did not become cleanly applied`);
  }
  return status === 'pending' ? 'applied' : 'repaired';
}

async function patchDependencies({ packageRoot: targetRoot = packageRoot, patchDir: targetPatchDir = patchDir } = {}) {
  const patchFiles = await listPatchFiles(targetPatchDir);
  if (patchFiles.length === 0) {
    return [];
  }

  const { missing, mismatches, applicable } = await checkPatchTargets(patchFiles, { packageRoot: targetRoot });
  if (missing.length > 0 || mismatches.length > 0) {
    throw new Error([
      ...missing,
      ...mismatches,
      '[pimote] Dependency patches must target the installed package versions before building.',
    ].join('\n'));
  }

  const outcomes = [];
  for (const fileName of applicable) {
    outcomes.push({ fileName, status: await applyPatch(fileName, { packageRoot: targetRoot, patchDir: targetPatchDir }) });
  }
  return outcomes;
}

async function main() {
  const outcomes = await patchDependencies();
  if (outcomes.length === 0) {
    return;
  }

  for (const { fileName, status } of outcomes) {
    if (status === 'already-applied') {
      continue;
    }
    console.log(`[pimote] ${status} ${fileName}`);
  }

  if (outcomes.every(({ status }) => status === 'already-applied')) {
    console.log('[pimote] dependency patches already applied');
  }
}

export { checkPatchTargets, listPatchFiles, parsePatchFilename, patchDependencies, patchStatus, readInstalledVersion };

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    await main();
  } catch (/** @type {unknown} */ error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
