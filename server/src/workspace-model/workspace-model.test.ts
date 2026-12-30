import { describe, it, expect } from 'vitest';
import { includedWorkspaces, scanWorkspaceModel } from './index.js';
import type { WorkspaceOccurrence, SparseTree } from './index.js';
import { dir, file, link, agent, memFs, repo } from './workspace-fs.test-fixture.js';
import type { FsDirectoryEntries } from './workspace-fs.test-fixture.js';

/** Order-free projection of an occurrence for compact assertions. */
function shape(occ: WorkspaceOccurrence) {
  return { path: occ.path, via: occ.via, entryPath: occ.entry.path };
}

function paths(occs: Array<WorkspaceOccurrence>): Array<string> {
  return occs.map((o) => o.path);
}

function scan(roots: Array<string>, tree: FsDirectoryEntries): Promise<SparseTree> {
  return scanWorkspaceModel({ roots, fs: memFs(tree) });
}

describe('scanWorkspaceModel — classification', () => {
  it('stops discovery at an Agent even when it contains links to external repositories', async () => {
    const tree = await scan(['/root'], {
      '/root': dir({ ada: dir({ 'SOUL.md': file(''), '.git': dir(), 'AGENTS.md': file('---\nkind: persona\nname: old\n---\n'), external: link('/elsewhere') }) }),
      '/elsewhere': repo(),
    });

    const [ada] = includedWorkspaces(tree.roots);
    expect(ada.entry).toMatchObject({ nature: 'agent', agent: {} });
    expect(ada.children).toEqual([]);
  });

  it('shows Agent metadata without changing the basename or workspace identity', async () => {
    const tree = await scan(['/root'], { '/root': dir({ ada: agent('Architect', 'Designs bridges') }) });
    expect(includedWorkspaces(tree.roots).map(({ entry }) => entry)).toEqual([
      { path: '/root/ada', name: 'ada', nature: 'agent', agent: { name: 'Architect', description: 'Designs bridges' } },
    ]);
  });

  it('classifies a workspace with a .git directory as code', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({ 'my-repo': repo() }),
    });

    expect(includedWorkspaces(tree.roots)).toHaveLength(1);
    expect(includedWorkspaces(tree.roots)[0].entry).toEqual({
      path: '/root1/my-repo',
      name: 'my-repo',
      nature: 'code',
    });
  });

  it('classifies a workspace with a .git file as code', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({ 'my-worktree': dir({ '.git': file('gitdir: /elsewhere') }) }),
    });

    expect(includedWorkspaces(tree.roots)).toHaveLength(1);
    expect(includedWorkspaces(tree.roots)[0].entry.nature).toBe('code');
  });

  it('ignores legacy AGENTS.md markers both with and without Git', async () => {
    const legacy = file('---\nkind: persona\nname: Ada\n---\nBody.');
    const fs = memFs({
      '/root': dir({
        code: dir({ '.git': dir(), 'AGENTS.md': legacy }),
        folder: dir({ 'AGENTS.md': legacy, nested: repo() }),
        plain: dir({ 'AGENTS.md': legacy }),
      }),
    });
    const tree = await scanWorkspaceModel({ roots: ['/root'], fs });
    expect(includedWorkspaces(tree.roots).map(({ entry }) => entry)).toEqual([
      { path: '/root/code', name: 'code', nature: 'code' },
      { path: '/root/folder/nested', name: 'nested', nature: 'code' },
    ]);
    expect(fs.calls.readFile).toEqual([]);
  });

  it('does not treat package.json as an inclusion marker', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({
        w: dir({ 'package.json': file('{}'), inner: repo() }),
      }),
    });

    expect(paths(includedWorkspaces(tree.roots))).toEqual(['/root1/w/inner']);
  });
});

describe('scanWorkspaceModel — pruning', () => {
  it('discovers nothing hidden inside pruned directories', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({
        node_modules: dir({ pkg: repo() }),
        dist: dir({ deep: repo() }),
        build: dir({ deep: repo() }),
        target: dir({ deep: repo() }),
        '.venv': dir({ deep: repo() }),
        plain: dir({ repo: repo() }),
      }),
    });

    expect(paths(includedWorkspaces(tree.roots))).toEqual(['/root1/plain/repo']);
  });

  it('prunes at any depth below a root', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({
        w: dir({
          node_modules: dir({ pkg: repo() }),
          dist: dir({ pkg: agent('buried') }),
          repo: repo(),
        }),
      }),
    });

    expect(paths(includedWorkspaces(tree.roots))).toEqual(['/root1/w/repo']);
  });
});

describe('scanWorkspaceModel — sparse descent', () => {
  it('keeps each folder leading to a workspace, but omits unpopulated siblings', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({ wrapper: dir({ team: dir({ inner: repo() }), empty: dir() }), other: dir({ notes: file() }) }),
    });

    expect(tree.roots).toMatchObject([
      {
        kind: 'folder',
        path: '/root1',
        children: [
          {
            kind: 'folder',
            path: '/root1/wrapper',
            children: [
              {
                kind: 'folder',
                path: '/root1/wrapper/team',
                children: [{ kind: 'workspace', entry: { path: '/root1/wrapper/team/inner' } }],
              },
            ],
          },
        ],
      },
    ]);
  });

  it('stops descent at an included workspace', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({
        outer: dir({
          '.git': dir(),
          inner: repo(),
          'inner-agent': agent('hidden'),
        }),
      }),
    });

    expect(paths(includedWorkspaces(tree.roots))).toEqual(['/root1/outer']);
    expect(includedWorkspaces(tree.roots)[0].children).toEqual([]);
  });
});

describe('scanWorkspaceModel — shortcuts', () => {
  it('emits a shortcut occurrence for a top-level out-of-tree symlink of an included workspace', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({ a: dir({ '.git': dir(), link: link('/ext/t') }) }),
      '/ext': dir({ t: repo() }),
    });

    expect(includedWorkspaces(tree.roots)).toHaveLength(1);
    const a = includedWorkspaces(tree.roots)[0];
    expect(shape(a)).toEqual({ path: '/root1/a', via: 'scan', entryPath: '/root1/a' });
    expect(a.children).toHaveLength(1);
    const [shortcut] = includedWorkspaces(a.children);
    expect(shape(shortcut)).toEqual({ path: '/root1/a/link', via: 'shortcut', entryPath: '/ext/t' });
    expect(shortcut.entry).toEqual({ path: '/ext/t', name: 't', nature: 'code' });
    expect(shortcut.children).toEqual([]);
  });

  it('restarts discovery at the shortcut target, recurring through its own shortcuts', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({ a: dir({ '.git': dir(), link: link('/ext/t') }) }),
      '/ext': dir({
        t: dir({ '.git': dir(), link2: link('/ext2/u') }),
      }),
      '/ext2': dir({ u: agent('builder', 'builds things') }),
    });

    const a = includedWorkspaces(tree.roots)[0];
    const [shortcut] = includedWorkspaces(a.children);
    expect(shortcut.children).toHaveLength(1);
    const [nested] = includedWorkspaces(shortcut.children);
    expect(shape(nested)).toEqual({ path: '/root1/a/link/link2', via: 'shortcut', entryPath: '/ext2/u' });
    expect(nested.entry.nature).toBe('agent');
    expect(nested.entry.agent).toEqual({ name: 'builder', description: 'builds things' });
    expect(nested.children).toEqual([]);
  });

  it('restarts discovery at a skipped shortcut target and descends through it', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({ a: dir({ '.git': dir(), link: link('/ext/w') }) }),
      '/ext': dir({ w: dir({ sub: dir({ r: repo() }) }) }),
    });

    const a = includedWorkspaces(tree.roots)[0];
    expect(a.children).toHaveLength(1);
    const shortcut = a.children[0];
    expect(shortcut).toMatchObject({
      kind: 'folder',
      path: '/root1/a/link',
      canonicalPath: '/ext/w',
      via: 'shortcut',
      children: [{ kind: 'folder', path: '/root1/a/link/sub', children: [{ kind: 'workspace', entry: { path: '/ext/w/sub/r' } }] }],
    });
    expect(includedWorkspaces(a.children).map(shape)).toEqual([{ path: '/root1/a/link/sub/r', via: 'shortcut', entryPath: '/ext/w/sub/r' }]);
  });

  it('ignores top-level symlinks that do not point out of the workspace', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({
        a: dir({
          '.git': dir(),
          inner: dir(),
          self: link('/root1/a/inner'),
          filelink: link('/ext/f'),
        }),
      }),
      '/ext': dir({ f: file('just a file') }),
    });

    expect(includedWorkspaces(tree.roots)).toHaveLength(1);
    expect(includedWorkspaces(tree.roots)[0].children).toEqual([]);
  });

  it('recognizes a sibling with a shared path prefix as outside the included workspace', async () => {
    const tree = await scan(['/root1/a'], {
      '/root1': dir({ a: dir({ '.git': dir(), sibling: link('/root1/ab'), self: link('/root1/a') }), ab: repo() }),
    });
    expect(includedWorkspaces(includedWorkspaces(tree.roots)[0].children).map(shape)).toEqual([{ path: '/root1/a/sibling', via: 'shortcut', entryPath: '/root1/ab' }]);
  });

  it('follows in-tree symlinks during skipped descent without an out-of-tree condition', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({ alias: link('/root1/w'), w: dir({ r: repo() }) }),
    });
    expect(paths(includedWorkspaces(tree.roots)).sort()).toEqual(['/root1/alias/r', '/root1/w/r']);
    expect(includedWorkspaces(tree.roots).every((o) => o.via === 'scan')).toBe(true);
    expect(includedWorkspaces(tree.roots)[0].entry).toBe(includedWorkspaces(tree.roots)[1].entry);
  });

  it('prunes while descending through a skipped shortcut target', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({ a: dir({ '.git': dir(), link: link('/ext') }) }),
      '/ext': dir({ node_modules: dir({ hidden: repo() }), w: dir({ r: repo() }) }),
    });
    expect(includedWorkspaces(includedWorkspaces(tree.roots)[0].children).map(shape)).toEqual([{ path: '/root1/a/link/w/r', via: 'shortcut', entryPath: '/ext/w/r' }]);
  });

  it('follows out-of-tree symlinks during skipped descent like ordinary workspaces', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({ s: dir({ link: link('/ext/x') }) }),
      '/ext': dir({ x: dir({ repo: repo() }) }),
    });

    // No out-of-tree condition outside included workspaces: discovery descends
    // through the symlink as if it were an ordinary workspace.
    expect(includedWorkspaces(tree.roots)).toHaveLength(1);
    expect(shape(includedWorkspaces(tree.roots)[0])).toEqual({
      path: '/root1/s/link/repo',
      via: 'scan',
      entryPath: '/ext/x/repo',
    });
    expect(includedWorkspaces(tree.roots)[0].children).toEqual([]);
  });
});

describe('scanWorkspaceModel — identity', () => {
  it('terminates symlink cycles through skipped directories without losing healthy workspaces', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({ w: dir({ back: link('/root1'), r: repo() }) }),
    });
    expect(paths(includedWorkspaces(tree.roots))).toEqual(['/root1/w/r']);
    expect(() => JSON.stringify(tree)).not.toThrow();
  });

  it('shares one entry across shortcut occurrences and takes children from the first discovery', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({ a: dir({ '.git': dir(), l1: link('/ext/t'), l2: link('/ext/t') }) }),
      '/ext': dir({ t: dir({ '.git': dir(), ll: link('/ext2/u') }) }),
      '/ext2': dir({ u: repo() }),
    });

    const a = includedWorkspaces(tree.roots)[0];
    expect(a.children).toHaveLength(2);
    expect(paths(includedWorkspaces(a.children)).sort()).toEqual(['/root1/a/l1', '/root1/a/l2']);

    const [first, second] = includedWorkspaces(a.children);
    // One entry, one identity — later encounters reference the same entry.
    expect(first.entry.path).toBe('/ext/t');
    expect(second.entry.path).toBe('/ext/t');
    expect(second.entry).toBe(first.entry);

    // Children come from the first discovery: both occurrences show the
    // target's own shortcuts (paths are deliberately not asserted here —
    // whether they are shared verbatim or rebased is unpinned).
    for (const occ of a.children) {
      expect(occ.children).toHaveLength(1);
      expect(occ.children[0].via).toBe('shortcut');
      expect(includedWorkspaces(occ.children)[0].entry.path).toBe('/ext2/u');
    }
  });

  it('terminates when shortcuts form a cycle', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({ a: dir({ '.git': dir(), link: link('/ext/b') }) }),
      '/ext': dir({ b: dir({ '.git': dir(), back: link('/root1/a') }) }),
    });

    expect(includedWorkspaces(tree.roots)).toHaveLength(1);
    const a = includedWorkspaces(tree.roots)[0];
    expect(shape(a)).toEqual({ path: '/root1/a', via: 'scan', entryPath: '/root1/a' });
    expect(a.children).toHaveLength(1);
    const [toB] = includedWorkspaces(a.children);
    expect(shape(toB)).toEqual({ path: '/root1/a/link', via: 'shortcut', entryPath: '/ext/b' });
    expect(toB.children).toHaveLength(1);
    // The cycle closes on the already-discovered entry and discovery stops there.
    const [backToA] = includedWorkspaces(toB.children);
    expect(shape(backToA)).toEqual({ path: '/root1/a/link/back', via: 'shortcut', entryPath: '/root1/a' });
    expect(backToA.entry).toBe(a.entry);
    expect(backToA.children).toEqual([]);
    expect(() => JSON.stringify(tree)).not.toThrow();
  });
});

describe('scanWorkspaceModel — roots', () => {
  it('classifies configured roots normally and stops at included roots', async () => {
    const tree = await scan(['/code', '/worker'], {
      '/code': dir({ '.git': dir(), nested: repo() }),
      '/worker': dir({ 'SOUL.md': file(), nested: repo() }),
    });

    expect(paths(includedWorkspaces(tree.roots)).sort()).toEqual(['/code', '/worker']);
    expect(includedWorkspaces(tree.roots).find((o) => o.path === '/code')?.entry.nature).toBe('code');
    expect(includedWorkspaces(tree.roots).find((o) => o.path === '/worker')?.entry.nature).toBe('agent');
    expect(includedWorkspaces(tree.roots).every((o) => o.children.length === 0)).toBe(true);
  });

  it('scans every configured root', async () => {
    const tree = await scan(['/root1', '/root2'], {
      '/root1': dir({ r1: repo() }),
      '/root2': dir({ r2: repo() }),
    });

    expect(paths(includedWorkspaces(tree.roots)).sort()).toEqual(['/root1/r1', '/root2/r2']);
    expect(includedWorkspaces(tree.roots).every((o) => o.via === 'scan')).toBe(true);
  });

  it('returns an empty tree for an empty roots list', async () => {
    const tree = await scan([], {});
    expect(tree.roots).toEqual([]);
  });

  it('keeps a plain scan root even without any included descendants', async () => {
    const tree = await scan(['/root1'], {
      '/root1': dir({ a: dir({ b: dir({ c: dir() }) }) }),
    });
    expect(tree.roots).toMatchObject([{ kind: 'folder', path: '/root1', children: [] }]);
  });
});

describe('scanWorkspaceModel — filesystem failures', () => {
  it('warns and skips missing/non-directory roots while scanning healthy roots', async () => {
    const warnings: Array<{ path: string }> = [];
    const tree = await scanWorkspaceModel({
      roots: ['/missing', '/file', '/root1'],
      fs: memFs({ '/file': file(), '/root1': dir({ r: repo() }) }),
      onWarning: (warning) => warnings.push(warning),
    });
    expect(paths(includedWorkspaces(tree.roots))).toEqual(['/root1/r']);
    expect(warnings.some((w) => w.path === '/missing')).toBe(true);
    expect(warnings.some((w) => w.path === '/file')).toBe(true);
  });

  it('warns and skips dangling/looping shortcuts without hiding healthy shortcuts', async () => {
    const warnings: Array<{ path: string }> = [];
    const tree = await scanWorkspaceModel({
      roots: ['/root1'],
      fs: memFs({
        '/root1': dir({ a: dir({ '.git': dir(), dangling: link('/missing'), loop: link('/loop'), good: link('/ext') }) }),
        '/loop': link('/loop'),
        '/ext': repo(),
      }),
      onWarning: (warning) => warnings.push(warning),
    });
    expect(includedWorkspaces(includedWorkspaces(tree.roots)[0].children).map(shape)).toEqual([{ path: '/root1/a/good', via: 'shortcut', entryPath: '/ext' }]);
    expect(warnings.some((w) => w.path === '/root1/a/dangling')).toBe(true);
    expect(warnings.some((w) => w.path === '/root1/a/loop')).toBe(true);
  });

  it.each(['readdir', 'lstat', 'realpath'] as const)('warns on %s failure and preserves healthy siblings', async (operation) => {
    const fs = memFs(
      operation === 'realpath'
        ? { '/root1': dir({ bad: link('/ext/bad'), good: repo() }), '/ext': dir({ bad: dir({ r: repo() }) }) }
        : { '/root1': dir({ bad: dir({ r: repo() }), good: repo() }) },
    );
    if (operation === 'lstat') {
      // Simulate a filesystem with DT_UNKNOWN dirents so the scanner must fall back to lstat.
      const baseReaddir = fs.readdir;
      fs.readdir = async (path: string) =>
        (await baseReaddir(path)).map((entry) =>
          entry.name === 'bad'
            ? ({
                name: entry.name,
                isFile: () => false,
                isDirectory: () => false,
                isSymbolicLink: () => false,
                isBlockDevice: () => false,
                isCharacterDevice: () => false,
                isFIFO: () => false,
                isSocket: () => false,
              } as unknown as Dirent)
            : entry,
        );
    }
    const original = fs[operation];
    const error = new Error('permission denied');
    fs[operation] = (async (path: string) => {
      if (path === '/root1/bad') {
        throw error;
      }
      return original(path);
    }) as (typeof fs)[typeof operation];
    const warnings: Array<{ path: string; operation: string; error: unknown }> = [];
    const tree = await scanWorkspaceModel({ roots: ['/root1'], fs, onWarning: (warning) => warnings.push(warning) });
    expect(paths(includedWorkspaces(tree.roots))).toEqual(['/root1/good']);
    expect(warnings).toContainEqual({ path: '/root1/bad', operation, error });
  });

  it('keeps an Agent even when optional metadata is invalid and does not follow a symlinked SOUL.md', async () => {
    const fs = memFs({
      '/root': dir({
        ada: dir({ '.git': dir(), 'SOUL.md': file(), '.pimote': dir({ 'agent.json': file('{') }) }),
        code: dir({ '.git': dir(), 'SOUL.md': link('/root/ada/SOUL.md') }),
      }),
    });
    const warnings: Array<{ path: string }> = [];
    const tree = await scanWorkspaceModel({ roots: ['/root'], fs, onWarning: (warning) => warnings.push(warning) });
    expect(includedWorkspaces(tree.roots).map(({ entry }) => entry)).toEqual([
      { path: '/root/ada', name: 'ada', nature: 'agent', agent: {} },
      { path: '/root/code', name: 'code', nature: 'code' },
    ]);
    expect(warnings).toMatchObject([{ path: '/root/ada/.pimote/agent.json' }]);
  });
});
