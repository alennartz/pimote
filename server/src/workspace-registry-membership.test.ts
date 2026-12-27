import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm, readdir, lstat, readlink, readFile, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { WorkspaceInfo } from '../../shared/dist/index.js';
import { WorkspaceRegistry } from './workspace-registry.js';
import { RepoIndex } from './repo-index.js';
import { scanWorkspaceModel } from './workspace-model/index.js';
import type { WorkspaceModelPort } from './manager/types.js';
import { injectMemberLine, seededMemberLine } from './hub-agents-md.js';
import { runWorkspaceGit } from './git-process.js';

const execFileAsync = promisify(execFile);

const OPEN = '<!-- pimote:members (managed block) -->';
const CLOSE = '<!-- /pimote:members -->';

let tempDir: string;
let storeDir: string;
let rootDir: string;
let secondRoot: string;
let repoA: string;
let repoB: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'workspace-registry-members-test-'));
  storeDir = join(tempDir, 'registry');
  rootDir = join(tempDir, 'root');
  secondRoot = join(tempDir, 'second-root');
  repoA = join(rootDir, 'repo-a');
  repoB = join(rootDir, 'repo-b');
  await mkdir(rootDir, { recursive: true });
  await mkdir(secondRoot, { recursive: true });
  await initRepo(repoA);
  await initRepo(repoB);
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

/** A persona: marker front matter in AGENTS.md. */
async function makePersona(path: string): Promise<string> {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'AGENTS.md'), `---\nkind: persona\nname: Friendly\ndescription: Greets everyone\n---\n\nBody.\n`, 'utf8');
  return path;
}

function makeIndex(): RepoIndex {
  return new RepoIndex([rootDir, secondRoot], { now: () => 0, ttlMs: 1_000_000, statusTtlMs: 1_000_000 });
}

function makeTree(): WorkspaceModelPort {
  return { tree: () => scanWorkspaceModel({ roots: [rootDir, secondRoot] }) };
}

function makeRegistry(): WorkspaceRegistry {
  return new WorkspaceRegistry(makeIndex(), storeDir, makeTree());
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

async function readHubAgents(hubPath: string): Promise<string> {
  return readFile(join(hubPath, 'AGENTS.md'), 'utf8');
}

/** Create the shared hub with repo-a as its first member. */
async function makeHub(registry: WorkspaceRegistry): Promise<string> {
  const row = await registry.createHub({ name: 'hub', root: rootDir, memberPaths: [repoA] });
  return row.path;
}

/** A symlink hub with no tracked manifest: edits still follow its live links. */
async function makeLegacyHub(): Promise<string> {
  const hubPath = join(rootDir, 'hub');
  await initRepo(hubPath);
  await symlink(repoA, join(hubPath, 'repo-a'));
  await writeFile(join(hubPath, 'AGENTS.md'), injectMemberLine('# Hub\n', seededMemberLine('repo-a', 'code')));
  await writeFile(join(hubPath, '.gitignore'), '/repo-a\n');
  return hubPath;
}

describe('WorkspaceRegistry history membership', () => {
  it.skipIf(process.platform === 'win32')('resolves dot-dot after following an intermediate member symlink', async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    await mkdir(join(rootDir, 'bridge-target'));
    await symlink(join(rootDir, 'bridge-target'), join(hubPath, 'bridge'));
    await symlink('bridge/../repo-b', join(hubPath, 'linked-member'));
    const unrelated = join(hubPath, 'repo-b');
    await initRepo(unrelated);

    const listing = await findRow(registry, hubPath);
    expect(listing?.members).toContainEqual(expect.objectContaining({ path: repoB, name: 'linked-member', representation: 'symlink' }));
    expect(listing?.members?.some((member) => member.path === unrelated)).toBe(false);
    const result = await registry.readHistoryWorkspace(hubPath);
    expect(result.kind).toBe('found');
    if (result.kind !== 'found') {
      throw new Error('Hub history membership unavailable');
    }
    expect(result.value.members).toContainEqual(expect.objectContaining({ path: repoB, name: 'linked-member' }));
  });

  it('keeps valid members when other links loop or traverse a file', async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    await symlink('loop', join(hubPath, 'loop'));
    await writeFile(join(hubPath, 'plain'), 'not a directory');
    await symlink('plain/child', join(hubPath, 'not-a-directory'));

    const result = await registry.readHistoryWorkspace(hubPath);
    expect(result.kind).toBe('found');
    if (result.kind !== 'found') {
      throw new Error('Hub history membership unavailable');
    }
    expect(result.value.members).toContainEqual(expect.objectContaining({ path: repoA, name: 'repo-a' }));
  });
});

describe('WorkspaceRegistry.addMember', () => {
  it('treats a hand-built team as first-class from its symlink shape', async () => {
    const hubPath = join(rootDir, 'danny-ocean');
    await mkdir(hubPath, { recursive: true });
    await writeFile(join(hubPath, 'AGENTS.md'), "---\nkind: persona\nname: Danny\ndescription: crew lead\n---\n\n- repo-a: Danny's original note.\n", 'utf8');
    await writeFile(join(hubPath, 'memory.md'), '# Danny memory\n', 'utf8');
    await symlink(repoA, join(hubPath, 'repo-a'));

    const registry = makeRegistry();
    const hub = await findRow(registry, hubPath);
    expect(hub).toMatchObject({ nature: 'persona', shortcutCount: 1 });
    expect(hub?.members).toEqual([{ path: repoA, name: 'repo-a', nature: 'code', representation: 'symlink' }]);
    expect(hub?.repos?.map((repo) => repo.path)).toEqual([repoA]);

    await registry.addMember(hubPath, repoB);
    expect(await findSymlinkTo(hubPath, repoB)).toBeDefined();
    expect(await readHubAgents(hubPath)).toContain(seededMemberLine('repo-b', 'code'));

    // Exact seeded text is removable; custom prose stays untouched.
    await registry.removeMember(hubPath, repoB);
    expect(await findSymlinkTo(hubPath, repoB)).toBeUndefined();
    expect(await readHubAgents(hubPath)).toContain("- repo-a: Danny's original note.");
    expect(await readHubAgents(hubPath)).not.toContain(seededMemberLine('repo-b', 'code'));
    // Membership operations need no creator receipt in registry.json.
    await expect(readFile(join(storeDir, 'registry.json'), 'utf8')).rejects.toThrow();
  });
  it('adds a discovered repository as a hub member via a hub-side symlink', async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);

    await registry.addMember(hubPath, repoB);

    expect(await findSymlinkTo(hubPath, repoB)).toBeDefined();
  });

  it('adds a discovered persona as a hub member — members are unrestricted by kind', async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    const personaPath = await makePersona(join(rootDir, 'ada'));

    await registry.addMember(hubPath, personaPath);

    expect(await findSymlinkTo(hubPath, personaPath)).toBeDefined();
  });

  it('rejects a path that is not a discovered workspace-model entry, with a user-presentable message', async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    // A valid add proves the seam is live — the rejection contract must not
    // pass on a stub that rejects everything.
    await registry.addMember(hubPath, repoB);
    const neverDiscovered = join(secondRoot, 'stray');
    await mkdir(neverDiscovered);

    const error = await registry.addMember(hubPath, neverDiscovered).then(
      () => null,
      (error_: unknown) => error_ as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message.length).toBeGreaterThan(0);
    expect(await findSymlinkTo(hubPath, neverDiscovered)).toBeUndefined();
  });

  it('rejects a known source path when it resolves to a regular file', async () => {
    const sourceFile = join(tempDir, 'source-file.txt');
    await writeFile(sourceFile, 'not a workspace\n', 'utf8');
    const index = makeIndex();
    index.registerSource({
      id: 'source-file',
      list: async () => [{ kind: 'repo', path: sourceFile, name: 'source-file.txt', branch: null, dirty: false, ahead: 0, behind: 0 }],
    });
    const registry = new WorkspaceRegistry(index, storeDir, makeTree());
    const hubPath = await makeHub(registry);

    await expect(registry.addMember(hubPath, sourceFile)).rejects.toThrow(/Unknown workspace/);
    expect(await findSymlinkTo(hubPath, sourceFile)).toBeUndefined();
  });

  it('rejects a member whose basename collides with an existing member', async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    // A valid add proves the seam is live before the rejection contract.
    await registry.addMember(hubPath, repoB);
    const sameBasename = await makePersona(join(secondRoot, 'repo-a'));

    const error = await registry.addMember(hubPath, sameBasename).then(
      () => null,
      (error_: unknown) => error_ as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message.length).toBeGreaterThan(0);
    expect(await findSymlinkTo(hubPath, sameBasename)).toBeUndefined();
  });

  it("seeds the member's exact link line inside the hub AGENTS.md managed block", async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    const personaPath = await makePersona(join(rootDir, 'ada'));

    await registry.addMember(hubPath, personaPath);

    const content = await readHubAgents(hubPath);
    const inner = content.slice(content.indexOf(OPEN) + OPEN.length, content.indexOf(CLOSE));
    expect(inner).toContain(seededMemberLine('ada', 'persona'));
  });

  it('seeds a nature-specific line — code and persona members get different wording', async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    const personaPath = await makePersona(join(rootDir, 'ada'));

    await registry.addMember(hubPath, repoB);
    await registry.addMember(hubPath, personaPath);

    const content = await readHubAgents(hubPath);
    expect(content).toContain(seededMemberLine('repo-b', 'code'));
    expect(content).toContain(seededMemberLine('ada', 'persona'));
  });

  it('broadcasts a workspaces_changed delta like the other mutations', async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    const personaPath = await makePersona(join(rootDir, 'ada'));
    const changes: Array<{ changedPaths: Array<string>; removedPaths: Array<string> }> = [];
    const unsubscribe = registry.onChange((change) => changes.push(change));

    await registry.addMember(hubPath, personaPath);
    unsubscribe();

    expect(changes.some((change) => change.changedPaths.includes(hubPath))).toBe(true);
  });

  it('accepts source-listed workspaces that are not on disk yet as members', async () => {
    const virtualRepo = join(tempDir, 'virtual-repo');
    const virtualHub = join(tempDir, 'virtual-hub');
    const index = makeIndex();
    index.registerSource({
      id: 'src',
      list: async () => [
        { kind: 'repo', path: virtualRepo, name: 'virtual-repo', branch: null, dirty: false, ahead: 0, behind: 0 },
        { kind: 'hub', path: virtualHub, name: 'virtual-hub', memberPaths: [repoA] },
      ],
    });
    const registry = new WorkspaceRegistry(index, storeDir, makeTree());
    const hubPath = await makeHub(registry);

    await registry.addMember(hubPath, virtualRepo);
    await registry.addMember(hubPath, virtualHub);

    expect(await findSymlinkTo(hubPath, virtualRepo)).toBeDefined();
    expect(await findSymlinkTo(hubPath, virtualHub)).toBeDefined();
    expect(await readHubAgents(hubPath)).toContain(seededMemberLine('virtual-repo', 'code'));
    expect(await readHubAgents(hubPath)).toContain(seededMemberLine('virtual-hub', 'code'));
  });
});

describe('WorkspaceRegistry.removeMember', () => {
  it("removes the hub-side symlink and the seeded line, leaving the document's other bytes untouched", async () => {
    const registry = makeRegistry();
    const hubPath = await makeLegacyHub();
    const personaPath = await makePersona(join(rootDir, 'ada'));
    await registry.addMember(hubPath, personaPath);

    // User prose lands after the seeding — it must survive removal byte-exact.
    const seeded = await readHubAgents(hubPath);
    const userEdited = `${seeded}\nUser notes.\n`;
    await writeFile(join(hubPath, 'AGENTS.md'), userEdited, 'utf8');

    await registry.removeMember(hubPath, personaPath);

    const after = await readHubAgents(hubPath);
    expect(await findSymlinkTo(hubPath, personaPath)).toBeUndefined();
    expect(after).not.toContain(seededMemberLine('ada', 'persona'));
    expect(after).toContain('User notes.');
    expect(after.slice(0, after.indexOf(OPEN) + OPEN.length)).toBe(userEdited.slice(0, userEdited.indexOf(OPEN) + OPEN.length));
    expect(after.slice(after.indexOf(CLOSE))).toBe(userEdited.slice(userEdited.indexOf(CLOSE)));
  });

  it('never touches the member workspace', async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    const personaPath = await makePersona(join(rootDir, 'ada'));
    await registry.addMember(hubPath, personaPath);

    await registry.removeMember(hubPath, personaPath);

    expect(await readFile(join(personaPath, 'AGENTS.md'), 'utf8')).toContain('Body.');
  });

  it('keeps an established persona member when its target becomes dangling and removes it', async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    const personaPath = await makePersona(join(rootDir, 'ada'));
    await registry.addMember(hubPath, personaPath);
    await rm(personaPath, { recursive: true, force: true });

    const row = await findRow(registry, hubPath);
    expect(row?.members).toEqual([
      { path: personaPath, name: 'ada', nature: 'persona', representation: 'symlink' },
      { path: repoA, name: 'repo-a', nature: 'code', representation: 'symlink' },
    ]);
    expect(await readHubAgents(hubPath)).toContain(seededMemberLine('ada', 'persona'));

    await registry.removeMember(hubPath, personaPath);
    expect(await findSymlinkTo(hubPath, personaPath)).toBeUndefined();
    expect(await readHubAgents(hubPath)).not.toContain(seededMemberLine('ada', 'persona'));
  });

  it('uses an exact managed line to retain an otherwise unknown dangling member', async () => {
    const registry = makeRegistry();
    const hubPath = await makeLegacyHub();
    const ghost = join(tempDir, 'ghost-persona');
    await symlink(ghost, join(hubPath, 'ghost-persona'));
    const agentsPath = join(hubPath, 'AGENTS.md');
    const agents = await readHubAgents(hubPath);
    await writeFile(agentsPath, injectMemberLine(agents, seededMemberLine('ghost-persona', 'persona')), 'utf8');

    const row = await findRow(registry, hubPath);
    expect(row?.members).toContainEqual({ path: ghost, name: 'ghost-persona', nature: 'persona', representation: 'symlink' });

    await registry.removeMember(hubPath, ghost);
    expect(await findSymlinkTo(hubPath, ghost)).toBeUndefined();
  });

  it('probes a hub when every established member target dangles, then removes the last member', async () => {
    const registry = makeRegistry();
    const hubPath = await makeLegacyHub();
    const personaPath = await makePersona(join(rootDir, 'ada'));
    await registry.addMember(hubPath, personaPath);
    await rm(repoA, { recursive: true, force: true });
    await rm(personaPath, { recursive: true, force: true });

    const before = await findRow(registry, hubPath);
    expect(before?.members).toEqual([
      { path: personaPath, name: 'ada', nature: 'persona', representation: 'symlink' },
      { path: repoA, name: 'repo-a', nature: 'code', representation: 'symlink' },
    ]);
    expect(before?.repos).toContainEqual(expect.objectContaining({ path: repoA, missing: true }));

    await registry.removeMember(hubPath, repoA);
    const afterCode = await findRow(registry, hubPath);
    expect(afterCode?.members).toEqual([{ path: personaPath, name: 'ada', nature: 'persona', representation: 'symlink' }]);

    await registry.removeMember(hubPath, personaPath);
    const afterLast = await findRow(registry, hubPath);
    expect(afterLast?.members).toBeUndefined();
  });

  it('leaves a seeded line the user rewrote alone — mangled user files are not regenerated', async () => {
    const registry = makeRegistry();
    const hubPath = await makeLegacyHub();
    const personaPath = await makePersona(join(rootDir, 'ada'));
    await registry.addMember(hubPath, personaPath);

    const line = seededMemberLine('ada', 'persona');
    const rewritten = (await readHubAgents(hubPath)).replace(line, '- the user rewrote this member line');
    await writeFile(join(hubPath, 'AGENTS.md'), rewritten, 'utf8');

    await registry.removeMember(hubPath, personaPath);

    expect(await readHubAgents(hubPath)).toBe(rewritten);
  });

  it('does nothing to AGENTS.md when the block markers are gone', async () => {
    const registry = makeRegistry();
    const hubPath = await makeLegacyHub();
    const personaPath = await makePersona(join(rootDir, 'ada'));
    await registry.addMember(hubPath, personaPath);

    const stripped = (await readHubAgents(hubPath)).replaceAll(OPEN, '').replaceAll(CLOSE, '');
    await writeFile(join(hubPath, 'AGENTS.md'), stripped, 'utf8');

    await registry.removeMember(hubPath, personaPath);

    expect(await readHubAgents(hubPath)).toBe(stripped);
  });

  it('broadcasts a workspaces_changed delta like the other mutations', async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    const personaPath = await makePersona(join(rootDir, 'ada'));
    await registry.addMember(hubPath, personaPath);
    const changes: Array<{ changedPaths: Array<string>; removedPaths: Array<string> }> = [];
    const unsubscribe = registry.onChange((change) => changes.push(change));

    await registry.removeMember(hubPath, personaPath);
    unsubscribe();

    expect(changes.some((change) => change.changedPaths.includes(hubPath))).toBe(true);
  });
});

describe('WorkspaceInfo.members — hub rows', () => {
  it('lists the hub symlink inventory with path, name, and nature', async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    const personaPath = await makePersona(join(rootDir, 'ada'));
    await registry.addMember(hubPath, personaPath);

    const row = await findRow(registry, hubPath);
    expect(row?.members).toHaveLength(2);
    expect(row?.members).toContainEqual({ path: repoA, name: basename(repoA), nature: 'code', representation: 'symlink' });
    expect(row?.members).toContainEqual({ path: personaPath, name: basename(personaPath), nature: 'persona', representation: 'symlink' });
  });

  it('keeps a valid hand-built external workspace member discovered through the hub', async () => {
    const externalRepo = join(tempDir, 'external', 'repo-c');
    await initRepo(externalRepo);
    const registry = makeRegistry();
    const hubPath = await makeLegacyHub();
    await symlink(externalRepo, join(hubPath, 'repo-c'));

    const row = await findRow(registry, hubPath);
    expect(row?.members).toContainEqual({ path: externalRepo, name: 'repo-c', nature: 'code', representation: 'symlink' });

    await registry.removeMember(hubPath, externalRepo);
    expect(await findSymlinkTo(hubPath, externalRepo)).toBeUndefined();
  });

  it('keeps a valid source-listed external workspace member and removes it normally', async () => {
    const externalRepo = join(tempDir, 'external', 'repo-c');
    await initRepo(externalRepo);
    const index = makeIndex();
    index.registerSource({
      id: 'external',
      list: async () => [{ kind: 'repo', path: externalRepo, name: 'repo-c', branch: null, dirty: false, ahead: 0, behind: 0 }],
    });
    const registry = new WorkspaceRegistry(index, storeDir, makeTree());
    const hubPath = await makeLegacyHub();
    await symlink(externalRepo, join(hubPath, 'repo-c'));

    const row = await findRow(registry, hubPath);
    expect(row?.members).toContainEqual({ path: externalRepo, name: 'repo-c', nature: 'code', representation: 'symlink' });

    await registry.removeMember(hubPath, externalRepo);
    expect(await findSymlinkTo(hubPath, externalRepo)).toBeUndefined();
  });

  it('excludes symlinked instructions and dangling file links from members', async () => {
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    const instructions = join(tempDir, 'instructions.md');
    await writeFile(instructions, '# Instructions\n', 'utf8');
    await rm(join(hubPath, 'AGENTS.md'));
    await symlink(instructions, join(hubPath, 'AGENTS.md'));
    await symlink(join(tempDir, 'gone.txt'), join(hubPath, 'notes'));

    const row = await findRow(registry, hubPath);
    expect(row?.members).toEqual([{ path: repoA, name: 'repo-a', nature: 'code', representation: 'symlink' }]);

    const beforeRefusedRemoval = await readFile(instructions, 'utf8');
    await expect(registry.removeMember(hubPath, instructions)).rejects.toThrow(/Not a member/);
    await expect(registry.removeMember(hubPath, join(tempDir, 'gone.txt'))).rejects.toThrow(/Not a member/);
    expect(await readFile(instructions, 'utf8')).toBe(beforeRefusedRemoval);
    expect(await readlink(join(hubPath, 'AGENTS.md'))).toBe(instructions);
    expect(await readlink(join(hubPath, 'notes'))).toBe(join(tempDir, 'gone.txt'));
  });

  it('excludes an unknown directory target from members and removal validation', async () => {
    const unknownDir = join(secondRoot, 'unlisted');
    await mkdir(unknownDir, { recursive: true });
    const registry = makeRegistry();
    const hubPath = await makeHub(registry);
    await symlink(unknownDir, join(hubPath, 'unlisted'));

    const row = await findRow(registry, hubPath);
    expect(row?.members).toEqual([{ path: repoA, name: 'repo-a', nature: 'code', representation: 'symlink' }]);
    await expect(registry.removeMember(hubPath, unknownDir)).rejects.toThrow(/Not a member/);
    expect(await readlink(join(hubPath, 'unlisted'))).toBe(unknownDir);
  });

  it('does not admit a source-listed workspace that is missing on disk', async () => {
    const missing = join(tempDir, 'missing-source-workspace');
    const index = makeIndex();
    index.registerSource({
      id: 'source',
      list: async () => [{ kind: 'repo', path: missing, name: 'missing-source-workspace', branch: null, dirty: false, ahead: 0, behind: 0 }],
    });
    const registry = new WorkspaceRegistry(index, storeDir, makeTree());
    const hubPath = await makeHub(registry);
    await symlink(missing, join(hubPath, 'missing-source-workspace'));

    const row = await findRow(registry, hubPath);
    expect(row?.members).toEqual([{ path: repoA, name: 'repo-a', nature: 'code', representation: 'symlink' }]);
    await expect(registry.removeMember(hubPath, missing)).rejects.toThrow(/Not a member/);
    expect(await readlink(join(hubPath, 'missing-source-workspace'))).toBe(missing);
  });
});

describe('WorkspaceRegistry.createHub — widened membership and persona variant', () => {
  it('rejects unknown missing and regular-file member paths', async () => {
    const registry = makeRegistry();
    const missing = join(tempDir, 'not-discovered');
    const file = join(tempDir, 'member.txt');
    await writeFile(file, 'not a workspace\n', 'utf8');

    await expect(registry.createHub({ name: 'missing', root: rootDir, memberPaths: [missing] })).rejects.toThrow(/Unknown workspace/);
    await expect(registry.createHub({ name: 'file', root: rootDir, memberPaths: [file] })).rejects.toThrow(/Unknown workspace/);
    await expect(findRow(registry, join(rootDir, 'missing'))).resolves.toBeUndefined();
    await expect(findRow(registry, join(rootDir, 'file'))).resolves.toBeUndefined();
  });

  it('rejects a known source path when it resolves to a regular file', async () => {
    const sourceFile = join(tempDir, 'source-file.txt');
    await writeFile(sourceFile, 'not a workspace\n', 'utf8');
    const index = makeIndex();
    index.registerSource({
      id: 'source-file',
      list: async () => [{ kind: 'repo', path: sourceFile, name: 'source-file.txt', branch: null, dirty: false, ahead: 0, behind: 0 }],
    });
    const registry = new WorkspaceRegistry(index, storeDir, makeTree());

    await expect(registry.createHub({ name: 'file', root: rootDir, memberPaths: [sourceFile] })).rejects.toThrow(/Unknown workspace/);
    await expect(findRow(registry, join(rootDir, 'file'))).resolves.toBeUndefined();
  });

  it('accepts a known source workspace identity that is absent on disk', async () => {
    const missing = join(tempDir, 'virtual-member');
    const index = makeIndex();
    index.registerSource({
      id: 'source',
      list: async () => [{ kind: 'repo', path: missing, name: 'virtual-member', branch: null, dirty: false, ahead: 0, behind: 0 }],
    });
    const registry = new WorkspaceRegistry(index, storeDir, makeTree());

    const row = await registry.createHub({ name: 'hub', root: rootDir, memberPaths: [missing] });

    expect(await findSymlinkTo(row.path, missing)).toBeDefined();
  });

  it('accepts personas as members — any discovered workspace-model entry', async () => {
    const registry = makeRegistry();
    const personaPath = await makePersona(join(rootDir, 'ada'));

    const row = await registry.createHub({ name: 'hub', root: rootDir, memberPaths: [personaPath] });

    expect(await findSymlinkTo(row.path, personaPath)).toBeDefined();
  });

  it('seeds the AGENTS.md body from the text step (hub variant)', async () => {
    const registry = makeRegistry();

    const row = await registry.createHub({ name: 'hub', root: rootDir, memberPaths: [repoA], body: 'We build the widget.' });

    expect(await readHubAgents(row.path)).toContain('We build the widget.');
  });

  it('seeds exact nature-specific member links at creation', async () => {
    const registry = makeRegistry();
    const personaPath = await makePersona(join(rootDir, 'ada'));
    const row = await registry.createHub({ name: 'mixed', root: rootDir, memberPaths: [repoA, personaPath] });
    const content = await readHubAgents(row.path);
    const inner = content.slice(content.indexOf(OPEN) + OPEN.length, content.indexOf(CLOSE));
    expect(inner).toContain(seededMemberLine('repo-a', 'code'));
    expect(inner).toContain(seededMemberLine('ada', 'persona'));
  });

  it('keeps the team soul verbatim through membership changes and private state out of Git', async () => {
    const registry = makeRegistry();
    const soul = '  Coordinate the team.\n\n';
    const { path } = await registry.createHub({ name: 'team', root: rootDir, memberPaths: [repoA], description: 'Team lead', personaText: soul });
    expect(await findRow(registry, path)).toMatchObject({
      nature: 'persona',
      persona: { durable: true, name: 'team', description: 'Team lead' },
      hub: { representation: 'symlink' },
    });
    await registry.addMember(path, repoB);
    await registry.removeMember(path, repoA);
    expect(await readFile(join(path, 'SOUL.md'), 'utf8')).toBe(soul);
    expect(await readHubAgents(path)).toContain(seededMemberLine('repo-b', 'code'));
    expect(await readdir(path)).not.toContain('memory.md');

    await mkdir(join(path, '.pimote', 'agent'));
    await writeFile(join(path, '.pimote', 'agent', 'memory.db'), 'private');
    await runWorkspaceGit(path, ['add', '.']);
    const staged = (await runWorkspaceGit(path, ['ls-files'])).trim().split('\n');
    expect(staged).toEqual(['.gitignore', '.pimote/agent.json', 'AGENTS.md', 'SOUL.md']);
  });

  it('recognizes an empty SOUL.md before Git and legacy persona metadata, and shares the Agent by link', async () => {
    const registry = makeRegistry();
    await makePersona(repoB);
    await writeFile(join(repoB, 'SOUL.md'), '');
    expect(await findRow(registry, repoB)).toMatchObject({ nature: 'persona', persona: { durable: true } });
    const { path } = await registry.createHub({ name: 'product', root: rootDir, memberPaths: [repoA, repoB] });
    expect(await readlink(join(path, 'repo-b'))).toBe(repoB);
    expect(await readHubAgents(path)).toContain('repo-b (Agent)');
    expect((await findRow(registry, path))?.repos?.map((repo) => repo.path)).toEqual([repoA]);
    await registry.removeMember(path, repoB);
    expect(await readHubAgents(path)).not.toContain('repo-b');
    expect(await readFile(join(repoB, 'SOUL.md'), 'utf8')).toBe('');
  });
});
