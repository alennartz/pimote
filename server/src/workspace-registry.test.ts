import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm, readdir, lstat, readlink, readFile, symlink, writeFile, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import type { WorkspaceInfo, RepoInfo } from '../../shared/dist/index.js';
import { WorkspaceRegistry, enrichActiveConversationCounts } from './workspace-registry.js';
import { RepoIndex } from './repo-index.js';
import { WorkspaceListing } from './workspace-listing.js';
import { scanWorkspaceModel } from './workspace-model/index.js';
import type { WorkspaceModelPort } from './manager/types.js';

const execFileAsync = promisify(execFile);

let tempDir: string;
let storeDir: string;
let rootDir: string;
let repoA: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'workspace-registry-test-'));
  storeDir = join(tempDir, 'registry');
  rootDir = join(tempDir, 'root');
  repoA = join(rootDir, 'repo-a');
  await mkdir(rootDir, { recursive: true });
  await initRepo(repoA);
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function initRepo(repoPath: string): Promise<void> {
  await mkdir(repoPath, { recursive: true });
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  const gitArgs = ['-c', 'init.defaultBranch=main', '-c', 'user.name=t', '-c', 'user.email=t@t'];
  await execFileAsync('git', [...gitArgs, 'init'], { cwd: repoPath, env });
  await execFileAsync('git', [...gitArgs, 'commit', '--allow-empty', '-m', 'init'], { cwd: repoPath, env });
}

async function makeAgent(dirName: string): Promise<string> {
  const path = join(rootDir, dirName);
  await mkdir(join(path, '.pimote'), { recursive: true });
  await writeFile(join(path, 'SOUL.md'), 'Greet everyone.');
  await writeFile(join(path, '.pimote', 'agent.json'), JSON.stringify({ name: 'Friendly', description: 'Greets everyone' }));
  return path;
}

function makeIndex(): RepoIndex {
  return new RepoIndex([rootDir], { now: () => 0, ttlMs: 1_000_000, statusTtlMs: 1_000_000 });
}

/** The on-demand workspace-tree port: a fresh sparse scan per call (no shared cache). */
function makeTree(): WorkspaceModelPort {
  return { tree: () => scanWorkspaceModel({ roots: [rootDir] }) };
}

function makeRegistry(index: RepoIndex = makeIndex()): WorkspaceRegistry {
  return new WorkspaceRegistry(index, storeDir, makeTree());
}

/** Hand-written persistence document (legacy and new shapes). */
async function writeRegistryDocument(document: unknown): Promise<void> {
  await mkdir(storeDir, { recursive: true });
  await writeFile(join(storeDir, 'registry.json'), JSON.stringify(document), 'utf8');
}

async function readRegistryDocument(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(storeDir, 'registry.json'), 'utf8')) as Record<string, unknown>;
}

async function findRow(registry: WorkspaceRegistry, path: string): Promise<WorkspaceInfo | undefined> {
  return (await registry.list()).find((workspace) => workspace.path === path);
}

/** A symlink inside `workspaceDir` pointing at `target`, if any. */
async function findSymlinkTo(workspaceDir: string, target: string): Promise<string | undefined> {
  for (const entry of await readdir(workspaceDir)) {
    const full = join(workspaceDir, entry);
    const info = await lstat(full);
    if (info.isSymbolicLink() && (await readlink(full)) === target) {
      return full;
    }
  }
  return undefined;
}

describe('WorkspaceRegistry.list() — scan rows', () => {
  it('lists every discovered repository with required defaults', async () => {
    const workspace = await findRow(makeRegistry(), repoA);

    expect(workspace).toEqual({
      path: repoA,
      folderPath: [rootDir],
      name: 'repo-a',
      nature: 'code',
      shortcutCount: 0,
      favorite: false,
      archived: false,
      tags: [],
      missing: false,
      repo: { path: repoA, name: 'repo-a', branch: 'main', dirty: false, ahead: 0, behind: 0 },
      activeConversationCount: 0,
      externalProcessCount: 0,
    });
  });

  it('lists agents with agent metadata and basename entry names', async () => {
    const agentPath = await makeAgent('agent-one');
    const workspace = await findRow(makeRegistry(), agentPath);

    expect(workspace).toMatchObject({
      path: agentPath,
      name: 'agent-one',
      nature: 'agent',
      agent: { name: 'Friendly', description: 'Greets everyone' },
      shortcutCount: 0,
    });
    // Agents never carry own repo facts.
    expect(workspace?.repo).toBeUndefined();
  });

  it('lists workspaces reached through a branch shortcut without making the branch a hub member', async () => {
    const group = join(tempDir, 'external');
    const nested = join(group, 'team');
    await initRepo(join(nested, 'app'));
    await initRepo(join(nested, 'api'));
    await symlink(group, join(repoA, 'external'));

    const rows = await makeRegistry().listLazy();
    expect(rows.map((row) => row.path).sort()).toEqual([repoA, join(nested, 'app'), join(nested, 'api')].sort());
    expect(rows.find((row) => row.path === repoA)?.shortcutCount).toBe(0);
    expect(rows.filter((row) => row.path !== repoA).map((row) => row.folderPath)).toEqual([[], []]);
  });

  it('places one canonical row at its direct scan reach even when a shortcut was encountered first', async () => {
    const outside = join(tempDir, 'outside');
    const direct = join(tempDir, 'alias');
    const app = join(outside, 'team', 'tools', 'app');
    await initRepo(app);
    await symlink(app, join(repoA, 'shortcut'));
    await symlink(outside, direct);
    const index = new RepoIndex([repoA, relative(process.cwd(), direct)]);
    const registry = new WorkspaceRegistry(index, storeDir, index);

    expect(await registry.listLazy()).toMatchObject([
      { path: app, folderPath: [direct, 'team', 'tools'] },
      { path: repoA, folderPath: [] },
    ]);
  });

  it('serves promised source folders and emits folder-only moves under the same pinned order', async () => {
    const team = join(tempDir, 'team');
    const work = join(team, 'work');
    const repo = { kind: 'repo' as const, path: join(work, 'api'), name: 'api', branch: null, dirty: false, ahead: 0, behind: 0 };
    const hub = { kind: 'hub' as const, path: join(work, 'hub'), name: 'hub', memberPaths: [repo.path] };
    const index = new RepoIndex([]);
    await index.replaceUserSources([
      {
        id: 'team',
        list: async () => [{ kind: 'folder', path: team, children: [{ kind: 'folder', path: work, children: [repo, hub] }] }],
      },
    ]);
    const registry = new WorkspaceRegistry(index, storeDir, index);
    const listing = new WorkspaceListing({
      listRows: () => registry.listLazy(),
      enrichRows: (rows) => registry.enrichRows(rows),
      conversationSummaries: { listMany: async () => new Map() },
      archivedLookup: () => new Map(),
      listLiveConversations: () => [],
    });
    const first = await listing.query({});
    expect(first.rows).toMatchObject([
      { path: repo.path, folderPath: [team, 'work'], missing: true },
      { path: hub.path, folderPath: [team, 'work'], missing: true },
    ]);

    const deltas: Array<ReturnType<WorkspaceListing['buildDelta']>> = [];
    index.setOnRefreshed(({ changedPaths, removedPaths }) => deltas.push(listing.buildDelta(changedPaths, removedPaths)));
    await index.replaceUserSources([{ id: 'team', list: async () => [repo, hub] }]);
    const moved = [
      { path: repo.path, folderPath: [] },
      { path: hub.path, folderPath: [] },
    ];
    expect(await Promise.all(deltas)).toMatchObject([{ changed: moved, removedPaths: [] }]);
    expect((await listing.query({ token: first.orderToken })).rows).toMatchObject(moved);
  });

  it('sets shortcutCount from first-discovery immediate shortcut children', async () => {
    const withShortcut = join(rootDir, 'with-shortcut');
    await initRepo(withShortcut);
    await execFileAsync('ln', ['-s', repoA, join(withShortcut, 'link')]);

    const workspace = await findRow(makeRegistry(), withShortcut);
    expect(workspace?.shortcutCount).toBe(1);
    // The linked repo keeps its own plain row.
    expect((await findRow(makeRegistry(), repoA))?.shortcutCount).toBe(0);
  });

  it('sorts favorites first, then by name', async () => {
    const repoB = join(rootDir, 'repo-b');
    await initRepo(repoB);

    const registry = makeRegistry();
    expect((await registry.list()).map((p) => p.path)).toEqual([repoA, repoB]);

    await registry.update({ workspacePath: repoB, favorite: true });

    expect((await registry.list()).map((p) => p.path)).toEqual([repoB, repoA]);
  });
});

describe('WorkspaceRegistry.update()', () => {
  it('curates code and agent rows and rejects unknown paths', async () => {
    const agentPath = await makeAgent('agent-one');
    const registry = makeRegistry();

    await registry.update({ workspacePath: repoA, favorite: true, archived: true });
    await registry.update({ workspacePath: agentPath, favorite: true, addTags: ['voice'] });

    const code = await findRow(registry, repoA);
    expect(code?.favorite).toBe(true);
    expect(code?.archived).toBe(true);
    expect(code?.userTags).toBeUndefined();

    const agent = await findRow(registry, agentPath);
    expect(agent?.favorite).toBe(true);
    expect(agent?.tags).toEqual(['voice']);
    expect(agent?.userTags).toEqual(['voice']);

    await expect(registry.update({ workspacePath: join(tempDir, 'ghost'), favorite: true })).rejects.toThrow();
  });

  it('validates updates with identity rows without probing git status', async () => {
    const registry = makeRegistry();

    await registry.update({ workspacePath: repoA, favorite: true });

    const row = (await registry.listLazy()).find((workspace) => workspace.path === repoA);
    expect(row?.repo?.branch).toBeNull();
    expect(row?.repo?.dirty).toBe(false);
  });

  it('accepts source-listed and registry paths', async () => {
    const sourceRepo = join(rootDir, 'src-repo');
    const index = makeIndex();
    index.registerSource({ id: 'src', list: async () => [{ kind: 'repo', path: sourceRepo, name: 'src-repo', branch: null, dirty: false, ahead: 0, behind: 0 }] });
    const registry = makeRegistry(index);
    const { path: hubPath } = await registry.createHub({ name: 'hub', root: rootDir, memberPaths: [repoA] });

    await registry.update({ workspacePath: sourceRepo, favorite: true });
    await registry.update({ workspacePath: hubPath, favorite: true });

    expect((await findRow(registry, sourceRepo))?.favorite).toBe(true);
    expect((await findRow(registry, hubPath))?.favorite).toBe(true);
  });

  it('addTags/removeTags round-trip as user tags at the workspace path', async () => {
    const registry = makeRegistry();
    await registry.createHub({ name: 'tagged', root: rootDir, memberPaths: [] });
    const path = join(rootDir, 'tagged');

    await registry.update({ workspacePath: path, addTags: ['client', '  urgent  ', ''] });
    let workspace = await findRow(registry, path);
    expect(workspace?.tags).toEqual(['client', 'urgent']);
    expect(workspace?.userTags).toEqual(['client', 'urgent']);

    await registry.update({ workspacePath: path, removeTags: ['client'] });
    workspace = await findRow(registry, path);
    expect(workspace?.tags).toEqual(['urgent']);
    expect(workspace?.userTags).toEqual(['urgent']);
  });

  it('hubs inherit member tags; userTags are own-path only', async () => {
    const member = join(rootDir, 'member');
    await initRepo(member);
    const registry = makeRegistry();
    await registry.update({ workspacePath: member, addTags: ['legacy'] });

    await registry.createHub({ name: 'group', root: rootDir, memberPaths: [member] });
    const group = await findRow(registry, join(rootDir, 'group'));
    expect(group?.tags).toContain('legacy');
    // The member itself carries it too; the group's own user tags do not.
    expect(group?.userTags ?? []).not.toContain('legacy');
  });

  it('source-contributed tags merge in and are not user-removable', async () => {
    const index = makeIndex();
    index.registerSource({
      id: 'src',
      list: async () => [{ kind: 'repo', path: join(rootDir, 'src-repo'), name: 'src-repo', branch: 'main', dirty: false, ahead: 0, behind: 0, tags: ['from-source'] }],
    });
    const registry = makeRegistry(index);
    const path = join(rootDir, 'src-repo');

    await registry.update({ workspacePath: path, addTags: ['mine'], removeTags: ['from-source'] });
    const workspace = await findRow(registry, path);
    expect(workspace?.tags).toEqual(['from-source', 'mine']);
    expect(workspace?.userTags).toEqual(['mine']);
  });

  it('surfaces a source-listed agent outside the scan roots as an Agent row', async () => {
    const agentHome = join(tempDir, 'external-agent');
    await mkdir(join(agentHome, '.pimote'), { recursive: true });
    await writeFile(join(agentHome, 'SOUL.md'), 'Design.');
    await writeFile(join(agentHome, '.pimote', 'agent.json'), JSON.stringify({ name: 'Ada', description: 'Builds bridges' }));

    const index = makeIndex();
    index.registerSource({
      id: 'src',
      list: async () => [
        {
          kind: 'folder',
          path: tempDir,
          children: [
            { kind: 'agent', path: agentHome, tags: ['from-source'] },
            { kind: 'agent', path: join(tempDir, 'absent') },
          ],
        },
      ],
    });
    const registry = makeRegistry(index);

    expect(await findRow(registry, join(tempDir, 'absent'))).toBeUndefined();
    const row = await findRow(registry, agentHome);
    expect(row).toMatchObject({
      path: agentHome,
      name: 'external-agent',
      nature: 'agent',
      agent: { name: 'Ada', description: 'Builds bridges' },
      missing: false,
    });
    expect(row?.tags).toEqual(['from-source']);
    // Excluded from the repo view only.
    expect((await index.list()).map((r) => r.path)).not.toContain(agentHome);
  });
});

describe('hub rows and path collisions', () => {
  function makeIndexWithHubs(hubs: Array<{ path: string; name: string; memberPaths: Array<string>; tags?: Array<string> }>): RepoIndex {
    const index = makeIndex();
    index.registerSource({ id: 'test-source', list: async () => hubs.map((h) => ({ kind: 'hub' as const, ...h })) });
    return index;
  }

  it('recognizes an Agent even when a workspace source promises a hub outside the scan roots', async () => {
    const path = join(tempDir, 'external-agent');
    await initRepo(path);
    await writeFile(join(path, 'SOUL.md'), 'Coordinate.');
    const registry = makeRegistry(makeIndexWithHubs([{ path, name: 'external-agent', memberPaths: [repoA], tags: ['external'] }]));
    const agent = await findRow(registry, path);
    expect(agent).toMatchObject({ nature: 'agent', agent: {}, shortcutCount: 0, tags: ['external'] });
    expect(agent?.hub).toBeUndefined();
    expect(agent?.members).toBeUndefined();
    expect(agent?.repos).toBeUndefined();
  });

  it('source-listed hubs resolve members to git chips or missing placeholders', async () => {
    const memberRepo = join(rootDir, 'member');
    await initRepo(memberRepo);
    const virtualMember = join(rootDir, 'not-created-yet');
    const hubPath = join(rootDir, 'group');
    const registry = makeRegistry(makeIndexWithHubs([{ path: hubPath, name: 'group', memberPaths: [memberRepo, virtualMember] }]));

    const group = await findRow(registry, hubPath);
    // The hub itself is absent on disk.
    expect(group?.missing).toBe(true);
    expect(group?.nature).toBe('code');
    const members: Array<RepoInfo> = group?.repos ?? [];
    expect(members.find((m) => m.path === memberRepo)?.branch).toBe('main');
    expect(members.find((m) => m.path === virtualMember)?.missing).toBe(true);
  });

  it('keeps membership when discovery sees a hub first', async () => {
    const first = makeRegistry();
    const { path: hubPath } = await first.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA] });

    // A fresh instance re-discovers from scratch: the hub is scanned as a code
    // workspace (it is a git repo now), and the scanned row is enriched with the
    // persisted membership instead of losing it.
    const second = makeRegistry();
    const workspace = await findRow(second, hubPath);
    expect(workspace?.nature).toBe('code');
    expect(workspace?.name).toBe('multi');
    expect(workspace?.repos?.map((r) => r.path)).toContain(repoA);
    expect(workspace?.shortcutCount).toBe(1);
  });

  it('scanned hub shape wins over source member promises on a path collision', async () => {
    const repoB = join(rootDir, 'repo-b');
    await initRepo(repoB);
    const hubPath = join(rootDir, 'from-user');
    const index = makeIndex();
    index.registerSource({
      id: 'test-source',
      list: async () => [{ kind: 'hub' as const, path: hubPath, name: 'from-source', memberPaths: [repoB] }],
    });
    const registry = makeRegistry(index);

    // A user-created hub at the same path the source lists.
    await registry.createHub({ name: 'from-user', root: rootDir, memberPaths: [repoA] });

    const shared = (await registry.list()).filter((workspace) => workspace.path === hubPath);
    expect(shared).toHaveLength(1);
    expect(shared[0].name).toBe('from-user');
    // The on-disk symlink inventory wins over the source's member promise.
    expect(shared[0].repos?.map((r) => r.path)).toEqual([repoA]);
  });

  it('source hubs are derived; a materialized hub stays through its on-disk shape', async () => {
    let clock = 0;
    let hubs: Array<{ path: string; name: string; memberPaths: Array<string> }> = [{ path: join(rootDir, 'ghost'), name: 'ghost', memberPaths: [] }];
    const index = new RepoIndex([rootDir], { now: () => clock, ttlMs: 1_000_000, statusTtlMs: 1_000_000 });
    index.registerSource({
      id: 'test-source',
      list: async () => hubs.map((h) => ({ kind: 'hub' as const, ...h })),
    });
    const registry = makeRegistry(index);
    await registry.createHub({ name: 'materialized', root: rootDir, memberPaths: [repoA] });

    expect((await registry.list()).some((p) => p.name === 'ghost')).toBe(true);

    hubs = [];
    clock += 1_000_001; // TTL miss: the stale view is served, a background refresh re-runs the source
    expect((await registry.list()).map((p) => p.name)).toContain('ghost');

    await index.whenRefreshed();
    const names = (await registry.list()).map((p) => p.name);
    expect(names).toContain('materialized');
    expect(names).not.toContain('ghost');
  });
});

describe('missing rows', () => {
  it('source-listed repos absent on disk get missing: true and stay curatable', async () => {
    const ghostRepo = join(rootDir, 'ghost-repo');
    const index = makeIndex();
    index.registerSource({ id: 'src', list: async () => [{ kind: 'repo', path: ghostRepo, name: 'ghost-repo', branch: null, dirty: false, ahead: 0, behind: 0 }] });
    const registry = makeRegistry(index);

    const workspace = await findRow(registry, ghostRepo);
    expect(workspace).toMatchObject({ path: ghostRepo, name: 'ghost-repo', nature: 'code', shortcutCount: 0, missing: true });

    await registry.update({ workspacePath: ghostRepo, favorite: true });
    expect((await findRow(registry, ghostRepo))?.favorite).toBe(true);
  });

  it('legacy hub records do not manufacture missing rows', async () => {
    await writeRegistryDocument({ version: 1, multiRepo: [{ path: join(rootDir, 'gone'), name: 'gone', memberPaths: [] }], overrides: {} });

    const workspace = await findRow(makeRegistry(), join(rootDir, 'gone'));
    expect(workspace).toBeUndefined();
  });

  it('orphaned curation overrides alone produce no row', async () => {
    await writeRegistryDocument({ version: 1, hubs: [], overrides: { [join(tempDir, 'ghost')]: { favorite: true, tags: ['orphan'] } } });

    const rows = await makeRegistry().list();
    expect(rows.map((workspace) => workspace.path)).not.toContain(join(tempDir, 'ghost'));
  });
});

describe('legacy hub records', () => {
  it('do not turn an unshaped workspace into a hub', async () => {
    const hubPath = join(rootDir, 'legacy-hub');
    await mkdir(hubPath, { recursive: true });
    await writeRegistryDocument({ version: 1, multiRepo: [{ path: hubPath, name: 'legacy-hub', memberPaths: [repoA] }], overrides: {} });

    const before = await readdir(hubPath);
    const registry = makeRegistry();
    expect(await findRow(registry, hubPath)).toBeUndefined();
    await registry.list();
    expect(await readdir(hubPath)).toEqual(before);
    expect(existsSync(join(hubPath, '.git'))).toBe(false);
  });
});

describe('WorkspaceRegistry persistence', () => {
  it('ignores legacy hub lists and drops them on the next curation write', async () => {
    const legacyOnly = join(rootDir, 'legacy-only');
    await writeRegistryDocument({
      version: 1,
      multiRepo: [{ path: legacyOnly, name: 'legacy-only', memberPaths: [repoA] }],
      hubs: [{ path: join(rootDir, 'hub-key'), name: 'hub-key', memberPaths: [repoA] }],
      overrides: { [repoA]: { favorite: true, tags: ['keep'], order: 3 } },
    });

    const registry = makeRegistry();
    expect(await findRow(registry, legacyOnly)).toBeUndefined();
    await registry.update({ workspacePath: repoA, addTags: ['more'] });

    const document = await readRegistryDocument();
    expect(document.multiRepo).toBeUndefined();
    expect(document.hubs).toBeUndefined();
    expect(document.overrides).toEqual({ [repoA]: { favorite: true, tags: ['keep', 'more'] } });
  });

  it('persists curation overrides across registry instances', async () => {
    const first = makeRegistry();
    await first.update({ workspacePath: repoA, favorite: true, archived: true });

    const workspace = await findRow(makeRegistry(), repoA);
    expect(workspace?.favorite).toBe(true);
    expect(workspace?.archived).toBe(true);
  });

  it('recovers after a failed write: the cached document is dropped and later mutations re-read', async () => {
    const registry = makeRegistry();
    await registry.update({ workspacePath: repoA, favorite: true });

    await chmod(storeDir, 0o555); // registry.json cannot be written
    try {
      await expect(registry.update({ workspacePath: repoA, favorite: false })).rejects.toThrow();
    } finally {
      await chmod(storeDir, 0o755);
    }

    // The failed mutation must not linger in memory.
    expect((await findRow(registry, repoA))?.favorite).toBe(true);

    // A later mutation re-reads the persisted state and succeeds.
    await registry.update({ workspacePath: repoA, favorite: false });
    expect((await findRow(makeRegistry(), repoA))?.favorite).toBe(false);
  });

  it('serializes concurrent mutations', async () => {
    const registry = makeRegistry();
    await Promise.all([
      registry.update({ workspacePath: repoA, favorite: true }),
      registry.update({ workspacePath: repoA, addTags: ['queued'] }),
      registry.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA] }),
    ]);

    const rows = await makeRegistry().list();
    const repo = rows.find((workspace) => workspace.path === repoA);
    expect(repo?.favorite).toBe(true);
    expect(repo?.tags).toEqual(['queued']);
    expect(rows.some((workspace) => workspace.name === 'multi')).toBe(true);
  });
});

describe('WorkspaceRegistry.createHub()', () => {
  it('returns the canonical identity when the root is a symlink alias', async () => {
    const aliasRoot = join(tempDir, 'alias-root');
    await symlink(rootDir, aliasRoot);

    const registry = makeRegistry();
    const created = await registry.createHub({ name: 'multi', root: aliasRoot, memberPaths: [repoA] });

    // Discovery identifies workspaces by their real path: the created shape
    // is the row identity even when the configured root is a symlink alias.
    expect(created.path).toBe(join(rootDir, 'multi'));
    const rows = (await registry.list()).filter((workspace) => workspace.name === 'multi');
    expect(rows).toHaveLength(1);
    expect(rows[0].path).toBe(join(rootDir, 'multi'));
    expect(rows[0].repos?.map((r) => r.path)).toEqual([repoA]);
  });

  it('returns its canonical path and discovers the complete row from disk', async () => {
    const registry = makeRegistry();
    const created = await registry.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA] });

    expect(created).toEqual({ path: join(rootDir, 'multi') });
    const row = await findRow(registry, created.path);
    expect(row).toMatchObject({
      path: join(rootDir, 'multi'),
      name: 'multi',
      nature: 'code',
      shortcutCount: 1,
      repos: [{ path: repoA, name: 'repo-a', branch: 'main', dirty: false, ahead: 0, behind: 0 }],
      members: [{ path: repoA, name: 'repo-a', nature: 'code' }],
    });
  });

  it('creates a hub with symlinked members, a generated AGENTS.md, a git repo, and ignored member links', async () => {
    const registry = makeRegistry();
    const { path: hubPath } = await registry.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA] });

    expect(hubPath).toBe(join(rootDir, 'multi'));
    expect(existsSync(hubPath)).toBe(true);
    expect(existsSync(join(hubPath, 'AGENTS.md'))).toBe(true);
    expect(await findSymlinkTo(hubPath, repoA)).toBeDefined();
    // The hub is self-describing: a git repo that ignores its member links.
    expect(existsSync(join(hubPath, '.git'))).toBe(true);
    expect((await readFile(join(hubPath, '.gitignore'), 'utf8')).split('\n').filter(Boolean)).toEqual(['/repo-a']);

    // The generated AGENTS.md names each member and the sub-project convention.
    const content = await readFile(join(hubPath, 'AGENTS.md'), 'utf8');
    expect(content.length).toBeGreaterThan(0);
    expect(content).toContain('repo-a');
    expect(content.toLowerCase()).toContain('agents.md');
  });

  it('rejects creation when a member is missing from the index and creates nothing', async () => {
    const registry = makeRegistry();
    await registry.createHub({ name: 'valid-multi', root: rootDir, memberPaths: [repoA] });

    const ghost = join(rootDir, 'ghost');
    await expect(registry.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA, ghost] })).rejects.toThrow();
    expect(existsSync(join(rootDir, 'multi'))).toBe(false);
  });

  it('rejects creation when the target workspace already exists and leaves it untouched', async () => {
    const registry = makeRegistry();
    await registry.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA] });

    await expect(registry.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA] })).rejects.toThrow();

    const multi = (await registry.list()).filter((workspace) => workspace.name === 'multi');
    expect(multi).toHaveLength(1);
  });

  it('rejects duplicate member basenames up front and cleans up so a retry can succeed', async () => {
    const repoB = join(rootDir, 'nested', 'repo-a');
    await initRepo(repoB);
    const registry = makeRegistry();

    // Two members sharing a basename collide on one symlink target; a
    // duplicated path fails the same way. Either used to fail partway,
    // leaving a half-built hub workspace.
    await expect(registry.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA, repoB] })).rejects.toThrow(/Duplicate member name/);
    await expect(registry.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA, repoA] })).rejects.toThrow(/Duplicate member name/);
    expect(existsSync(join(rootDir, 'multi'))).toBe(false);
    expect((await registry.list()).filter((workspace) => workspace.name === 'multi')).toHaveLength(0);

    // The failed attempts left nothing behind — the same call now succeeds.
    const second = makeRegistry();
    const { path: hubPath } = await second.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA] });
    expect(existsSync(hubPath)).toBe(true);
  });

  it('cleans up the hub workspace when materialization fails', async () => {
    const registry = makeRegistry();

    // git init cannot run: materialization fails partway, after the layout exists.
    const savedPath = process.env.PATH;
    process.env.PATH = '';
    try {
      await expect(registry.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA] })).rejects.toThrow();
    } finally {
      process.env.PATH = savedPath;
    }

    // All-or-nothing: no half-built hub survives, so a retry can succeed.
    expect(existsSync(join(rootDir, 'multi'))).toBe(false);
    expect((await registry.list()).filter((workspace) => workspace.name === 'multi')).toHaveLength(0);
    await registry.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA] });
    expect(existsSync(join(rootDir, 'multi', '.git'))).toBe(true);
  });

  it('does not persist hub ownership; the disk shape is rediscovered', async () => {
    const registry = makeRegistry();
    const created = await registry.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA] });

    expect(existsSync(join(storeDir, 'registry.json'))).toBe(false);
    const discovered = await findRow(makeRegistry(), created.path);
    expect(discovered?.members).toEqual([{ path: repoA, name: 'repo-a', nature: 'code', representation: 'symlink' }]);
    expect(discovered?.repos?.map((repo) => repo.path)).toEqual([repoA]);
  });
});

describe('WorkspaceRegistry lazy status enrichment (window path)', () => {
  it('listLazy carries identity facts and enrichRows fills git status for the given rows', async () => {
    const index = makeIndex();
    const registry = makeRegistry(index);
    await registry.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA] });
    await writeFile(join(repoA, 'notes.txt'), 'work in progress');
    index.invalidate(); // force a fresh status probe after the file changed

    const rows = await registry.listLazy();
    const hub = rows.find((workspace) => workspace.name === 'multi');
    const member = rows.find((workspace) => workspace.path === repoA);
    expect(hub?.repos?.[0]?.dirty).toBe(false);
    expect(member?.repo?.dirty).toBe(false);

    await registry.enrichRows([hub!, member!]);

    expect(hub?.repos?.[0]?.dirty).toBe(true);
    expect(member?.repo?.dirty).toBe(true);
  });
});

describe('WorkspaceRegistry.onChange()', () => {
  it('notifies subscribers on update and createHub', async () => {
    const registry = makeRegistry();
    const onChange = vi.fn();
    const unsubscribe = registry.onChange(onChange);

    await registry.update({ workspacePath: repoA, favorite: true });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith({ changedPaths: [repoA], removedPaths: [] });

    const { path: hubPath } = await registry.createHub({ name: 'multi', root: rootDir, memberPaths: [repoA] });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith({ changedPaths: [hubPath], removedPaths: [] });

    unsubscribe();
    await registry.update({ workspacePath: repoA, favorite: false });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('reports member-tag changes to the member and every dependent hub', async () => {
    const member = join(rootDir, 'member');
    await initRepo(member);
    const sourceHubPath = join(rootDir, 'source-hub');
    const index = makeIndex();
    index.registerSource({ id: 'src', list: async () => [{ kind: 'hub', path: sourceHubPath, name: 'source-hub', memberPaths: [member] }] });
    const registry = makeRegistry(index);
    const { path: hubPath } = await registry.createHub({ name: 'group', root: rootDir, memberPaths: [member] });
    const before = await registry.list();

    const onChange = vi.fn();
    registry.onChange(onChange);
    await registry.update({ workspacePath: member, addTags: ['legacy'] });

    // The member plus every hub whose inherited tags move with it — no more.
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith({ changedPaths: [member, hubPath, sourceHubPath], removedPaths: [] });

    // The emitted targets are exactly the rows a fresh listing shows changed.
    const after = await registry.list();
    const changedRows = after.filter((row) => JSON.stringify(before.find((old) => old.path === row.path)) !== JSON.stringify(row));
    expect(changedRows.map((row) => row.path).sort()).toEqual([member, hubPath, sourceHubPath].sort());
    // Both hubs inherit the member's new tag.
    expect(changedRows.find((row) => row.path === hubPath)?.tags).toContain('legacy');
    expect(changedRows.find((row) => row.path === sourceHubPath)?.tags).toContain('legacy');
  });
});

describe('serve-path helpers', () => {
  function row(path: string): WorkspaceInfo {
    return {
      path,
      name: path.split('/').pop() ?? path,
      nature: 'code',
      shortcutCount: 0,
      favorite: false,
      archived: false,
      tags: [],
      missing: false,
      activeConversationCount: 0,
      externalProcessCount: 0,
    };
  }

  it('enrichActiveConversationCounts counts live conversations per exact workspace path', () => {
    const workspaces = [row('/a'), row('/b')];
    enrichActiveConversationCounts(workspaces, [{ workspacePath: '/a' }, { workspacePath: '/a' }, { workspacePath: null }]);
    expect(workspaces.map((workspace) => workspace.activeConversationCount)).toEqual([2, 0]);
  });
});

describe('workspace rows — excluded manager-root entry (owner ruling on review finding 10)', () => {
  it('never renders the excluded entry as a row over the production tree wiring', async () => {
    const managerDir = await makeAgent('manager-home');
    await makeAgent('other-agent');
    const index = new RepoIndex([rootDir], { now: () => 0, ttlMs: 1_000_000, statusTtlMs: 1_000_000, excludeEntryPaths: [managerDir] });
    // Production wiring: the registry's tree port is the index's retained tree.
    const registry = new WorkspaceRegistry(index, storeDir, { tree: () => index.tree() });

    const paths = (await registry.list()).map((row) => row.path);

    expect(paths).toContain(join(rootDir, 'other-agent'));
    expect(paths).not.toContain(managerDir);
  });
});
