#!/usr/bin/env node

import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const packageRoot = join(import.meta.dirname, '..');

/** Workspaces whose declared version follows the root package version. */
const syncedWorkspaces = ['server', 'client', join('packages', 'sdk')];

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

/**
 * Copy the root version into each synced workspace and the existing root SDK dependency.
 * Returns one row per workspace so callers can report what moved.
 */
async function syncVersions(rootDir = packageRoot) {
  const rootManifestPath = join(rootDir, 'package.json');
  const root = await readJson(rootManifestPath);
  if (root.dependencies && Object.hasOwn(root.dependencies, '@pimote/sdk') && root.dependencies['@pimote/sdk'] !== root.version) {
    root.dependencies['@pimote/sdk'] = root.version;
    await writeFile(rootManifestPath, JSON.stringify(root, null, 2) + '\n');
  }

  const results = [];
  for (const workspace of syncedWorkspaces) {
    const manifestPath = join(rootDir, workspace, 'package.json');
    const manifest = await readJson(manifestPath);
    if (manifest.version === root.version) {
      results.push({ workspace, changed: false });
      continue;
    }
    const previous = manifest.version;
    manifest.version = root.version;
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    results.push({ workspace, changed: true, previous });
  }
  return results;
}

export { syncedWorkspaces, syncVersions };

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const results = await syncVersions();
    for (const { workspace, changed, previous } of results) {
      if (changed) {
        console.log(`[pimote] ${workspace}: ${previous} -> version synced from root`);
      }
    }
  } catch (/** @type {unknown} */ error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
