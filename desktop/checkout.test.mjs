import { expect, test } from 'bun:test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RepoIndex } from '../server/dist/repo-index.js';
import { WorkspaceRegistry } from '../server/dist/workspace-registry.js';
import { scanWorkspaceModel } from '../server/dist/workspace-model/index.js';
import { captureCheckout, discoverCheckouts } from '../server/dist/session-change-history/git.js';
import { gitInit } from '../tools/manual-test/lib/sandbox.mjs';

test('the Bun server captures a repository baseline and subsequent workspace changes', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'pimote checkout ')));
  try {
    const root = join(home, 'repos');
    const repo = join(root, 'project');
    await gitInit(repo, 'main');
    const registry = new WorkspaceRegistry(new RepoIndex([root]), join(home, 'state'), { tree: () => scanWorkspaceModel({ roots: [root] }) });
    const result = await discoverCheckouts(repo, registry);
    expect(result.kind).toBe('found');
    const [checkout] = result.value;
    const baseline = await captureCheckout(checkout);
    expect(baseline.kind).toBe('available');
    await writeFile(join(repo, 'README.md'), 'Changed during a turn.');
    const current = await captureCheckout(checkout);
    expect(current.kind).toBe('available');
    expect(current.tree).not.toBe(baseline.tree);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
