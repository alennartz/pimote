import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm, readFile, writeFile, lstat, readlink, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { WorkspaceInfo } from '../../shared/dist/index.js';
import { WorkspaceRegistry } from './workspace-registry.js';
import { RepoIndex } from './repo-index.js';
import { scanWorkspaceModel } from './workspace-model/index.js';
import type { WorkspaceModelPort } from './manager/types.js';
import { HubWorktrees, defaultWorktreeGitRunner } from './hub-worktrees.js';
import type { HubWorktreePort } from './hub-worktrees.js';
import { seedLegacyWorktreeHub } from '../test-utils/legacy-worktree-hub.js';
import { HubActivity } from './hub-activity.js';
import { seededMemberLine } from './hub-agents-md.js';
import { ExternalConversations } from './external-conversations.js';

const execFileAsync = promisify(execFile);

let tempDir: string;
let storeDir: string;
let rootDir: string;
let secondRoot: string;
let repoA: string;
let repoB: string;
let agent: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'workspace-registry-worktree-test-'));
  storeDir = join(tempDir, 'registry');
  rootDir = join(tempDir, 'root');
  secondRoot = join(tempDir, 'second-root');
  repoA = join(rootDir, 'repo-a');
  repoB = join(rootDir, 'repo-b');
  agent = join(rootDir, 'ada');
  await mkdir(rootDir, { recursive: true });
  await mkdir(secondRoot, { recursive: true });
  await initRepo(repoA);
  await initRepo(repoB);
  await mkdir(agent, { recursive: true });
  await writeFile(join(agent, 'SOUL.md'), 'Body.');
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
  await execFileAsync('git', [...gitArgs, 'init'], { cwd: repoPath });
  await writeFile(join(repoPath, 'tracked.txt'), 'original\n', 'utf8');
  await execFileAsync('git', ['add', 'tracked.txt'], { cwd: repoPath });
  await execFileAsync('git', [...gitArgs, 'commit', '-m', 'init'], { cwd: repoPath });
}

function makeIndex(): RepoIndex {
  return new RepoIndex([rootDir, secondRoot], { now: () => 0, ttlMs: 1_000_000, statusTtlMs: 1_000_000 });
}

function makeTree(): WorkspaceModelPort {
  return { tree: () => scanWorkspaceModel({ roots: [rootDir, secondRoot] }) };
}

/** A nested detached worktree inside `hubDir`, created directly through Git. */
async function addNestedWorktree(hubDir: string, sourcePath: string, childName: string): Promise<string> {
  const worktreePath = join(hubDir, childName);
  await execFileAsync('git', ['worktree', 'add', '--detach', worktreePath, 'HEAD'], { cwd: sourcePath });
  return worktreePath;
}

async function gitWorktreeList(cwd: string): Promise<Array<string>> {
  const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8' });
  return stdout
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim());
}

async function makeWorktreeHub(name = 'platform', repos = [repoA]): Promise<{ hubPath: string; worktreePath: string }> {
  const hubPath = join(rootDir, name);
  await seedLegacyWorktreeHub(hubPath, repos);
  return { hubPath, worktreePath: join(hubPath, 'repo-a') };
}

/** A hand-built symlink hub on disk: symlinks only, no mode marker. */
async function makeSymlinkHub(name = 'plain'): Promise<string> {
  const hubPath = join(rootDir, name);
  await mkdir(hubPath, { recursive: true });
  await writeFile(join(hubPath, 'AGENTS.md'), '# plain\n', 'utf8');
  const gitArgs = ['-c', 'init.defaultBranch=main', '-c', 'user.name=t', '-c', 'user.email=t@t'];
  await execFileAsync('git', [...gitArgs, 'init'], { cwd: hubPath });
  await execFileAsync('git', [...gitArgs, 'commit', '--allow-empty', '-m', 'init'], { cwd: hubPath });
  await symlink(repoA, join(hubPath, 'repo-a'));
  return hubPath;
}

async function findRow(registry: WorkspaceRegistry, path: string): Promise<WorkspaceInfo | undefined> {
  return (await registry.list()).find((workspace) => workspace.path === path);
}

describe('WorkspaceRegistry history membership — worktree mode', () => {
  it('discovers a hub member when the worktree path contains a newline', async () => {
    const { hubPath, worktreePath } = await makeWorktreeHub('platform\ncheckout');
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());

    const result = await registry.readHistoryWorkspace(hubPath);
    expect(result.kind).toBe('found');
    if (result.kind !== 'found') {
      throw new Error('Hub history membership unavailable');
    }
    expect(result.value.repos).toContainEqual(expect.objectContaining({ path: repoA, worktreePath }));
  });
});

describe('WorkspaceRegistry — hub layouts', () => {
  it('shares both code and agent members in a new hub', async () => {
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());
    const { path } = await registry.createHub({
      name: 'platform',
      root: rootDir,
      memberPaths: [repoA, agent],
    });

    expect((await findRow(registry, path))?.hub).toEqual({ representation: 'symlink' });
    expect(await readlink(join(path, 'repo-a'))).toBe(repoA);
    expect(await readlink(join(path, 'ada'))).toBe(agent);
    await expect(registry.disbandHub(path)).rejects.toThrow(/Not a worktree hub/);
  });

  it('resolves a legacy checkout to the selected linked source', async () => {
    const linkedSource = join(rootDir, 'linked-source');
    await execFileAsync('git', ['worktree', 'add', linkedSource], { cwd: repoA });
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());
    const hubPath = join(rootDir, 'platform-linked');
    await seedLegacyWorktreeHub(hubPath, [linkedSource]);
    const row = await findRow(registry, hubPath);

    expect(row?.members?.find((member) => member.name === 'linked-source')?.path).toBe(linkedSource);
    expect(row?.repos?.find((repo) => repo.worktreePath === join(hubPath, 'linked-source'))?.path).toBe(linkedSource);
  });

  it('distinguishes two legacy hubs sharing the same source repository', async () => {
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());
    await makeWorktreeHub('first');
    const { hubPath, worktreePath } = await makeWorktreeHub('second');

    const row = await findRow(registry, hubPath);
    expect(row?.members?.find((member) => member.path === repoA)?.worktreePath).toBe(worktreePath);
  });

  it('reports the legacy hub layout and member checkouts', async () => {
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());
    const hubPath = join(rootDir, 'platform');
    await seedLegacyWorktreeHub(hubPath, [repoA], [agent]);

    const row = await findRow(registry, hubPath);
    expect(row?.hub).toEqual({ representation: 'worktree' });
    expect(row?.members).toContainEqual(expect.objectContaining({ path: repoA, representation: 'worktree', worktreePath: join(hubPath, 'repo-a') }));
    expect(row?.members).toContainEqual(expect.objectContaining({ path: agent, representation: 'symlink' }));
    expect(row?.repos).toContainEqual(expect.objectContaining({ path: repoA, worktreePath: join(hubPath, 'repo-a') }));
  });

  it('uses checkout status on the hub row while retaining canonical repo identity', async () => {
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());
    const { hubPath, worktreePath: child } = await makeWorktreeHub();
    await execFileAsync('git', ['switch', '-c', 'feature'], { cwd: child });
    await writeFile(join(child, 'scratch.txt'), 'wip\n', 'utf8');

    const row = await findRow(registry, hubPath);
    expect(row).toBeDefined();
    await registry.enrichRows([row!]);
    const repo = row?.repos?.find((entry) => entry.path === repoA);
    expect(repo).toMatchObject({ path: repoA, worktreePath: child, branch: 'feature', dirty: true });
  });
});

describe('WorkspaceRegistry.addMember — worktree hubs', () => {
  it('rejects a selected source identity excluded as another hub child', async () => {
    const source = await makeWorktreeHub('source-hub');
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());
    const target = join(rootDir, 'target-hub');
    await seedLegacyWorktreeHub(target, []);

    await expect(registry.addMember(target, source.worktreePath)).rejects.toThrow(/unknown or excluded/i);
    expect(await gitWorktreeList(repoA)).not.toContain(join(target, 'repo-a'));
  });

  it('rejects equal-basename linked sources before creating an ambiguous checkout', async () => {
    const linkedSource = join(secondRoot, 'repo-a');
    await execFileAsync('git', ['worktree', 'add', linkedSource], { cwd: repoA });
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());
    const hubPath = join(rootDir, 'empty');
    await seedLegacyWorktreeHub(hubPath, []);

    await expect(registry.addMember(hubPath, linkedSource)).rejects.toThrow(/ambiguous/i);

    expect(await gitWorktreeList(repoA)).not.toContain(join(hubPath, 'repo-a'));
  });

  it('adds a detached worktree at the source HEAD without changing its uncommitted files', async () => {
    await writeFile(join(repoB, 'tracked.txt'), 'source changes\n', 'utf8');
    await writeFile(join(repoB, 'untracked.txt'), 'source only\n', 'utf8');
    const before = await execFileAsync('git', ['status', '--porcelain'], { cwd: repoB });
    const sourceHead = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoB });
    const { hubPath } = await makeWorktreeHub();
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());

    await registry.addMember(hubPath, repoB);

    const child = join(hubPath, 'repo-b');
    const head = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: child });
    const branch = await execFileAsync('git', ['branch', '--show-current'], { cwd: child });
    const after = await execFileAsync('git', ['status', '--porcelain'], { cwd: repoB });
    expect(head.stdout.trim()).toBe(sourceHead.stdout.trim());
    expect(branch.stdout.trim()).toBe('');
    expect(after.stdout).toBe(before.stdout);
    expect(await readFile(join(repoB, 'tracked.txt'), 'utf8')).toBe('source changes\n');
    expect(await readFile(join(repoB, 'untracked.txt'), 'utf8')).toBe('source only\n');
    expect(await gitWorktreeList(repoB)).toContain(child);
    const row = await findRow(registry, hubPath);
    const member = row?.members?.find((entry) => entry.path === repoB);
    expect(member?.representation).toBe('worktree');
    expect(member?.worktreePath).toBe(child);
  });
});

describe('WorkspaceRegistry.addMember — rollback', () => {
  it('removes a newly created checkout through Git when a later hub file update fails', async () => {
    const { hubPath, worktreePath } = await makeWorktreeHub();
    const created = join(hubPath, 'repo-b');
    let createdCheckout = false;
    const worktrees: HubWorktreePort = {
      async recognize(path) {
        const sourcePath = path === worktreePath ? repoA : path === created ? repoB : undefined;
        return sourcePath && existsSync(path) ? { worktreePath: path, sourceCandidates: [sourcePath] } : null;
      },
      async createDetached({ sourcePath, worktreePath: child }) {
        await execFileAsync('git', ['worktree', 'add', '--detach', child, 'HEAD'], { cwd: sourcePath });
        createdCheckout = existsSync(child);
        await rm(join(hubPath, 'AGENTS.md'));
        await mkdir(join(hubPath, 'AGENTS.md'));
      },
      async validateRemoval() {
        return { dirty: false, detached: true, headReachableFromBranchRef: true };
      },
      async remove({ sourcePath, worktreePath: child }) {
        await execFileAsync('git', ['worktree', 'remove', child], { cwd: sourcePath });
      },
      async stageGenerated(): Promise<void> {},
      async isDirty(): Promise<boolean> {
        return false;
      },
      async pruneStale(): Promise<void> {},
    };
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), worktrees);

    await expect(registry.addMember(hubPath, repoB)).rejects.toThrow();

    expect(createdCheckout).toBe(true);
    expect(await gitWorktreeList(repoB)).not.toContain(created);
    expect(existsSync(created)).toBe(false);
    expect(await gitWorktreeList(repoA)).toContain(worktreePath);
  });
});

describe('WorkspaceRegistry.addMember — agent members', () => {
  it('adds agents as symlinks in a worktree hub', async () => {
    const { hubPath } = await makeWorktreeHub();
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());

    await registry.addMember(hubPath, agent);

    expect((await lstat(join(hubPath, 'ada'))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(hubPath, 'ada'))).toBe(agent);
  });
});

describe('WorkspaceRegistry.removeMember — worktree hubs', () => {
  it('does not stage user prose when removing a symlink member', async () => {
    const hubPath = await makeSymlinkHub('symlink-prose');
    await execFileAsync('git', ['add', 'AGENTS.md'], { cwd: hubPath });
    await execFileAsync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'generated'], { cwd: hubPath });
    await writeFile(join(hubPath, 'AGENTS.md'), '# plain\nUser prose\n', 'utf8');
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());

    await registry.removeMember(hubPath, repoA);

    const status = await execFileAsync('git', ['status', '--porcelain'], { cwd: hubPath });
    expect(status.stdout).toContain(' M AGENTS.md');
  });

  it("removes a worktree member's nested checkout and preserves the source repository", async () => {
    const { hubPath, worktreePath } = await makeWorktreeHub();
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());

    await registry.removeMember(hubPath, repoA);

    expect(existsSync(worktreePath)).toBe(false);
    expect(await gitWorktreeList(repoA)).not.toContain(worktreePath);
    // The canonical source checkout stays untouched.
    expect(existsSync(join(repoA, '.git'))).toBe(true);
    const { stdout } = await execFileAsync('git', ['branch', '--show-current'], { cwd: repoA, encoding: 'utf8' });
    expect(stdout.trim()).toBe('main');
    const row = await findRow(registry, hubPath);
    expect(row?.members?.some((member) => member.path === repoA)).toBe(false);
  });

  it.each(['untracked', 'unstaged', 'staged'])('refuses to remove a member with %s changes', async (kind) => {
    const { hubPath, worktreePath } = await makeWorktreeHub();
    const file = kind === 'untracked' ? 'scratch.txt' : 'tracked.txt';
    await writeFile(join(worktreePath, file), 'wip\n', 'utf8');
    if (kind === 'staged') {
      await execFileAsync('git', ['add', file], { cwd: worktreePath });
    }
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());

    expect((await findRow(registry, hubPath))?.members?.some((member) => member.path === repoA)).toBe(true);
    await expect(registry.removeMember(hubPath, repoA)).rejects.toThrow(/dirty|uncommitted|changes/i);

    expect(existsSync(worktreePath)).toBe(true);
    expect(await readFile(join(worktreePath, file), 'utf8')).toBe('wip\n');
    expect(await gitWorktreeList(repoA)).toContain(worktreePath);
  });

  it('keeps worktree mode after removing the last code member', async () => {
    const { hubPath } = await makeWorktreeHub();
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());

    await registry.removeMember(hubPath, repoA);
    expect((await findRow(registry, hubPath))?.hub?.representation).toBe('worktree');
    await registry.addMember(hubPath, repoB);

    expect((await lstat(join(hubPath, 'repo-b'))).isSymbolicLink()).toBe(false);
    expect(await gitWorktreeList(repoB)).toContain(join(hubPath, 'repo-b'));
  });
});

describe('WorkspaceRegistry.disbandHub', () => {
  it('removes every nested worktree and the hub directory, reporting the removed paths', async () => {
    const { hubPath, worktreePath } = await makeWorktreeHub();
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, { closeIdleConversationsAt: async () => [] });
    const changes: Array<{ changedPaths: Array<string>; removedPaths: Array<string> }> = [];
    registry.onChange((change) => changes.push(change));

    const result = await registry.disbandHub(hubPath);

    expect(changes).toHaveLength(1);
    expect(changes[0].removedPaths).toContain(hubPath);
    expect(result.removedWorktreePaths).toEqual([worktreePath]);
    expect(existsSync(worktreePath)).toBe(false);
    expect(existsSync(hubPath)).toBe(false);
    expect(await gitWorktreeList(repoA)).not.toContain(worktreePath);
  });

  it('rejects a worktree-shaped directory when the marker is absent', async () => {
    const hubPath = join(rootDir, 'unmarked');
    await initRepo(hubPath);
    await writeFile(join(hubPath, 'AGENTS.md'), '# unmarked\n', 'utf8');
    const worktreePath = await addNestedWorktree(hubPath, repoA, 'repo-a');
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, { closeIdleConversationsAt: async () => [] });

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/marked worktree hub/i);

    expect(existsSync(hubPath)).toBe(true);
    expect(existsSync(worktreePath)).toBe(true);
  });

  it('rejects a symlink hub without a marker or nested worktree', async () => {
    const hubPath = await makeSymlinkHub();
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, { closeIdleConversationsAt: async () => [] });

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/worktree hub/i);
    expect(existsSync(hubPath)).toBe(true);
  });

  it('rejects unexpected hub content and keeps the hub', async () => {
    const { hubPath } = await makeWorktreeHub();
    await writeFile(join(hubPath, 'notes.txt'), 'keep me\n', 'utf8');
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, { closeIdleConversationsAt: async () => [] });

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/unrecognized content/i);
    expect(existsSync(hubPath)).toBe(true);
    expect(existsSync(join(hubPath, 'notes.txt'))).toBe(true);
  });

  it('accepts surrounding whitespace on a managed member line', async () => {
    const { hubPath, worktreePath } = await makeWorktreeHub();
    const agentsPath = join(hubPath, 'AGENTS.md');
    const line = seededMemberLine('repo-a', 'code');
    const content = await readFile(agentsPath, 'utf8');
    await writeFile(agentsPath, content.replace(line, ` \t${line}\t `), 'utf8');
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());

    await registry.disbandHub(hubPath);

    expect(existsSync(hubPath)).toBe(false);
    expect(await gitWorktreeList(repoA)).not.toContain(worktreePath);
  });

  it.each(['a missing opening marker', 'a missing closing marker', 'a member line outside the block', 'a partial member line'] as const)(
    'rejects generated instructions with %s',
    async (problem) => {
      const { hubPath, worktreePath } = await makeWorktreeHub('platform', [repoA, repoB]);
      const secondWorktree = join(hubPath, 'repo-b');
      const agentsPath = join(hubPath, 'AGENTS.md');
      const line = seededMemberLine('repo-b', 'code');
      const content = await readFile(agentsPath, 'utf8');
      const edited = {
        'a missing opening marker': content.replace('<!-- pimote:members (managed block) -->', ''),
        'a missing closing marker': content.replace('<!-- /pimote:members -->', ''),
        'a member line outside the block': `${content.replace(`${line}\n`, '')}\n${line}\n`,
        'a partial member line': content.replace(line, `quoted ${line}`),
      }[problem];
      await writeFile(agentsPath, edited, 'utf8');
      await new HubWorktrees(defaultWorktreeGitRunner).stageGenerated(hubPath, ['AGENTS.md', '.gitignore'], true);
      const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());

      await expect(registry.disbandHub(hubPath)).rejects.toThrow(/generated hub instructions were edited/i);

      expect(await readFile(agentsPath, 'utf8')).toBe(edited);
      expect(await gitWorktreeList(repoA)).toContain(worktreePath);
      expect(await gitWorktreeList(repoB)).toContain(secondWorktree);
    },
  );

  it('rejects edited generated instructions even when Git ignores the file', async () => {
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());
    const { hubPath } = await makeWorktreeHub('ignored');
    await writeFile(join(hubPath, 'AGENTS.md'), `${await readFile(join(hubPath, 'AGENTS.md'), 'utf8')}\nIgnored prose\n`, 'utf8');
    await writeFile(join(hubPath, '.git', 'info', 'exclude'), 'AGENTS.md\n', 'utf8');

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/hub repository has uncommitted changes|generated hub instructions/i);
    expect(existsSync(hubPath)).toBe(true);
  });

  it('updates a worktree baseline after removing an Agent without absorbing prose', async () => {
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());
    const hubPath = join(rootDir, 'agent-removal');
    await seedLegacyWorktreeHub(hubPath, [repoA], [agent]);
    await writeFile(join(hubPath, 'AGENTS.md'), `${await readFile(join(hubPath, 'AGENTS.md'), 'utf8')}\nUser prose\n`, 'utf8');

    await registry.removeMember(hubPath, agent);

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/generated hub instructions|hub repository has uncommitted changes/i);
    expect(existsSync(hubPath)).toBe(true);
  });

  it('does not rebaseline user prose when adding a worktree member', async () => {
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());
    const { hubPath } = await makeWorktreeHub('created');
    await writeFile(join(hubPath, 'AGENTS.md'), `${await readFile(join(hubPath, 'AGENTS.md'), 'utf8')}\nUser prose\n`, 'utf8');

    await registry.addMember(hubPath, repoB);

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/generated hub instructions|hub repository has uncommitted changes/i);
    expect(existsSync(hubPath)).toBe(true);
  });

  it('rejects edits to generated files in a legacy hub', async () => {
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree());
    const { hubPath } = await makeWorktreeHub('created');
    await writeFile(join(hubPath, 'AGENTS.md'), '# changed by user\n', 'utf8');

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/generated hub instructions|hub repository has uncommitted changes/i);
    expect(existsSync(hubPath)).toBe(true);
  });

  it('rejects tracked edits to generated hub files', async () => {
    const { hubPath } = await makeWorktreeHub();
    await execFileAsync('git', ['add', 'AGENTS.md'], { cwd: hubPath });
    await execFileAsync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'generated'], { cwd: hubPath });
    await writeFile(join(hubPath, 'AGENTS.md'), '# changed by user\n', 'utf8');
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, { closeIdleConversationsAt: async () => [] });

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/generated hub instructions|hub repository has uncommitted changes/i);
    expect(existsSync(hubPath)).toBe(true);
  });

  it.each(['AGENTS.md', '.gitignore'])('rejects a generated entry with the wrong type: %s', async (name) => {
    const { hubPath } = await makeWorktreeHub();
    await rm(join(hubPath, name), { force: true, recursive: true });
    await mkdir(join(hubPath, name));
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, { closeIdleConversationsAt: async () => [] });

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/generated hub entry has the wrong type/i);
    expect(existsSync(hubPath)).toBe(true);
  });

  it('does not treat memory.md as a generated hub file', async () => {
    const { hubPath } = await makeWorktreeHub();
    await writeFile(join(hubPath, 'memory.md'), 'edited\n', 'utf8');
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, { closeIdleConversationsAt: async () => [] });

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/unrecognized content/i);
    expect(existsSync(hubPath)).toBe(true);
  });

  it('rejects an edited generated gitignore', async () => {
    const { hubPath } = await makeWorktreeHub();
    await writeFile(join(hubPath, '.gitignore'), '/.pimote-hub.json\n/repo-a\n/notes.txt\n', 'utf8');
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, { closeIdleConversationsAt: async () => [] });

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/gitignore was edited/i);
    expect(existsSync(hubPath)).toBe(true);
  });

  it('allows generated hub files and managed worktree children', async () => {
    const { hubPath, worktreePath } = await makeWorktreeHub();
    await writeFile(join(hubPath, '.gitignore'), '/.pimote-hub.json\n/repo-a\n', 'utf8');
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, { closeIdleConversationsAt: async () => [] });

    await registry.disbandHub(hubPath);

    expect(existsSync(hubPath)).toBe(false);
    expect(existsSync(worktreePath)).toBe(false);
  });

  it('rejects when a worktree has uncommitted changes and keeps the hub', async () => {
    const { hubPath, worktreePath } = await makeWorktreeHub();
    await writeFile(join(worktreePath, 'scratch.txt'), 'wip\n', 'utf8');
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, { closeIdleConversationsAt: async () => [] });

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/uncommitted|dirty|changes/i);
    expect(existsSync(worktreePath)).toBe(true);
    expect(existsSync(hubPath)).toBe(true);
  });

  it('rejects when a detached HEAD is not reachable from a branch ref', async () => {
    const { hubPath, worktreePath } = await makeWorktreeHub();
    const gitArgs = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
    await execFileAsync('git', [...gitArgs, 'commit', '--allow-empty', '-m', 'wip'], { cwd: worktreePath });
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, { closeIdleConversationsAt: async () => [] });

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/reachable|detached/i);
    expect(existsSync(hubPath)).toBe(true);
  });

  it('validates every worktree before removing any', async () => {
    const { hubPath, worktreePath } = await makeWorktreeHub('platform', [repoA, repoB]);
    const second = join(hubPath, 'repo-b');
    await writeFile(join(second, 'scratch.txt'), 'wip\n', 'utf8');
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, { closeIdleConversationsAt: async () => [] });

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/dirty|uncommitted|changes/i);

    expect(existsSync(hubPath)).toBe(true);
    expect(await gitWorktreeList(repoA)).toContain(worktreePath);
    expect(await gitWorktreeList(repoB)).toContain(second);
  });

  it.each(['refs/heads/feature', 'refs/remotes/origin/feature'])('allows detached commits reachable from %s', async (ref) => {
    const { hubPath, worktreePath } = await makeWorktreeHub();
    await execFileAsync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'feature'], { cwd: worktreePath });
    await execFileAsync('git', ['update-ref', ref, 'HEAD'], { cwd: worktreePath });
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, { closeIdleConversationsAt: async () => [] });

    await registry.disbandHub(hubPath);

    expect(existsSync(hubPath)).toBe(false);
    const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', ref], { cwd: repoA });
    expect(stdout.trim()).not.toBe('');
  });

  it('leaves the hub and remaining checkout discoverable after a removal failure, so retry succeeds', async () => {
    const { hubPath, worktreePath } = await makeWorktreeHub('platform', [repoA, repoB]);
    const second = join(hubPath, 'repo-b');
    const sources = new Map([
      [worktreePath, repoA],
      [second, repoB],
    ]);
    let removedOne = false;
    let failed = false;
    const worktrees: HubWorktreePort = {
      async recognize(path) {
        const sourcePath = sources.get(path);
        return sourcePath && existsSync(path) ? { worktreePath: path, sourceCandidates: [sourcePath] } : null;
      },
      async createDetached() {
        throw new Error('unexpected creation');
      },
      async validateRemoval() {
        return { dirty: false, detached: true, headReachableFromBranchRef: true };
      },
      async stageGenerated(): Promise<void> {},
      async isDirty(): Promise<boolean> {
        return false;
      },
      async pruneStale(): Promise<void> {},
      async remove({ sourcePath, worktreePath: child }) {
        if (removedOne && !failed) {
          failed = true;
          throw new Error('temporary removal failure');
        }
        await execFileAsync('git', ['worktree', 'remove', child], { cwd: sourcePath });
        removedOne = true;
      },
    };
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), worktrees, { closeIdleConversationsAt: async () => [] });

    await expect(registry.disbandHub(hubPath)).rejects.toThrow();
    expect(existsSync(hubPath)).toBe(true);
    const remaining = [worktreePath, second].filter(existsSync);
    expect(remaining).toHaveLength(1);
    const row = await findRow(registry, hubPath);
    expect(row?.members?.some((member) => member.worktreePath === remaining[0])).toBe(true);
    expect(await readFile(join(hubPath, '.gitignore'), 'utf8')).not.toContain('/repo-a\n');

    await registry.disbandHub(hubPath);
    expect(existsSync(hubPath)).toBe(false);
    expect(await gitWorktreeList(repoA)).not.toContain(worktreePath);
    expect(await gitWorktreeList(repoB)).not.toContain(second);
  });

  it.each(['conversation', 'external pi'])('keeps the hub when a %s remains in a checkout descendant', async (kind) => {
    const { hubPath, worktreePath } = await makeWorktreeHub();
    const cwd = join(worktreePath, 'src');
    await mkdir(cwd);
    const activity = new HubActivity({
      closeIdlePiConversationsAt: async () => (kind === 'conversation' ? [cwd] : []),
      closeIdleExternalConversationsAt: async () => [],
      externalPiWorkingDirectories: async () => (kind === 'external pi' ? [cwd] : []),
    });
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, activity);

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/active|busy|conversation|process/i);

    expect(existsSync(hubPath)).toBe(true);
    expect(await gitWorktreeList(repoA)).toContain(worktreePath);
  });

  it('keeps the hub while a managed external conversation is observed in a checkout descendant', async () => {
    const { hubPath, worktreePath } = await makeWorktreeHub();
    const cwd = join(worktreePath, 'src');
    await mkdir(cwd);
    const conversations = await ExternalConversations.load({
      directory: join(tempDir, 'external-conversations'),
      harnesses: () => [
        {
          id: 'test-harness',
          label: 'Test Harness',
          open: async () => ({ externalId: 'test-conversation', prompt: async () => 'completed', cancel: async () => {}, dispose: async () => {} }),
        },
      ],
      registerMcp: async () => ({ server: { name: 'pimote', url: 'http://localhost/mcp', headers: [] } }),
    });
    try {
      const slot = await conversations.create(cwd, 'test-harness');
      const observer = { clientId: 'observer' };
      slot.attach(observer, () => true);
      const registry = new WorkspaceRegistry(
        makeIndex(),
        storeDir,
        makeTree(),
        undefined,
        new HubActivity({
          closeIdlePiConversationsAt: async () => [],
          closeIdleExternalConversationsAt: (paths) => conversations.closeIdleConversationsAt(paths),
          externalPiWorkingDirectories: async () => [],
        }),
      );

      await expect(registry.disbandHub(hubPath)).rejects.toThrow(/active conversation/);

      expect(existsSync(hubPath)).toBe(true);
      expect(await gitWorktreeList(repoA)).toContain(worktreePath);
      expect(slot.isAttached(observer)).toBe(true);
    } finally {
      await conversations.shutdown();
    }
  });

  it('rejects when the activity port reports a busy path in the hub subtree', async () => {
    const { hubPath, worktreePath } = await makeWorktreeHub();
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, {
      closeIdleConversationsAt: async (paths) => paths.filter((path) => path === worktreePath),
    });

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/active|busy|conversation|process/i);
    expect(existsSync(hubPath)).toBe(true);
    expect(existsSync(worktreePath)).toBe(true);
  });

  it('closes an idle observerless conversation before the remaining guards run', async () => {
    const { hubPath, worktreePath } = await makeWorktreeHub();
    await writeFile(join(worktreePath, 'scratch.txt'), 'wip\n', 'utf8');
    const closeRequests: Array<ReadonlyArray<string>> = [];
    const registry = new WorkspaceRegistry(makeIndex(), storeDir, makeTree(), undefined, {
      closeIdleConversationsAt: async (paths) => {
        // The idle conversation slot was closed; nothing remains busy.
        closeRequests.push(paths);
        return [];
      },
    });

    await expect(registry.disbandHub(hubPath)).rejects.toThrow(/uncommitted|dirty|changes/i);
    // The close request covers the hub and the nested checkout, whatever the
    // worktree's dirty state is, and the dirty guard still keeps the hub.
    expect(closeRequests[0]).toContain(hubPath);
    expect(closeRequests[0]).toContain(worktreePath);
    expect(existsSync(hubPath)).toBe(true);
  });
});
