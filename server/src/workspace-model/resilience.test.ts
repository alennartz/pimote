import { describe, it, expect } from 'vitest';
import type { Dirent, Stats } from 'node:fs';
import { includedWorkspaces, scanWorkspaceModel, walkWorkspaces } from './index.js';
import type { WorkspaceFs, WorkspaceScanWarning, SparseTree } from './index.js';
import { parsePersonaFrontMatter } from './marker.js';

// ---------------------------------------------------------------------------
// Failure-injecting WorkspaceFs fake for the scanner's failure-path behavior. The
// canonical 43 cases live in workspace-model.test.ts (immutable); this suite pins
// the failure and bounds behavior around them.
// ---------------------------------------------------------------------------

interface FsDirectoryEntries {
  [name: string]: FsNode;
}

interface FakeFsCalls {
  readdir: Array<string>;
  readFile: Array<string>;
}

type FsNode = { kind: 'dir'; children: FsDirectoryEntries } | { kind: 'file'; content: string } | { kind: 'symlink'; target: string };

const dir = (children: FsDirectoryEntries = {}): FsNode => ({ kind: 'dir', children });
const file = (content = ''): FsNode => ({ kind: 'file', content });
const link = (target: string): FsNode => ({ kind: 'symlink', target });
const repo = (): FsNode => dir({ '.git': dir() });
const persona = (name: string): FsNode => file(`---\nkind: persona\nname: ${name}\n---\nprompt body`);

function join(parent: string, name: string): string {
  return parent === '/' ? `/${name}` : `${parent}/${name}`;
}

interface FakeFs extends WorkspaceFs {
  calls: FakeFsCalls;
}

function memFs(tree: FsDirectoryEntries): FakeFs {
  const nodes = new Map<string, FsNode>();
  const add = (path: string, node: FsNode): void => {
    nodes.set(path, node);
    if (node.kind === 'dir') {
      for (const [name, child] of Object.entries(node.children)) {
        add(join(path, name), child);
      }
    }
  };
  for (const [path, node] of Object.entries(tree)) {
    add(path, node);
  }

  const resolve = (p: string, followFinal: boolean): string => {
    const segs = p.split('/').filter(Boolean);
    const out: Array<string> = [];
    let hops = 0;
    while (segs.length > 0) {
      const seg = segs.shift()!;
      out.push(seg);
      const cur = `/${out.join('/')}`;
      const node = nodes.get(cur);
      const isFinal = segs.length === 0;
      if (node?.kind === 'symlink' && (followFinal || !isFinal)) {
        if (++hops > 50) {
          throw new Error(`ELOOP: ${p}`);
        }
        const targetSegs = node.target.split('/').filter(Boolean);
        if (node.target.startsWith('/')) {
          out.length = 0;
        } else {
          out.pop();
        }
        segs.unshift(...targetSegs);
      }
    }
    return `/${out.join('/')}`;
  };

  const asDirent = (name: string, node: FsNode): Dirent =>
    ({
      name,
      isFile: () => node.kind === 'file',
      isDirectory: () => node.kind === 'dir',
      isSymbolicLink: () => node.kind === 'symlink',
    }) as unknown as Dirent;

  const asStats = (node: FsNode): Stats =>
    ({
      isFile: () => node.kind === 'file',
      isDirectory: () => node.kind === 'dir',
      isSymbolicLink: () => node.kind === 'symlink',
    }) as unknown as Stats;

  const calls: FakeFsCalls = { readdir: [], readFile: [] };

  return {
    calls,
    readdir: async (p) => {
      calls.readdir.push(p);
      const node = nodes.get(resolve(p, true));
      if (!node || node.kind !== 'dir') {
        throw new Error(`ENOTDIR: ${p}`);
      }
      return Object.entries(node.children).map(([name, child]) => asDirent(name, child));
    },
    lstat: async (p) => {
      const node = nodes.get(resolve(p, false));
      if (!node) {
        throw new Error(`ENOENT: ${p}`);
      }
      return asStats(node);
    },
    realpath: async (p) => {
      const resolved = resolve(p, true);
      if (!nodes.has(resolved)) {
        throw new Error(`ENOENT: ${p}`);
      }
      return resolved;
    },
    readFile: async (p) => {
      calls.readFile.push(p);
      const node = nodes.get(resolve(p, true));
      if (!node || node.kind !== 'file') {
        throw new Error(`ENOENT: ${p}`);
      }
      return node.content;
    },
  };
}

function entries(tree: SparseTree): Array<string> {
  return Array.from(walkWorkspaces(tree), (occ) => occ.entry.path);
}

describe('scanWorkspaceModel — identity checked before I/O (transient re-read failures)', () => {
  it('references the shared entry on a later reach when the marker read fails transiently', async () => {
    const base = memFs({
      '/root': dir({ '.git': dir(), l1: link('/ext/b'), l2: link('/ext/b') }),
      '/ext/b': dir({ 'AGENTS.md': persona('Bee'), inner: repo() }),
    });
    // The marker reads fine on first discovery and fails on every later reach —
    // without identity-first reuse the second encounter re-classifies `b` as
    // skipped (unreadable marker, no git) and descends through it.
    let markerReads = 0;
    const fs: WorkspaceFs = {
      ...base,
      readFile: async (p: string): Promise<string> => {
        if (p.endsWith('AGENTS.md') && ++markerReads > 1) {
          throw new Error('EIO: transient');
        }
        return base.readFile(p);
      },
    };

    const warnings: Array<WorkspaceScanWarning> = [];
    const tree = await scanWorkspaceModel({ roots: ['/root'], fs, onWarning: (w) => warnings.push(w) });

    const [rootOcc] = tree.roots;
    const first = includedWorkspaces(rootOcc.children).find((c) => c.path === '/root/l1');
    const later = includedWorkspaces(rootOcc.children).find((c) => c.path === '/root/l2');
    expect(first).toBeDefined();
    expect(later).toBeDefined();
    // Same shared entry object, first-discovery children reused.
    expect(later!.entry).toBe(first!.entry);
    // Descent never restarted through the already-included workspace.
    expect([...new Set(entries(tree))].sort()).toEqual(['/ext/b', '/root']);
    expect(warnings).toEqual([]);
  });

  it('still references the shared entry when the later readdir fails transiently', async () => {
    const base = memFs({
      '/root': dir({ '.git': dir(), l1: link('/ext/b'), l2: link('/ext/b') }),
      '/ext/b': repo(),
    });
    const fs: WorkspaceFs = {
      ...base,
      readdir: (p: string) => (p === '/root/l2' ? Promise.reject(new Error('EIO: transient')) : base.readdir(p)),
    };

    const warnings: Array<WorkspaceScanWarning> = [];
    const tree = await scanWorkspaceModel({ roots: ['/root'], fs, onWarning: (w) => warnings.push(w) });

    const later = includedWorkspaces(tree.roots[0].children).find((c) => c.path === '/root/l2');
    expect(later?.entry.path).toBe('/ext/b');
    expect(warnings).toEqual([]);
  });
});

describe('scanWorkspaceModel — work budget', () => {
  it('bounds a skipped-descent DAG, warns once, and serves a finite partial tree', async () => {
    // Layered DAG: every skipped layer holds a real child workspace and a symlink
    // to it — 2^6 re-read reach paths without a budget.
    const layered = (path: string, i: number): FsDirectoryEntries => {
      if (i === 0) {
        return { fin: repo() };
      }
      const realPath = `${path}/real`;
      return { real: dir(layered(realPath, i - 1)), link: link(realPath) };
    };
    const fs = memFs({ '/r': dir(layered('/r', 6)) });

    const warnings: Array<WorkspaceScanWarning> = [];
    const result = await scanWorkspaceModel({ roots: ['/r'], fs, onWarning: (w) => warnings.push(w), visitBudget: 20 });

    expect(warnings.filter((w) => w.operation === 'budget')).toHaveLength(1);
    // Bounded traversal: far below the 2^6 re-read reach paths an unbudgeted
    // walk would take.
    expect(fs.calls.readdir.length).toBeLessThanOrEqual(21);
    expect(entries(result).length).toBeLessThan(40);
  });

  it('does not trip on a healthy tree within the budget', async () => {
    const fs = memFs({ '/r': dir({ a: repo(), b: repo(), c: dir({ d: repo() }) }) });

    const warnings: Array<WorkspaceScanWarning> = [];
    const tree = await scanWorkspaceModel({ roots: ['/r'], fs, onWarning: (w) => warnings.push(w), visitBudget: 20 });

    expect(warnings).toEqual([]);
    expect(entries(tree).sort()).toEqual(['/r/a', '/r/b', '/r/c/d']);
  });
});

describe('scanWorkspaceModel — file symlinks below skipped directories', () => {
  it('skips a file symlink silently instead of manufacturing an ENOTDIR warning', async () => {
    const fs = memFs({
      '/root': dir({ stuff: dir({ 'f-link': link('/ext/file.txt'), repo: repo() }) }),
      '/ext': dir({ 'file.txt': file('contents') }),
    });

    const warnings: Array<WorkspaceScanWarning> = [];
    const tree = await scanWorkspaceModel({ roots: ['/root'], fs, onWarning: (w) => warnings.push(w) });

    expect(warnings).toEqual([]);
    expect(entries(tree)).toEqual(['/root/stuff/repo']);
  });
});

describe('parsePersonaFrontMatter — block scalars', () => {
  it('does not close on an indented --- inside a YAML block scalar', () => {
    const content = ['---', 'kind: persona', 'name: X', 'description: |', '  first', '  ---', '  second', '---', 'prompt body'].join('\n');

    const parsed = parsePersonaFrontMatter(content);
    expect(parsed?.name).toBe('X');
    expect(parsed?.description).toContain('second');
    expect(parsed?.description).toContain('---');
  });
});

describe('scanWorkspaceModel — canonical root at /', () => {
  it('treats top-level symlinks of a root-anchored workspace as in-tree and names the entry /', async () => {
    const fs = memFs({
      '/': dir({ '.git': dir(), 'other-link': link('/other'), other: repo() }),
      '/other': repo(),
    });

    const warnings: Array<WorkspaceScanWarning> = [];
    const tree = await scanWorkspaceModel({ roots: ['/'], fs, onWarning: (w) => warnings.push(w) });

    const rootOcc = includedWorkspaces(tree.roots).find((o) => o.entry.path === '/');
    expect(rootOcc).toBeDefined();
    expect(rootOcc!.entry.name).toBe('/');
    // /other resolves inside / — no shortcut occurrence.
    expect(rootOcc!.children).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe('scanWorkspaceModel — fast-path traversal and pruning', () => {
  it('skips lstat on typed dirents and realpath on real child directories', async () => {
    const base = memFs({
      '/root': dir({
        'file-a.txt': file('a'),
        'file-b.txt': file('b'),
        sub: dir({ repo: repo() }),
      }),
    });
    const lstatCalls: Array<string> = [];
    const realpathCalls: Array<string> = [];
    const fs: WorkspaceFs = {
      ...base,
      lstat: async (p) => {
        lstatCalls.push(p);
        return base.lstat(p);
      },
      realpath: async (p) => {
        realpathCalls.push(p);
        return base.realpath(p);
      },
    };

    const tree = await scanWorkspaceModel({ roots: ['/root'], fs });
    expect(entries(tree)).toEqual(['/root/sub/repo']);
    expect(lstatCalls).toEqual([]);
    // Only the root itself needs realpath; real child dirs inherit canonical parent.
    expect(realpathCalls).toEqual(['/root']);
  });

  it('prunes cache and build artifact directories', async () => {
    const fs = memFs({
      '/root': dir({
        '.cache': dir({ hidden: repo() }),
        __pycache__: dir({ hidden: repo() }),
        '.next': dir({ hidden: repo() }),
        '.turbo': dir({ hidden: repo() }),
        '.gradle': dir({ hidden: repo() }),
        coverage: dir({ hidden: repo() }),
        '.pnpm-store': dir({ hidden: repo() }),
        kept: repo(),
      }),
    });
    const tree = await scanWorkspaceModel({ roots: ['/root'], fs });
    expect(entries(tree)).toEqual(['/root/kept']);
  });

  it('preserves deterministic output order under concurrent traversal', async () => {
    const base = memFs({
      '/root': dir({
        a: dir({ r1: repo() }),
        b: dir({ r2: repo() }),
        c: dir({ r3: repo() }),
      }),
    });
    const delays = new Map([
      ['/root/a', 30],
      ['/root/b', 15],
      ['/root/c', 0],
    ]);
    const fs: WorkspaceFs = {
      ...base,
      readdir: async (p) => {
        const delay = delays.get(p);
        if (delay) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, delay);
          });
        }
        return base.readdir(p);
      },
    };
    const tree = await scanWorkspaceModel({ roots: ['/root'], fs });
    expect(entries(tree)).toEqual(['/root/a/r1', '/root/b/r2', '/root/c/r3']);
  });
});
