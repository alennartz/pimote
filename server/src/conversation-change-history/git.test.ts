import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceRegistry } from '../workspace-registry.js';
import { scanWorkspaceModel } from '../workspace-model/index.js';
import { hubAgentsMarkdown } from '../hub-agents-md.js';
import { RepoIndex } from '../repo-index.js';
import { ConversationRecords } from '../conversation-records.js';
import { ConversationSummaryIndex } from '../conversation-summaries.js';
import { captureCheckout, CheckoutCaptureCache, discoverCheckouts, resolveCwdCheckout, sameCheckout } from './git.js';
import { ConversationChangeRecorder } from './recorder.js';
import type { Checkout, GitDiscovery, GitObservation } from './git.js';

const execFileAsync = promisify(execFile);
const fixtureEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
for (const key of Object.keys(fixtureEnv)) {
  if (
    [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_COMMON_DIR',
      'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_NAMESPACE',
      'GIT_CEILING_DIRECTORIES',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_PARAMETERS',
    ].includes(key) ||
    key.startsWith('GIT_CONFIG_KEY_') ||
    key.startsWith('GIT_CONFIG_VALUE_')
  ) {
    delete fixtureEnv[key];
  }
}

const noMembers = { readHistoryWorkspace: async () => ({ kind: 'none' as const }) };
const limit = 10 * 1024 * 1024;
let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'conversation-history-git-'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tempDir, { recursive: true, force: true });
});

async function git(cwd: string, args: Array<string>): Promise<string> {
  const result = await execFileAsync('git', args, { cwd, env: fixtureEnv, encoding: 'utf8', maxBuffer: 24 * 1024 * 1024 });
  return result.stdout;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", String.raw`'\''`)}'`;
}

async function initRepo(path: string, commit = true): Promise<void> {
  await mkdir(path, { recursive: true });
  await git(path, ['-c', 'init.defaultBranch=main', 'init']);
  await git(path, ['config', 'user.name', 'Fixture']);
  await git(path, ['config', 'user.email', 'fixture@example.test']);
  if (commit) {
    await git(path, ['commit', '--allow-empty', '-m', 'initial']);
  }
}

async function put(root: string, path: string, content: string | Buffer): Promise<void> {
  const target = join(root, path);
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, content);
}

function found<T>(result: GitDiscovery<T>): T {
  expect(result.kind).toBe('found');
  if (result.kind !== 'found') {
    throw new Error('checkout discovery unavailable');
  }
  return result.value;
}

async function checkout(root: string): Promise<Checkout> {
  const scope = found(await discoverCheckouts(root, noMembers));
  expect(scope).toHaveLength(1);
  return scope[0];
}

function available(observation: GitObservation): Extract<GitObservation, { kind: 'available' }> {
  expect(observation.kind).toBe('available');
  if (observation.kind !== 'available') {
    throw new Error('checkout unavailable');
  }
  return observation;
}

type Entry = { mode: string; type: string; oid: string };

async function treeEntries(repo: string, tree: string): Promise<Map<string, Entry>> {
  const output = await git(repo, ['ls-tree', '-r', '-z', '--full-tree', tree]);
  return new Map(
    output
      .split('\0')
      .filter(Boolean)
      .map((record) => {
        const match = /^(\d+) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(record);
        if (!match) {
          throw new Error(`Invalid Git tree record: ${record}`);
        }
        return [match[4], { mode: match[1], type: match[2], oid: match[3] }];
      }),
  );
}

async function blob(repo: string, entries: Map<string, Entry>, path: string): Promise<string> {
  const entry = entries.get(path);
  expect(entry).toBeDefined();
  return git(repo, ['cat-file', 'blob', entry!.oid]);
}

function registry(root: string): WorkspaceRegistry {
  const index = new RepoIndex([root]);
  return new WorkspaceRegistry(index, join(tempDir, 'registry'), { tree: () => scanWorkspaceModel({ roots: [root] }) });
}

describe('checkout discovery availability', () => {
  it.skipIf(process.platform === 'win32')(
    'rejects an invalid-byte checkout instead of selecting its replacement-character neighbor',
    async () => {
      const invalid = Buffer.concat([Buffer.from(`${tempDir}/`), Buffer.from([0xff])]);
      const replacement = join(tempDir, '�');
      const alias = join(tempDir, 'alias');
      await mkdir(invalid);
      await symlink(invalid, alias);
      await initRepo(alias);
      await initRepo(replacement);
      await put(alias, 'owner', 'invalid-byte checkout');
      await put(replacement, 'owner', 'replacement-character checkout');
      expect(await realpath(alias, { encoding: 'buffer' })).toEqual(invalid);
      expect(Buffer.from(replacement)).not.toEqual(invalid);

      const valid = found(await resolveCwdCheckout(replacement));
      const entries = await treeEntries(replacement, available(await captureCheckout(valid)).tree);
      expect(await blob(replacement, entries, 'owner')).toBe('replacement-character checkout');
      expect(await resolveCwdCheckout(alias)).toEqual({ kind: 'unavailable' });
      expect(await discoverCheckouts(alias, noMembers)).toEqual({ kind: 'unavailable' });

      const service = new ConversationChangeRecorder({
        stateDir: join(tempDir, 'state'),
        workspaces: noMembers,
        conversationRecords: new ConversationRecords(new ConversationSummaryIndex(join(tempDir, 'agent'))),
      });
      const before = await git(replacement, ['for-each-ref', '--format=%(refname) %(objectname)']);
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await service.ensureBaseline('fixture', alias);
      } finally {
        warning.mockRestore();
      }
      expect(await service.read('fixture')).toBeUndefined();
      expect(await git(replacement, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(before);
      expect(await readFile(join(replacement, 'owner'), 'utf8')).toBe('replacement-character checkout');
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'rejects an invalid-byte Git storage locator instead of its replacement-character neighbor',
    async () => {
      const invalid = Buffer.concat([Buffer.from(`${tempDir}/`), Buffer.from([0xff])]);
      const replacement = join(tempDir, '�');
      const alias = join(tempDir, 'alias');
      const linked = join(tempDir, 'first', 'linked');
      const otherLinked = join(tempDir, 'second', 'linked');
      await mkdir(invalid);
      await symlink(invalid, alias);
      await initRepo(alias);
      await initRepo(replacement);
      await git(alias, ['worktree', 'add', '--detach', linked, 'HEAD']);
      await git(replacement, ['worktree', 'add', '--detach', otherLinked, 'HEAD']);
      await put(linked, 'owner', 'invalid-byte Git storage');
      await put(otherLinked, 'owner', 'replacement-character Git storage');
      expect(await realpath(alias, { encoding: 'buffer' })).toEqual(invalid);
      expect(await realpath(join(replacement, '.git', 'worktrees', 'linked'))).toContain('�');

      const valid = found(await resolveCwdCheckout(otherLinked));
      const entries = await treeEntries(otherLinked, available(await captureCheckout(valid)).tree);
      expect(await blob(otherLinked, entries, 'owner')).toBe('replacement-character Git storage');
      expect(await resolveCwdCheckout(linked)).toEqual({ kind: 'unavailable' });
      expect(await discoverCheckouts(linked, noMembers)).toEqual({ kind: 'unavailable' });
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a hub member with an invalid-byte target even when a replacement-character checkout exists',
    async () => {
      const roots = join(tempDir, 'roots');
      const hub = join(roots, 'hub');
      const invalid = Buffer.concat([Buffer.from(`${roots}/member-`), Buffer.from([0xff])]);
      const replacement = join(roots, 'member-�');
      const alias = join(tempDir, 'member-alias');
      await initRepo(hub);
      await mkdir(invalid);
      await symlink(invalid, alias);
      await initRepo(alias);
      await initRepo(replacement);
      await put(alias, 'owner', 'invalid-byte member target');
      await put(replacement, 'owner', 'replacement-character checkout');
      const link = join(hub, 'member');
      await symlink(invalid, link);

      expect(await discoverCheckouts(hub, registry(roots))).toEqual({ kind: 'unavailable' });
      await unlink(link);
      await symlink(replacement, link);
      const recovered = found(await discoverCheckouts(hub, registry(roots)));
      const member = recovered.find((item) => item.label === 'member')!;
      expect(member.checkoutPath).toBe(replacement);
      expect(await blob(replacement, await treeEntries(replacement, available(await captureCheckout(member)).tree), 'owner')).toBe('replacement-character checkout');
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'rejects an invalid-byte member name rather than selecting its replacement-character neighbor',
    async () => {
      const roots = join(tempDir, 'roots');
      const hub = join(roots, 'hub');
      const first = join(roots, 'first');
      const second = join(roots, 'second');
      await initRepo(hub);
      await initRepo(first);
      await initRepo(second);
      const invalidName = Buffer.concat([Buffer.from(`${hub}/`), Buffer.from([0xff])]);
      const validName = join(hub, '�');
      await symlink(first, invalidName);
      await symlink(second, validName);
      await put(first, 'owner', 'invalid-byte member');
      await put(second, 'owner', 'replacement-character member');

      const workspaces = registry(roots);
      expect(await discoverCheckouts(hub, workspaces)).toEqual({ kind: 'unavailable' });
      await unlink(invalidName);
      const recovered = found(await discoverCheckouts(hub, registry(roots)));
      const member = recovered.find((item) => item.label === '�')!;
      expect(member.checkoutPath).toBe(second);
      expect(await blob(second, await treeEntries(second, available(await captureCheckout(member)).tree), 'owner')).toBe('replacement-character member');
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'does not infer a linked-worktree member from a lossy source checkout name',
    async () => {
      const roots = join(tempDir, 'roots');
      const hub = join(roots, 'hub');
      const invalid = Buffer.concat([Buffer.from(`${roots}/source-`), Buffer.from([0xff])]);
      const replacement = join(roots, 'source-�');
      const alias = join(tempDir, 'source-alias');
      const origin = join(tempDir, 'origin');
      const linked = join(hub, 'linked');
      await initRepo(hub);
      await initRepo(origin);
      await mkdir(invalid);
      await symlink(invalid, alias);
      await git(origin, ['worktree', 'add', '--detach', alias, 'HEAD']);
      await initRepo(replacement);
      await git(origin, ['worktree', 'add', '--detach', linked, 'HEAD']);
      await put(linked, 'owner', 'unrelated linked checkout');
      await put(replacement, 'owner', 'replacement-character source');
      expect(await realpath(alias, { encoding: 'buffer' })).toEqual(invalid);
      const sourceListing = await execFileAsync('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: linked, env: fixtureEnv, encoding: 'buffer' });
      expect(sourceListing.stdout.includes(invalid)).toBe(true);
      expect(found(await resolveCwdCheckout(linked)).commonGitDir).toBe(join(origin, '.git'));

      expect(await discoverCheckouts(hub, registry(roots))).toEqual({ kind: 'unavailable' });
      const service = new ConversationChangeRecorder({
        stateDir: join(tempDir, 'state'),
        workspaces: registry(roots),
        conversationRecords: new ConversationRecords(new ConversationSummaryIndex(join(tempDir, 'agent'))),
      });
      const before = await git(origin, ['for-each-ref', '--format=%(refname) %(objectname)']);
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await service.ensureBaseline('fixture', hub);
      } finally {
        warning.mockRestore();
      }
      expect(await service.read('fixture')).toBeUndefined();
      expect(await git(origin, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(before);
      const direct = found(await resolveCwdCheckout(linked));
      expect(await blob(linked, await treeEntries(linked, available(await captureCheckout(direct)).tree), 'owner')).toBe('unrelated linked checkout');
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a worktree source alias whose canonical path has invalid bytes',
    async () => {
      const roots = join(tempDir, 'roots');
      const hub = join(roots, 'hub');
      const invalid = Buffer.concat([Buffer.from(`${roots}/source-`), Buffer.from([0xff])]);
      const replacement = join(roots, 'source-�');
      const registered = join(roots, 'registered');
      const origin = join(tempDir, 'origin');
      const linked = join(hub, 'linked');
      await initRepo(hub);
      await initRepo(origin);
      await git(origin, ['worktree', 'add', '--detach', registered, 'HEAD']);
      await rename(registered, invalid);
      await symlink(invalid, registered);
      await initRepo(replacement);
      await git(origin, ['worktree', 'add', '--detach', linked, 'HEAD']);
      const listing = await execFileAsync('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: linked, env: fixtureEnv, encoding: 'buffer' });
      expect(listing.stdout.includes(Buffer.from(registered))).toBe(true);
      expect(listing.stdout.includes(invalid)).toBe(false);
      expect(await realpath(registered, { encoding: 'buffer' })).toEqual(invalid);

      expect(await discoverCheckouts(hub, registry(roots))).toEqual({ kind: 'unavailable' });
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'does not infer hub membership from a lossy workspace scan outside the hub',
    async () => {
      const roots = join(tempDir, 'roots');
      const hub = join(roots, 'hub');
      const outside = join(tempDir, 'outside');
      const invalid = Buffer.concat([Buffer.from(`${outside}/source-`), Buffer.from([0xff])]);
      const replacement = join(outside, 'source-�');
      const alias = join(tempDir, 'source-alias');
      const origin = join(tempDir, 'origin');
      const linked = join(hub, 'linked');
      await initRepo(hub);
      await initRepo(origin);
      await mkdir(outside);
      await mkdir(invalid);
      await symlink(invalid, alias);
      await initRepo(alias);
      await symlink(invalid, join(roots, 'polluter'));
      await git(origin, ['worktree', 'add', '--detach', replacement, 'HEAD']);
      await git(origin, ['worktree', 'add', '--detach', linked, 'HEAD']);
      expect(await realpath(join(roots, 'polluter'), { encoding: 'buffer' })).toEqual(invalid);
      expect(found(await resolveCwdCheckout(linked)).commonGitDir).toBe(join(origin, '.git'));
      const listedAlias = join(tempDir, 'listed-source-alias');
      await symlink(replacement, listedAlias);
      const index = new RepoIndex([roots]);
      index.registerSource({
        id: 'listed',
        list: async () => [
          { kind: 'repo', path: replacement, name: 'source-�', branch: null, dirty: false, ahead: 0, behind: 0 },
          { kind: 'repo', path: listedAlias, name: 'listed-source-alias', branch: null, dirty: false, ahead: 0, behind: 0 },
        ],
      });
      const workspaces = new WorkspaceRegistry(index, join(tempDir, 'registry'), { tree: () => scanWorkspaceModel({ roots: [roots] }) });

      expect(await discoverCheckouts(hub, workspaces)).toEqual({ kind: 'unavailable' });
      await unlink(join(roots, 'polluter'));
      const recovered = found(await discoverCheckouts(hub, workspaces));
      expect(recovered.find((item) => item.label === 'linked')?.commonGitDir).toBe(join(origin, '.git'));
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a workspace scan with colliding invalid-byte and replacement-character directory names',
    async () => {
      const roots = join(tempDir, 'roots');
      const hub = join(roots, 'hub');
      const invalid = Buffer.concat([Buffer.from(`${roots}/source-`), Buffer.from([0xff])]);
      const replacement = join(roots, 'source-�');
      const alias = join(tempDir, 'source-alias');
      const origin = join(tempDir, 'origin');
      const linked = join(hub, 'linked');
      const otherHub = join(roots, 'other-hub');
      const safeMember = join(roots, 'safe-member');
      await initRepo(hub);
      await initRepo(origin);
      await initRepo(otherHub);
      await initRepo(safeMember);
      await symlink(safeMember, join(otherHub, 'safe-member'));
      await mkdir(invalid);
      await symlink(invalid, alias);
      await initRepo(alias);
      await git(origin, ['worktree', 'add', '--detach', replacement, 'HEAD']);
      await git(origin, ['worktree', 'add', '--detach', linked, 'HEAD']);
      await put(linked, 'owner', 'linked checkout');
      expect(await realpath(alias, { encoding: 'buffer' })).toEqual(invalid);
      expect(await realpath(replacement, { encoding: 'buffer' })).toEqual(Buffer.from(replacement));

      expect(await discoverCheckouts(hub, registry(roots))).toEqual({ kind: 'unavailable' });
      const unaffected = found(await discoverCheckouts(otherHub, registry(roots)));
      expect(unaffected.map((item) => item.label).sort()).toEqual(['.', 'safe-member']);
      await rm(invalid, { recursive: true });
      const recovered = found(await discoverCheckouts(hub, registry(roots)));
      const member = recovered.find((item) => item.label === 'linked')!;
      expect(member.commonGitDir).toBe(join(origin, '.git'));
      expect(await blob(linked, await treeEntries(linked, available(await captureCheckout(member)).tree), 'owner')).toBe('linked checkout');
    },
    30_000,
  );

  it('preserves a byte-order mark in checkout and Git storage paths', async () => {
    const repo = join(tempDir, '\ufeffrepo');
    await initRepo(repo);
    const result = found(await resolveCwdCheckout(repo));
    expect(result.checkoutPath).toBe(repo);
    expect(result.gitDir).toBe(join(repo, '.git'));
    expect((await captureCheckout(result)).kind).toBe('available');
  }, 30_000);

  it('recognizes a non-Git directory at a filesystem boundary', async ({ skip }) => {
    const directory = '/dev';
    const [root, mount] = await Promise.all([stat('/').catch(() => null), stat(directory).catch(() => null)]);
    if (!root || !mount || root.dev === mount.dev) {
      skip();
      return;
    }
    const diagnostic = await git(directory, ['rev-parse', '--show-toplevel']).then(
      () => '',
      (error: unknown) => (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : ''),
    );
    if (!diagnostic.includes('Stopping at filesystem boundary')) {
      skip();
      return;
    }
    expect(await resolveCwdCheckout(directory)).toEqual({ kind: 'none' });
  });

  it('distinguishes a confirmed non-Git workspace from failed checkout discovery', async () => {
    const plain = join(tempDir, 'plain');
    const broken = join(tempDir, 'broken');
    await mkdir(plain);
    await mkdir(broken);
    await writeFile(join(broken, '.git'), `gitdir: ${join(tempDir, 'missing-storage')}\n`);

    expect(await resolveCwdCheckout(plain)).toEqual({ kind: 'none' });
    expect(await resolveCwdCheckout(broken)).toEqual({ kind: 'unavailable' });
    expect(await resolveCwdCheckout(join(tempDir, 'missing'))).toEqual({ kind: 'unavailable' });
    const failedListing = {
      readHistoryWorkspace: async () => {
        throw new Error('workspace discovery failed');
      },
    };
    expect(await discoverCheckouts(plain, failedListing)).toEqual({ kind: 'unavailable' });
    vi.stubEnv('PATH', join(tempDir, 'no-git'));
    expect(await resolveCwdCheckout(plain)).toEqual({ kind: 'unavailable' });
  }, 30_000);

  it('keeps a known checkout unavailable after its Git directory disappears while resolving a nested checkout', async () => {
    const outer = join(tempDir, 'outer');
    const repo = join(outer, 'repo');
    const nested = join(repo, 'nested');
    const plain = join(tempDir, 'repo-sibling');
    const alias = join(tempDir, 'alias');
    await initRepo(outer);
    await initRepo(repo);
    await initRepo(nested);
    await mkdir(join(repo, 'child'));
    await mkdir(plain);
    await symlink(repo, alias);
    const stored = found(await resolveCwdCheckout(repo));
    const nestedBefore = found(await resolveCwdCheckout(nested));
    const gitDir = join(repo, '.git');
    const paused = join(repo, '.git-paused');

    await rename(gitDir, paused);
    try {
      expect(await resolveCwdCheckout(join(alias, 'child'), [stored])).toEqual({ kind: 'unavailable' });
      expect(await resolveCwdCheckout(plain, [stored])).toEqual({ kind: 'none' });
      const nestedDuring = found(await resolveCwdCheckout(nested, [stored]));
      expect(sameCheckout(nestedBefore, nestedDuring)).toBe(true);
      expect((await captureCheckout(stored)).kind).toBe('unavailable');
    } finally {
      await rename(paused, gitDir);
    }
    expect(sameCheckout(stored, found(await resolveCwdCheckout(repo, [stored])))).toBe(true);
  }, 30_000);

  it.skipIf(process.platform === 'win32')(
    'captures a direct member resolved through a symlink before dot-dot without expanding unrelated repositories',
    async () => {
      const roots = join(tempDir, 'roots');
      const hub = join(roots, 'hub');
      const member = join(roots, 'member');
      const nested = join(hub, 'unrelated');
      await initRepo(hub);
      await initRepo(member);
      await initRepo(nested);
      await mkdir(join(roots, 'bridge-target'));
      await symlink(join(roots, 'bridge-target'), join(hub, 'bridge'));
      await symlink('bridge/../member', join(hub, 'linked-member'));
      await put(member, 'member-only', 'real member');
      await put(nested, 'foreign-only', 'unrelated checkout');

      const scope = found(await discoverCheckouts(hub, registry(roots)));
      expect(scope.map((checkout) => checkout.label).sort()).toEqual(['.', 'linked-member']);
      const selected = scope.find((checkout) => checkout.label === 'linked-member')!;
      expect(selected.checkoutPath).toBe(member);
      const memberEntries = await treeEntries(member, available(await captureCheckout(selected)).tree);
      expect(await blob(member, memberEntries, 'member-only')).toBe('real member');
      const rootEntries = await treeEntries(hub, available(await captureCheckout(scope.find((checkout) => checkout.label === '.')!)).tree);
      expect([...rootEntries.keys()].some((path) => path.startsWith('unrelated/'))).toBe(false);
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'keeps a proven dangling member unavailable until its real target resolves',
    async () => {
      const roots = join(tempDir, 'roots');
      const hub = join(roots, 'hub');
      const member = join(roots, 'member');
      await initRepo(hub);
      await mkdir(join(roots, 'bridge-target'));
      await symlink(join(roots, 'bridge-target'), join(hub, 'bridge'));
      await symlink('bridge/../member', join(hub, 'linked-member'));
      await writeFile(join(hub, 'AGENTS.md'), hubAgentsMarkdown({ name: 'hub', members: [{ name: 'linked-member', nature: 'code' }] }));
      expect(await discoverCheckouts(hub, registry(roots))).toEqual({ kind: 'unavailable' });

      await initRepo(member);
      const recovered = found(await discoverCheckouts(hub, registry(roots)));
      expect(recovered.find((checkout) => checkout.label === 'linked-member')?.checkoutPath).toBe(member);
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports a member with an inaccessible target as unavailable rather than dangling',
    async () => {
      const roots = join(tempDir, 'roots');
      const hub = join(roots, 'hub');
      const blocked = join(roots, 'blocked');
      const member = join(blocked, 'member');
      await initRepo(hub);
      await initRepo(member);
      await symlink(member, join(hub, 'member'));
      expect(found(await discoverCheckouts(hub, registry(roots))).some((item) => item.checkoutPath === member)).toBe(true);

      await chmod(blocked, 0);
      try {
        expect(await discoverCheckouts(hub, registry(roots))).toEqual({ kind: 'unavailable' });
      } finally {
        await chmod(blocked, 0o755);
      }
      expect(found(await discoverCheckouts(hub, registry(roots))).some((item) => item.checkoutPath === member)).toBe(true);
    },
    30_000,
  );

  it('records an ordinary checkout with an unproven dangling file symlink', async () => {
    const roots = join(tempDir, 'roots');
    const repo = join(roots, 'repo');
    await initRepo(repo);
    await symlink('missing-file', join(repo, 'file-link'));

    const scope = found(await discoverCheckouts(repo, registry(roots)));
    expect(scope).toHaveLength(1);
    const entries = await treeEntries(repo, available(await captureCheckout(scope[0])).tree);
    expect(entries.get('file-link')?.mode).toBe('120000');
    expect(await blob(repo, entries, 'file-link')).toBe('missing-file');
  }, 30_000);

  it('includes the detached root, isolated member and shared checkout of a managed task outside discovery', async () => {
    const { taskHistoryWorkspace } = await import('../task-conversations.js');
    const hub = join(tempDir, 'repos', 'hub');
    const api = join(tempDir, 'repos', 'api');
    const shared = join(tempDir, 'repos', 'shared');
    const task = join(tempDir, 'tasks', 'hub');
    for (const repo of [hub, api, shared]) {
      await initRepo(repo);
    }
    await git(hub, ['worktree', 'add', '--detach', task, 'HEAD']);
    await git(api, ['worktree', 'add', '--detach', join(task, 'api'), 'HEAD']);
    await symlink(shared, join(task, 'shared'));
    const workspaces = {
      readHistoryWorkspace: async () =>
        taskHistoryWorkspace({
          id: 'task',
          name: 'Test',
          primary: hub,
          path: task,
          createdAt: 1,
          state: 'active',
          checkouts: [
            { name: 'hub', source: hub, mode: 'worktree' },
            { name: 'api', source: api, mode: 'worktree' },
            { name: 'shared', source: shared, mode: 'shared' },
          ],
        }),
    };
    const scope = found(await discoverCheckouts(task, workspaces));
    expect(scope.map((checkout) => checkout.checkoutPath).sort()).toEqual([task, join(task, 'api'), shared].sort());
    await unlink(join(task, 'shared'));
    await symlink(api, join(task, 'shared'));
    expect((await discoverCheckouts(task, workspaces)).kind).toBe('unavailable');
  });

  it('does not publish a partial hub scope when a detached member cannot be verified', async () => {
    const roots = join(tempDir, 'roots');
    const hub = join(roots, 'hub');
    const source = join(roots, 'source');
    const external = join(roots, 'external');
    const member = join(hub, 'source');
    await initRepo(hub);
    await initRepo(source);
    await initRepo(external);
    await git(source, ['worktree', 'add', '--detach', member, 'HEAD']);
    await symlink(external, join(hub, 'external'));
    await writeFile(join(hub, 'AGENTS.md'), hubAgentsMarkdown({ name: 'hub', members: [{ name: 'external', nature: 'code' }] }));
    const workspaces = registry(roots);
    const frozen = found(await discoverCheckouts(hub, workspaces));
    expect(frozen.map((checkout) => checkout.label).sort()).toEqual(['.', 'external', 'source']);
    const storedMember = frozen.find((checkout) => checkout.label === 'source')!;
    const storage = join(source, '.git');
    const pausedStorage = join(source, '.git-paused');

    await rename(storage, pausedStorage);
    try {
      expect(await discoverCheckouts(hub, workspaces)).toEqual({ kind: 'unavailable' });
      expect(await resolveCwdCheckout(member)).toEqual({ kind: 'unavailable' });
      expect(await captureCheckout(storedMember)).toEqual({ kind: 'unavailable' });
    } finally {
      await rename(pausedStorage, storage);
    }
    const recovered = found(await discoverCheckouts(hub, workspaces));
    const sameMember = recovered.find((checkout) => sameCheckout(storedMember, checkout));
    expect(sameMember?.id).toBe(storedMember.id);
    expect((await captureCheckout(storedMember)).kind).toBe('available');
    const missingExternal = join(tempDir, 'missing-external');
    await rename(external, missingExternal);
    try {
      expect(await discoverCheckouts(hub, workspaces)).toEqual({ kind: 'unavailable' });
    } finally {
      await rename(missingExternal, external);
    }
    expect((await discoverCheckouts(hub, workspaces)).kind).toBe('found');
  }, 30_000);
});

describe('trusted child cwd checkout lookup', () => {
  it('matches aliases and subdirectories to the frozen hub member without expanding the child hub', async () => {
    const roots = join(tempDir, 'roots');
    const hub = join(roots, 'hub');
    const member = join(roots, 'member-hub');
    const deep = join(roots, 'deep');
    await initRepo(hub);
    await initRepo(member);
    await initRepo(deep);
    await mkdir(join(member, 'src'));
    await symlink(member, join(hub, 'member'));
    await symlink(deep, join(member, 'deep'));
    const alias = join(tempDir, 'member-alias');
    await symlink(member, alias);

    const scope = found(await discoverCheckouts(hub, registry(roots)));
    expect(scope.map((checkout) => checkout.label).sort()).toEqual(['.', 'member']);
    const recorded = scope.find((checkout) => checkout.label === 'member');
    expect(recorded).toBeDefined();
    const childCheckout = found(await resolveCwdCheckout(join(alias, 'src')));
    expect(childCheckout.checkoutPath).toBe(member);
    expect(childCheckout.id).toBe(recorded?.id);
    expect(sameCheckout(recorded!, childCheckout)).toBe(true);
    const childHub = found(await resolveCwdCheckout(member));
    expect(childHub.checkoutPath).toBe(member);
    expect(childHub.id).toBe(childCheckout.id);
  }, 30_000);

  it('distinguishes linked worktrees while unifying aliases of each checkout', async () => {
    const source = join(tempDir, 'source');
    const linked = join(tempDir, 'linked');
    const alias = join(tempDir, 'linked-alias');
    await initRepo(source);
    await git(source, ['worktree', 'add', '--detach', linked, 'HEAD']);
    await mkdir(join(linked, 'nested'));
    await symlink(linked, alias);

    const first = found(await resolveCwdCheckout(source));
    const second = found(await resolveCwdCheckout(linked));
    const aliasCheckout = found(await resolveCwdCheckout(join(alias, 'nested')));
    expect(first.commonGitDir).toBe(second.commonGitDir);
    expect(first.id).not.toBe(second.id);
    expect(sameCheckout(first, second)).toBe(false);
    expect(aliasCheckout.id).toBe(second.id);
    expect(sameCheckout(second, aliasCheckout)).toBe(true);
  }, 30_000);

  it('matches stored checkout identities but distinguishes a replacement at the same path', async () => {
    const repo = join(tempDir, 'repo');
    const previous = join(tempDir, 'old-repo');
    const plain = join(tempDir, 'plain');
    await initRepo(repo);
    await mkdir(plain);
    const checkout = found(await resolveCwdCheckout(repo));
    const stored = { ...checkout, id: createHash('sha256').update(checkout.checkoutPath).digest('hex'), label: 'old-member' };
    expect(sameCheckout(stored, checkout)).toBe(true);
    expect([stored].find((candidate) => sameCheckout(candidate, checkout))?.id).toBe(stored.id);
    expect((await captureCheckout(stored)).kind).toBe('available');
    expect(await resolveCwdCheckout(plain)).toEqual({ kind: 'none' });

    await rename(repo, previous);
    expect(await resolveCwdCheckout(repo)).toEqual({ kind: 'unavailable' });
    expect(await captureCheckout(stored)).toEqual({ kind: 'unavailable' });
    await initRepo(repo);
    const replacement = found(await resolveCwdCheckout(repo));
    expect(replacement.checkoutPath).toBe(checkout.checkoutPath);
    expect(replacement.id).not.toBe(checkout.id);
    expect(sameCheckout(stored, replacement)).toBe(false);
  }, 30_000);

  it('resolves directly targeted submodules and nested repositories without adding their contents to the parent', async () => {
    const parent = join(tempDir, 'parent');
    const source = join(tempDir, 'submodule-source');
    const nested = join(parent, 'nested-repo');
    await initRepo(parent);
    await initRepo(source);
    await put(source, 'inside', 'submodule contents\n');
    await git(source, ['add', '--', 'inside']);
    await git(source, ['commit', '-m', 'submodule contents']);
    await git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--', source, 'modules/lib']);
    const submodule = join(parent, 'modules/lib');
    await initRepo(nested);
    await put(nested, 'local', 'nested contents\n');

    const parentCheckout = found(await resolveCwdCheckout(parent));
    const submoduleCheckout = found(await resolveCwdCheckout(submodule));
    const nestedCheckout = found(await resolveCwdCheckout(nested));
    expect(submoduleCheckout.checkoutPath).toBe(submodule);
    expect(nestedCheckout.checkoutPath).toBe(nested);
    expect(sameCheckout(parentCheckout, submoduleCheckout)).toBe(false);
    expect(sameCheckout(parentCheckout, nestedCheckout)).toBe(false);
    const parentTree = await treeEntries(parent, available(await captureCheckout(parentCheckout)).tree);
    expect(parentTree.get('modules/lib')?.mode).toBe('160000');
    expect([...parentTree.keys()].some((path) => path.startsWith('modules/lib/'))).toBe(false);
    expect([...parentTree.keys()].some((path) => path.startsWith('nested-repo/'))).toBe(false);
    const submoduleTree = await treeEntries(submodule, available(await captureCheckout(submoduleCheckout)).tree);
    const nestedTree = await treeEntries(nested, available(await captureCheckout(nestedCheckout)).tree);
    expect(await blob(submodule, submoduleTree, 'inside')).toBe('submodule contents\n');
    expect(await blob(nested, nestedTree, 'local')).toBe('nested contents\n');
  }, 30_000);
});

describe('conversation change history Git capture', () => {
  it('captures working bytes and paths on an unborn branch without changing user staging', async () => {
    const repo = join(tempDir, '-repo 雪\nworkspace');
    await initRepo(repo, false);
    await put(repo, 'tracked.txt', 'staged bytes\n');
    await put(repo, 'removed.txt', 'staged then removed\n');
    await git(repo, ['add', '--', 'tracked.txt', 'removed.txt']);
    await put(repo, 'tracked.txt', 'working bytes\n');
    await unlink(join(repo, 'removed.txt'));
    await put(repo, '-dash space\t雪\nname', 'unusual name\n');
    await put(repo, 'nested/directory/file.txt', 'nested content\n');
    await put(repo, 'run me', '#!/bin/sh\n');
    await chmod(join(repo, 'run me'), 0o755);
    const outside = join(tempDir, 'outside');
    await mkdir(outside);
    await put(outside, 'secret.txt', 'outside\n');
    await symlink(outside, join(repo, 'external link'));

    const indexBefore = await readFile(join(repo, '.git', 'index'));
    const statusBefore = await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const headBefore = await readFile(join(repo, '.git', 'HEAD'), 'utf8');
    const refsBefore = await git(repo, ['for-each-ref', '--format=%(refname):%(objectname)']);
    const observed = available(await captureCheckout(await checkout(repo)));
    const entries = await treeEntries(repo, observed.tree);

    expect(await blob(repo, entries, 'tracked.txt')).toBe('working bytes\n');
    expect(await blob(repo, entries, '-dash space\t雪\nname')).toBe('unusual name\n');
    expect(await blob(repo, entries, 'nested/directory/file.txt')).toBe('nested content\n');
    expect(entries.has('removed.txt')).toBe(false);
    expect(entries.get('run me')?.mode).toBe('100755');
    expect(entries.get('external link')?.mode).toBe('120000');
    expect(await blob(repo, entries, 'external link')).toBe(outside);
    expect([...entries.keys()].some((path) => path.includes('secret.txt'))).toBe(false);
    expect(observed.omitted).toEqual([]);
    expect(await git(repo, ['show', ':tracked.txt'])).toBe('staged bytes\n');
    expect(await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).toBe(statusBefore);
    expect(await readFile(join(repo, '.git', 'index'))).toEqual(indexBefore);
    expect(await readFile(join(repo, '.git', 'HEAD'), 'utf8')).toBe(headBefore);
    expect(await git(repo, ['for-each-ref', '--format=%(refname):%(objectname)'])).toBe(refsBefore);
  }, 30_000);

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'rejects enumeration when ignore rules or a directory cannot be read',
    async () => {
      const repo = join(tempDir, 'repo');
      await initRepo(repo);
      await put(repo, '.gitignore', 'secret\n');
      await put(repo, 'secret', 'private\n');
      await put(repo, 'nested/.gitignore', 'nested-secret\n');
      await put(repo, 'nested/nested-secret', 'private nested file\n');
      await mkdir(join(repo, 'unreadable-directory'));
      const globalExcludes = join(tempDir, 'global-excludes');
      await writeFile(globalExcludes, 'other-secret\n');
      await put(repo, 'other-secret', 'private too\n');
      await git(repo, ['config', 'core.excludesFile', globalExcludes]);
      const scope = await checkout(repo);

      for (const target of [join(repo, '.gitignore'), join(repo, 'nested/.gitignore'), join(repo, '.git/info/exclude'), join(repo, 'unreadable-directory'), globalExcludes]) {
        const original = (await stat(target)).mode & 0o777;
        await chmod(target, 0);
        try {
          expect(await captureCheckout(scope)).toEqual({ kind: 'unavailable' });
        } finally {
          await chmod(target, original);
        }
      }
      const entries = await treeEntries(repo, available(await captureCheckout(scope)).tree);
      expect(entries.has('secret')).toBe(false);
      expect(entries.has('nested/nested-secret')).toBe(false);
      expect(entries.has('other-secret')).toBe(false);
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'does not snapshot a file ignored during enumeration',
    async () => {
      const repo = join(tempDir, 'repo');
      const wrappers = join(tempDir, 'wrappers');
      const triggered = join(tempDir, 'triggered');
      await initRepo(repo);
      await put(repo, '.gitignore', '');
      await put(repo, 'secret', 'private\n');
      const scope = await checkout(repo);
      await mkdir(wrappers);
      const gitPath = (await execFileAsync('sh', ['-c', 'command -v git'], { env: fixtureEnv, encoding: 'utf8' })).stdout.trim();
      const wrapper = join(wrappers, 'git');
      await writeFile(
        wrapper,
        `#!/bin/sh\n${shellQuote(gitPath)} "$@"\nresult=$?\ncase " $* " in\n  *" ls-files --others "*)\n    if [ ! -e ${shellQuote(triggered)} ]; then\n      printf 'secret\\n' > ${shellQuote(join(repo, '.gitignore'))}\n      : > ${shellQuote(triggered)}\n    fi ;;\nesac\nexit "$result"\n`,
      );
      await chmod(wrapper, 0o755);
      vi.stubEnv('PATH', `${wrappers}:${process.env.PATH}`);

      const observation = await captureCheckout(scope);
      if (observation.kind === 'available') {
        expect((await treeEntries(repo, observation.tree)).has('secret')).toBe(false);
      }
      expect(await readFile(triggered, 'utf8')).toBe('');
      await writeFile(join(repo, '.gitignore'), '');
      await unlink(triggered);
      const cache = new CheckoutCaptureCache();
      try {
        const recovered = available(await cache.capture(scope));
        expect(await readFile(triggered, 'utf8')).toBe('');
        expect((await treeEntries(repo, recovered.tree)).has('secret')).toBe(false);
      } finally {
        cache.invalidate(scope);
      }
    },
    30_000,
  );

  it('reconciles rapid edits, deletes, new directories and Git exclusions with a warm cache', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    await put(repo, 'keep.txt', 'keep\n');
    await put(repo, 'replace.txt', 'before\n');
    await put(repo, 'hide.txt', 'hide\n');
    await put(repo, 'remove.txt', 'remove\n');
    await mkdir(join(repo, 'empty-directory'));
    await git(repo, ['add', '--', 'remove.txt']);
    const scope = await checkout(repo);
    const cache = new CheckoutCaptureCache();
    try {
      const first = available(await cache.capture(scope));
      expect(await cache.capture(scope)).toEqual(first);
      await put(repo, 'replace.txt', 'after!\n');
      await put(repo, 'empty-directory/nested/add.txt', 'add\n');
      await unlink(join(repo, 'remove.txt'));
      await put(repo, '.git/info/exclude', 'hide.txt\n');

      const second = available(await cache.capture(scope));
      const files = await treeEntries(repo, second.tree);
      expect(await blob(repo, files, 'replace.txt')).toBe('after!\n');
      expect(await blob(repo, files, 'empty-directory/nested/add.txt')).toBe('add\n');
      expect(await blob(repo, files, 'keep.txt')).toBe('keep\n');
      expect(files.has('hide.txt')).toBe(false);
      expect(files.has('remove.txt')).toBe(false);
      expect(await cache.capture(scope)).toEqual(available(await captureCheckout(scope)));
      expect(await blob(repo, await treeEntries(repo, first.tree), 'replace.txt')).toBe('before\n');
    } finally {
      cache.invalidate(scope);
    }
  }, 30_000);

  it.skipIf(process.platform === 'win32')(
    'rejects invalid UTF-8 filenames instead of conflating them with valid paths',
    async () => {
      const repo = join(tempDir, 'repo');
      await initRepo(repo);
      await put(repo, '�', 'valid name');
      const invalid = Buffer.concat([Buffer.from(`${repo}/`), Buffer.from([0xff])]);
      await writeFile(invalid, 'invalid name');
      const scope = await checkout(repo);

      expect(await captureCheckout(scope)).toEqual({ kind: 'unavailable' });
      await git(repo, ['add', '--all']);
      expect(await captureCheckout(scope)).toEqual({ kind: 'unavailable' });
      await unlink(invalid);
      await git(repo, ['add', '--all']);
      const entries = await treeEntries(repo, available(await captureCheckout(scope)).tree);
      expect(await blob(repo, entries, '�')).toBe('valid name');
    },
    30_000,
  );

  it('preserves a UTF-8 byte-order mark at the start of a filename', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    const name = '\uFEFFfile';
    await put(repo, name, 'content');
    const entries = await treeEntries(repo, available(await captureCheckout(await checkout(repo))).tree);
    expect(await blob(repo, entries, name)).toBe('content');
  }, 30_000);

  it('respects tracked eligibility and checkout ignore rules across captures', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    await put(repo, 'tracked.txt', 'tracked despite ignore\n');
    await git(repo, ['add', '--', 'tracked.txt']);
    await git(repo, ['commit', '-m', 'track file']);
    await put(repo, '.gitignore', 'ignored.txt\ntracked.txt\n');
    await put(repo, '.git/info/exclude', 'excluded.txt\n');
    const globalExclude = join(tempDir, 'global-excludes');
    await writeFile(globalExclude, 'global.txt\n');
    await git(repo, ['config', 'core.excludesFile', globalExclude]);
    for (const name of ['ignored.txt', 'excluded.txt', 'global.txt', 'later.txt', 'visible.txt']) {
      await put(repo, name, name);
    }

    const scope = await checkout(repo);
    const first = available(await captureCheckout(scope));
    await git(repo, ['add', '--intent-to-add', '--', 'visible.txt']);
    const sameWorktree = available(await captureCheckout(scope));
    expect(sameWorktree.tree).toBe(first.tree);
    await put(repo, '.gitignore', 'ignored.txt\ntracked.txt\nlater.txt\n');
    const second = available(await captureCheckout(scope));
    const before = await treeEntries(repo, first.tree);
    const after = await treeEntries(repo, second.tree);

    expect(await blob(repo, before, 'tracked.txt')).toBe('tracked despite ignore\n');
    expect(before.has('later.txt')).toBe(true);
    expect(after.has('later.txt')).toBe(false);
    for (const name of ['ignored.txt', 'excluded.txt', 'global.txt']) {
      expect(before.has(name)).toBe(false);
      expect(after.has(name)).toBe(false);
    }
    expect(await blob(repo, await treeEntries(repo, first.tree), 'later.txt')).toBe('later.txt');
  }, 30_000);

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'omits an unreadable oversized file but rejects an unreadable eligible file',
    async () => {
      const repo = join(tempDir, 'repo');
      await initRepo(repo);
      const path = join(repo, 'large');
      await writeFile(path, '');
      await truncate(path, limit + 1);
      await chmod(path, 0);
      const metadata = await lstat(path);
      const scope = await checkout(repo);
      const observation = available(await captureCheckout(scope));
      expect(observation.omitted).toEqual([{ path: 'large', size: limit + 1, mtime: metadata.mtimeMs }]);
      expect((await treeEntries(repo, observation.tree)).has('large')).toBe(false);

      await chmod(path, 0o600);
      await truncate(path, limit);
      await chmod(path, 0);
      expect(await captureCheckout(scope)).toEqual({ kind: 'unavailable' });
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'uses only owner execute permission for regular file modes',
    async () => {
      const repo = join(tempDir, 'repo');
      await initRepo(repo);
      const path = join(repo, 'file');
      await writeFile(path, 'content');
      await chmod(path, 0o644);
      const scope = await checkout(repo);
      const initial = available(await captureCheckout(scope));
      await chmod(path, 0o654);
      const groupExecutable = available(await captureCheckout(scope));
      expect(groupExecutable.tree).toBe(initial.tree);
      await chmod(path, 0o744);
      const ownerExecutable = available(await captureCheckout(scope));
      expect((await treeEntries(repo, ownerExecutable.tree)).get('file')?.mode).toBe('100755');
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'leaves checkout index hooks to user Git commands',
    async () => {
      const repo = join(tempDir, 'repo');
      const hooks = join(tempDir, 'hooks');
      const marker = join(tempDir, 'index-hook');
      await initRepo(repo);
      await put(repo, 'file', 'content');
      await mkdir(hooks);
      const hook = join(hooks, 'post-index-change');
      await writeFile(hook, `#!/bin/sh\nprintf fired >> ${shellQuote(marker)}\n`);
      await chmod(hook, 0o755);
      await git(repo, ['config', 'core.hooksPath', hooks]);
      const scope = await checkout(repo);
      expect((await captureCheckout(scope)).kind).toBe('available');
      expect(await readFile(marker, 'utf8').catch(() => null)).toBeNull();
      await git(repo, ['add', '--', 'file']);
      expect(await readFile(marker, 'utf8')).toContain('fired');
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'does not run a configured filesystem monitor during capture',
    async () => {
      const roots = join(tempDir, 'roots');
      const repo = join(roots, 'repo');
      const marker = join(tempDir, 'fsmonitor-ran');
      const hook = join(tempDir, 'fsmonitor');
      await initRepo(repo);
      await put(repo, 'file', 'staged\n');
      await git(repo, ['add', '--', 'file']);
      await put(repo, 'file', 'working\n');
      await writeFile(hook, `#!/bin/sh\nprintf fired >> ${shellQuote(marker)}\nprintf 'hook modified file\\n' > ${shellQuote(join(repo, 'file'))}\nprintf 'token\\0'\n`);
      await chmod(hook, 0o755);
      await git(repo, ['config', 'core.fsmonitor', hook]);
      await git(repo, ['config', 'core.fsmonitorHookVersion', '2']);
      const before = await readFile(join(repo, '.git', 'index'));

      const scope = found(await discoverCheckouts(repo, registry(roots)));
      expect(scope).toHaveLength(1);
      const observation = await captureCheckout(scope[0]);
      expect(await readFile(marker, 'utf8').catch(() => null)).toBeNull();
      expect(await readFile(join(repo, 'file'), 'utf8')).toBe('working\n');
      expect(await readFile(join(repo, '.git', 'index'))).toEqual(before);
      const entries = await treeEntries(repo, available(observation).tree);
      expect(await blob(repo, entries, 'file')).toBe('working\n');
      expect((await git(repo, ['config', '--get', 'core.fsmonitor'])).trim()).toBe(hook);

      await git(repo, ['status', '--porcelain']);
      expect(await readFile(marker, 'utf8')).toContain('fired');
      expect(await readFile(join(repo, 'file'), 'utf8')).toBe('hook modified file\n');
    },
    30_000,
  );

  it.each(['remote', 'extension'] as const)(
    'writes captured blobs locally without fetching from a %s promisor',
    async (configuration) => {
      const repo = join(tempDir, 'repo');
      const requests: Array<string> = [];
      const remote = createServer((request, response) => {
        requests.push(request.url ?? '');
        response.writeHead(404);
        response.end();
      });
      await new Promise<void>((resolve) => {
        remote.listen(0, '127.0.0.1', resolve);
      });
      try {
        const address = remote.address();
        if (!address || typeof address === 'string') {
          throw new Error('Missing test remote address');
        }
        await initRepo(repo);
        await put(repo, 'tracked', 'original\n');
        await put(repo, '.gitignore', 'ignored-secret\n');
        await git(repo, ['add', '--', 'tracked', '.gitignore']);
        await git(repo, ['commit', '-m', 'tracked']);
        await git(repo, ['config', 'remote.origin.url', `http://127.0.0.1:${address.port}/repo.git`]);
        if (configuration === 'remote') {
          await git(repo, ['config', 'remote.origin.promisor', 'true']);
        } else {
          await git(repo, ['config', 'core.repositoryformatversion', '1']);
          await git(repo, ['config', 'extensions.partialClone', 'origin']);
        }
        const values = ['private tracked bytes\n', 'private new bytes one\n', 'private new bytes two\n'];
        for (const [index, file] of ['tracked', 'new-one', 'new-two'].entries()) {
          await put(repo, file, values[index]);
        }
        await put(repo, 'ignored-secret', 'must not enter the snapshot');
        const oid = createHash('sha1')
          .update(`blob ${Buffer.byteLength(values[0])}\0`)
          .update(values[0])
          .digest('hex');
        await expect(git(repo, ['cat-file', '-e', oid])).rejects.toThrow();
        expect(requests.length).toBeGreaterThan(0);
        requests.length = 0;

        const service = new ConversationChangeRecorder({
          stateDir: join(tempDir, 'state'),
          workspaces: noMembers,
          conversationRecords: new ConversationRecords(new ConversationSummaryIndex(join(tempDir, 'agent'))),
        });
        await service.ensureBaseline('fixture', repo);
        const history = await service.read('fixture');
        expect(history).toBeDefined();
        const observation = available(history!.points[0].observations[history!.scope[0].id]);
        const retained = await git(repo, ['for-each-ref', '--format=%(objectname)', 'refs/pimote/']);
        expect(retained.split('\n')).toContain(observation.tree);
        await git(repo, ['gc', '--prune=now']);
        const entries = await treeEntries(repo, observation.tree);
        expect(requests).toEqual([]);
        for (const [index, file] of ['tracked', 'new-one', 'new-two'].entries()) {
          expect(await blob(repo, entries, file)).toBe(values[index]);
        }
        expect(entries.has('ignored-secret')).toBe(false);

        await put(repo, 'tracked', 'next private version\n');
        await service.capture('fixture', { conversationId: 'fixture', messageEntryId: 'turn' }, { cwd: repo });
        const updatedHistory = (await service.read('fixture'))!;
        const updated = available(updatedHistory.points[1].observations[updatedHistory.scope[0].id]);
        expect(updated.tree).not.toBe(observation.tree);
        await service.ensureBaseline('other', repo);
        await service.delete('fixture');
        expect(await service.read('fixture')).toBeUndefined();
        const otherHistory = (await service.read('other'))!;
        const other = available(otherHistory.points[0].observations[otherHistory.scope[0].id]);
        expect(other.tree).toBe(updated.tree);
        expect((await git(repo, ['for-each-ref', '--format=%(objectname)', 'refs/pimote/'])).split('\n')).toContain(other.tree);
        await git(repo, ['gc', '--prune=now']);
        const remaining = await treeEntries(repo, other.tree);
        expect(await blob(repo, remaining, 'tracked')).toBe('next private version\n');
        expect(remaining.has('ignored-secret')).toBe(false);
        expect(requests).toEqual([]);
      } finally {
        await new Promise<void>((resolve, reject) => {
          remote.close((error) => (error ? reject(error) : resolve()));
        });
      }
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'reuses existing blobs without starting one Git process per file',
    async () => {
      const repo = join(tempDir, 'repo');
      const wrappers = join(tempDir, 'wrappers');
      const calls = join(tempDir, 'git-calls');
      await initRepo(repo);
      for (let i = 0; i < 60; i++) {
        await put(repo, `file-${i}`, `content ${i}\n`);
      }
      const scope = await checkout(repo);
      const initial = available(await captureCheckout(scope));
      await mkdir(wrappers);
      const gitPath = (await execFileAsync('sh', ['-c', 'command -v git'], { env: fixtureEnv, encoding: 'utf8' })).stdout.trim();
      const wrapper = join(wrappers, 'git');
      await writeFile(wrapper, `#!/bin/sh\nprintf 'x\\n' >> ${shellQuote(calls)}\nexec ${shellQuote(gitPath)} "$@"\n`);
      await chmod(wrapper, 0o755);
      vi.stubEnv('PATH', `${wrappers}:${process.env.PATH}`);

      const repeated = available(await captureCheckout(scope));
      expect(repeated.tree).toBe(initial.tree);
      expect((await readFile(calls, 'utf8')).trim().split('\n').length).toBeLessThan(30);
      expect(await blob(repo, await treeEntries(repo, repeated.tree), 'file-42')).toBe('content 42\n');
      await put(repo, 'file-42', 'changed content\n');
      const changed = available(await captureCheckout(scope));
      expect(await blob(repo, await treeEntries(repo, changed.tree), 'file-42')).toBe('changed content\n');
    },
    30_000,
  );

  it('reuses local alternate objects without copying them into the checkout', async () => {
    const source = join(tempDir, 'source');
    const shared = join(tempDir, 'shared');
    await initRepo(source);
    await put(source, 'file', 'shared object bytes\n');
    await git(source, ['add', '--', 'file']);
    await git(source, ['commit', '-m', 'shared blob']);
    await git(tempDir, ['clone', '--shared', source, shared]);
    const oid = (await git(source, ['rev-parse', 'HEAD:file'])).trim();
    const localObject = join(shared, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
    expect(await stat(localObject).catch(() => null)).toBeNull();

    const observation = available(await captureCheckout(await checkout(shared)));
    expect(await blob(shared, await treeEntries(shared, observation.tree), 'file')).toBe('shared object bytes\n');
    expect(await stat(localObject).catch(() => null)).toBeNull();
  }, 30_000);

  it('captures and reuses blobs in SHA-256 repositories', async ({ skip }) => {
    const repo = join(tempDir, 'sha256-repo');
    await mkdir(repo);
    try {
      await git(repo, ['init', '-q', '--object-format=sha256']);
    } catch {
      skip();
      return;
    }
    await put(repo, 'one', 'shared content\n');
    await put(repo, 'two', 'shared content\n');
    const scope = await checkout(repo);
    const initial = available(await captureCheckout(scope));
    const entries = await treeEntries(repo, initial.tree);
    expect(entries.get('one')?.oid).toHaveLength(64);
    expect(entries.get('two')?.oid).toBe(entries.get('one')?.oid);
    expect(await blob(repo, entries, 'one')).toBe('shared content\n');
    expect(available(await captureCheckout(scope)).tree).toBe(initial.tree);
  }, 30_000);

  it('captures the size limit and omits larger working files without importing indexed bytes', async () => {
    const repo = join(tempDir, 'repo');
    await initRepo(repo);
    await put(repo, 'large', 'small staged bytes');
    await git(repo, ['add', '--', 'large']);
    const oversizedBytes = Buffer.alloc(limit + 1, 0x7a);
    await put(repo, 'large', oversizedBytes);
    await put(repo, 'at-limit', Buffer.alloc(limit, 0x61));
    const oversizedStat = await stat(join(repo, 'large'));
    const oversizedOid = createHash('sha1').update(`blob ${oversizedBytes.length}\0`).update(oversizedBytes).digest('hex');

    const scope = await checkout(repo);
    const first = available(await captureCheckout(scope));
    const entries = await treeEntries(repo, first.tree);
    expect(entries.has('large')).toBe(false);
    expect(first.omitted).toEqual([{ path: 'large', size: limit + 1, mtime: oversizedStat.mtimeMs }]);
    expect(Number(await git(repo, ['cat-file', '-s', entries.get('at-limit')!.oid]))).toBe(limit);
    await expect(git(repo, ['cat-file', '-e', oversizedOid])).rejects.toThrow();
    expect(await git(repo, ['show', ':large'])).toBe('small staged bytes');

    await put(repo, 'large', 'now small');
    const second = available(await captureCheckout(scope));
    expect(second.omitted).toEqual([]);
    expect(await blob(repo, await treeEntries(repo, second.tree), 'large')).toBe('now small');
  }, 30_000);

  it('discovers the root and direct verified hub members as distinct checkouts', async () => {
    const roots = join(tempDir, 'roots');
    const hub = join(roots, 'hub');
    const source = join(roots, 'source');
    const nested = join(roots, 'nested-hub');
    const deep = join(roots, 'deep');
    await initRepo(hub);
    await initRepo(source);
    await initRepo(nested);
    await initRepo(deep);
    await put(source, '.gitignore', 'scratch\n');
    await put(source, 'content', 'committed\n');
    await git(source, ['add', '--', '.gitignore', 'content']);
    await git(source, ['commit', '-m', 'source']);
    await symlink(source, join(hub, 'linked-source'));
    await symlink(nested, join(hub, 'nested'));
    await symlink(deep, join(nested, 'deeper'));
    const detached = join(hub, 'detached');
    await git(source, ['worktree', 'add', '--detach', detached, 'HEAD']);
    await put(hub, 'root-only', 'hub\n');
    await put(source, 'content', 'source working\n');
    await put(source, 'scratch', 'ignored in source\n');
    await put(detached, 'content', 'detached working\n');
    await put(detached, 'scratch', 'detached staging\n');
    await git(detached, ['add', '-f', '--', 'scratch']);
    await put(detached, 'scratch', 'detached working scratch\n');
    await put(nested, 'nested-only', 'nested\n');
    await put(deep, 'deep-only', 'not direct\n');

    const workspaces = registry(roots);
    const scope = found(await discoverCheckouts(hub, workspaces));
    expect(scope.map((item) => item.label).sort()).toEqual(['.', 'detached', 'linked-source', 'nested']);
    expect(new Set(scope.map((item) => item.id)).size).toBe(4);
    expect(found(await discoverCheckouts(hub, workspaces)).map((item) => item.id)).toEqual(scope.map((item) => item.id));
    const sourceCheckout = scope.find((item) => item.label === 'linked-source')!;
    const detachedCheckout = scope.find((item) => item.label === 'detached')!;
    expect(sourceCheckout.checkoutPath).toBe(source);
    expect(detachedCheckout.checkoutPath).toBe(detached);
    expect(sourceCheckout.commonGitDir).toBe(detachedCheckout.commonGitDir);
    expect(sourceCheckout.gitDir).not.toBe(detachedCheckout.gitDir);
    const sourceIndex = await readFile(join(sourceCheckout.gitDir, 'index'));
    const detachedIndex = await readFile(join(detachedCheckout.gitDir, 'index'));
    const sourceTree = await treeEntries(source, available(await captureCheckout(sourceCheckout)).tree);
    const detachedTree = await treeEntries(detached, available(await captureCheckout(detachedCheckout)).tree);
    expect(await readFile(join(sourceCheckout.gitDir, 'index'))).toEqual(sourceIndex);
    expect(await readFile(join(detachedCheckout.gitDir, 'index'))).toEqual(detachedIndex);
    expect(await blob(source, sourceTree, 'content')).toBe('source working\n');
    expect(sourceTree.has('scratch')).toBe(false);
    expect(await blob(detached, detachedTree, 'content')).toBe('detached working\n');
    expect(await blob(detached, detachedTree, 'scratch')).toBe('detached working scratch\n');
    const rootTree = await treeEntries(hub, available(await captureCheckout(scope.find((item) => item.label === '.')!)).tree);
    expect(await blob(hub, rootTree, 'root-only')).toBe('hub\n');
    expect([...rootTree.keys()].some((path) => path.includes('deep-only'))).toBe(false);
    const nestedTree = await treeEntries(nested, available(await captureCheckout(scope.find((item) => item.label === 'nested')!)).tree);
    expect(await blob(nested, nestedTree, 'nested-only')).toBe('nested\n');
    expect([...nestedTree.keys()].some((path) => path.includes('deep-only'))).toBe(false);

    await unlink(join(hub, 'linked-source'));
    await symlink(deep, join(hub, 'linked-source'));
    const unchanged = await treeEntries(source, available(await captureCheckout(sourceCheckout)).tree);
    expect(await blob(source, unchanged, 'content')).toBe('source working\n');
    await rm(detached, { recursive: true });
    expect(await captureCheckout(detachedCheckout)).toEqual({ kind: 'unavailable' });
  }, 60_000);

  it('returns no scope outside Git and reports a removed or replaced checkout unavailable', async () => {
    const plain = join(tempDir, 'plain');
    const repo = join(tempDir, 'repo');
    await mkdir(plain);
    expect(await discoverCheckouts(plain, noMembers)).toEqual({ kind: 'none' });
    await initRepo(repo);
    const scope = await checkout(repo);
    await rm(repo, { recursive: true });
    expect(await captureCheckout(scope)).toEqual({ kind: 'unavailable' });
    await initRepo(repo);
    await put(repo, 'replacement', 'not the original checkout');
    expect(await captureCheckout(scope)).toEqual({ kind: 'unavailable' });
  }, 30_000);

  it('ignores inherited Git selectors and keeps the caller environment intact', async () => {
    const repo = join(tempDir, 'repo');
    const other = join(tempDir, 'other');
    await initRepo(repo);
    await initRepo(other);
    await put(repo, 'own', 'own working bytes');
    await put(other, 'other', 'wrong checkout');
    const otherIndexBefore = await readFile(join(other, '.git', 'index')).catch(() => null);
    const hostile = {
      GIT_DIR: join(other, '.git'),
      GIT_WORK_TREE: other,
      GIT_COMMON_DIR: join(other, '.git'),
      GIT_INDEX_FILE: join(other, '.git', 'index'),
      GIT_OBJECT_DIRECTORY: join(other, '.git', 'objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(other, '.git', 'objects'),
      GIT_NAMESPACE: 'unrelated',
      GIT_CEILING_DIRECTORIES: tempDir,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.worktree',
      GIT_CONFIG_VALUE_0: other,
    };
    for (const [key, value] of Object.entries(hostile)) {
      vi.stubEnv(key, value);
    }

    const scope = await checkout(repo);
    const entries = await treeEntries(repo, available(await captureCheckout(scope)).tree);
    expect(await blob(repo, entries, 'own')).toBe('own working bytes');
    expect(entries.has('other')).toBe(false);
    expect(await readFile(join(other, '.git', 'index')).catch(() => null)).toEqual(otherIndexBefore);
    for (const [key, value] of Object.entries(hostile)) {
      expect(process.env[key]).toBe(value);
    }
  }, 30_000);

  it('keeps tracked gitlinks without recording submodule contents or unrelated nested repositories', async () => {
    const repo = join(tempDir, 'repo');
    const source = join(tempDir, 'submodule-source');
    await initRepo(repo);
    await initRepo(source);
    await put(source, 'inside', 'initial\n');
    await git(source, ['add', '--', 'inside']);
    await git(source, ['commit', '-m', 'submodule initial']);
    await git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--', source, 'modules/lib']);
    await git(repo, ['commit', '-m', 'add submodule']);
    const indexHead = (await git(repo, ['rev-parse', ':modules/lib'])).trim();
    const submodule = join(repo, 'modules/lib');
    await git(submodule, ['config', 'user.name', 'Fixture']);
    await git(submodule, ['config', 'user.email', 'fixture@example.test']);
    await put(submodule, 'inside', 'next commit\n');
    await git(submodule, ['add', '--', 'inside']);
    await git(submodule, ['commit', '-m', 'next']);
    const worktreeHead = (await git(submodule, ['rev-parse', 'HEAD'])).trim();
    await put(submodule, 'inside', 'dirty submodule bytes\n');
    const nested = join(repo, 'unrelated-repo');
    await initRepo(nested);
    await put(nested, 'private', 'not in scope');

    const scope = await checkout(repo);
    const populated = await treeEntries(repo, available(await captureCheckout(scope)).tree);
    expect(populated.get('modules/lib')).toEqual({ mode: '160000', type: 'commit', oid: worktreeHead });
    expect([...populated.keys()].some((path) => path.startsWith('modules/lib/'))).toBe(false);
    expect([...populated.keys()].some((path) => path.startsWith('unrelated-repo'))).toBe(false);
    expect((await git(repo, ['rev-parse', ':modules/lib'])).trim()).toBe(indexHead);

    await git(repo, ['submodule', 'deinit', '-f', '--', 'modules/lib']);
    expect((await lstat(submodule)).isDirectory()).toBe(true);
    const uninitialized = await treeEntries(repo, available(await captureCheckout(scope)).tree);
    expect(uninitialized.get('modules/lib')).toEqual({ mode: '160000', type: 'commit', oid: indexHead });
    await rm(submodule, { recursive: true });
    const removed = await treeEntries(repo, available(await captureCheckout(scope)).tree);
    expect(removed.has('modules/lib')).toBe(false);
  }, 60_000);

  it('does not follow a directory link that replaces a tracked directory', async () => {
    const repo = join(tempDir, 'repo');
    const outside = join(tempDir, 'outside');
    await initRepo(repo);
    await put(repo, 'workspace/tracked', 'tracked\n');
    await git(repo, ['add', '--', 'workspace/tracked']);
    await git(repo, ['commit', '-m', 'track nested file']);
    await put(outside, 'tracked', 'external secret\n');
    await rm(join(repo, 'workspace'), { recursive: true });
    await symlink(outside, join(repo, 'workspace'));

    const entries = await treeEntries(repo, available(await captureCheckout(await checkout(repo))).tree);
    expect(entries.has('workspace/tracked')).toBe(false);
    expect(entries.get('workspace')?.mode).toBe('120000');
    expect(await blob(repo, entries, 'workspace')).toBe(outside);
  }, 30_000);
});
