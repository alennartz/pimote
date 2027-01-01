import { describe, it, expect } from 'vitest';
import { join, dirname } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { completeFileRefs, resolveFdPath } from './file-references.js';
import type { FdInvocation, FdRunResult, FdRunner } from './file-references.js';
import { gitInitDir } from './workspace-sources/git-init.js';
import { materializeHubWorkspace } from './workspace-sources/materialize.js';

const CWD = '/home/user/project';

describe('fd file lookup', () => {
  it('skips a directory named fd and finds the executable instead', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fd-path-'));
    try {
      await mkdir(join(dir, 'fd'));
      const binary = join(dir, 'fdfind');
      await writeFile(binary, '');
      await chmod(binary, 0o755);
      expect(resolveFdPath([dir])).toBe(binary);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!resolveFdPath())('searches hub files and linked members while respecting member ignore rules', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fd-hub-'));
    try {
      const member = join(dir, 'poe2');
      await mkdir(join(member, 'docs', 'tmp'), { recursive: true });
      await gitInitDir(member);
      await writeFile(join(member, '.gitignore'), '/pob-cache.json\n');
      await writeFile(join(member, 'pob-cache.json'), '');
      await writeFile(join(member, 'docs', 'tmp', 'pob-notes.md'), '');
      const cwd = await materializeHubWorkspace({ kind: 'hub', name: 'hub', path: join(dir, 'hub'), memberPaths: [member, join(dir, 'missing')] });
      await writeFile(join(cwd, 'pob.md'), '');

      const { items } = await completeFileRefs({ prefix: '@pob', cwd });
      expect(items.map((item) => item.value).sort()).toEqual(['@pob.md', '@poe2/docs/tmp/pob-notes.md']);
      expect((await completeFileRefs({ prefix: '@poe', cwd })).items).toContainEqual({ label: 'poe2/', value: '@poe2/' });
      expect((await completeFileRefs({ prefix: '@poe2/pob', cwd })).items).toEqual([{ label: 'docs/tmp/pob-notes.md', value: '@poe2/docs/tmp/pob-notes.md' }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!resolveFdPath())('matches path characters literally and returns whole filenames', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fd-refs-'));
    try {
      const filename = '[notes]\npart\t2';
      await writeFile(join(dir, filename), '');
      const { items } = await completeFileRefs({ prefix: '@[', cwd: dir });
      expect(items).toEqual([{ value: `@"${filename}"`, label: filename }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Build a capturing fd runner. Records every invocation and returns canned
 * stdout `lines` (directory entries must carry a trailing `/`, mirroring `fd`).
 */
function fakeFd(lines: Array<string>, available = true) {
  const calls: Array<FdInvocation> = [];
  const runFd: FdRunner = async (invocation: FdInvocation): Promise<FdRunResult> => {
    calls.push(invocation);
    return { available, lines };
  };
  return { runFd, calls };
}

describe('completeFileRefs — fd invocation construction', () => {
  it('always asks fd for both files and directories, hidden, following symlinks', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@foo', cwd: CWD, runFd });

    expect(calls).toHaveLength(1);
    const { args } = calls[0];
    // --type f --type d  (files and directories)
    expect(args).toContain('--type');
    expect(args).toContain('f');
    expect(args).toContain('d');
    expect(args).toContain('--hidden');
    expect(args).toContain('--follow');
  });

  it('excludes the .git directory and caps the result count', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@foo', cwd: CWD, runFd });

    const { args } = calls[0];
    expect(args).toContain('--exclude');
    expect(args).toContain('.git');
    expect(args).toContain('--max-results');
  });

  it('passes a bare single-segment prefix as the fd query pattern', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@comp', cwd: CWD, runFd });

    expect(calls[0].query).toBe('comp');
  });

  it('separates the positional query with -- so a leading-dash query is not parsed as an fd flag', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@-dash', cwd: CWD, runFd });
    const { args } = calls[0];
    // The `--` end-of-options marker must immediately precede the query.
    const sep = args.indexOf('--');
    expect(sep).toBeGreaterThanOrEqual(0);
    expect(args[sep + 1]).toBe('-dash');
    expect(args.at(-1)).toBe('-dash');
  });

  it('omits the -- separator when there is no positional query', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@', cwd: CWD, runFd });
    expect(calls[0].args).not.toContain('--');
  });

  it('does not pass --full-path for a bare single-segment prefix', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@foo', cwd: CWD, runFd });
    expect(calls[0].args).not.toContain('--full-path');
  });

  it('scopes a multi-segment prefix at the last slash: queries the trailing segment, no --full-path', async () => {
    // pimote scopes by splitting at the last '/': the directory portion becomes
    // the fd base directory and the trailing segment becomes the fd query, so
    // the query never contains a separator and --full-path is never used. This
    // guards against a naive impl that derives --full-path from the raw prefix
    // while scoping the query.
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@src/comp', cwd: CWD, runFd });
    const inv = calls[0];
    expect(inv.query).toBe('comp');
    expect(inv.baseDir).toBe(join(CWD, 'src'));
    expect(inv.args).not.toContain('--full-path');
  });

  it('scopes a deeply nested prefix at the last slash', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@a/b/c', cwd: CWD, runFd });
    const inv = calls[0];
    expect(inv.query).toBe('c');
    expect(inv.baseDir).toBe(join(CWD, 'a', 'b'));
    expect(inv.args).not.toContain('--full-path');
  });
});

describe('completeFileRefs — base directory resolution', () => {
  it('resolves a bare relative prefix against the conversation cwd', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@foo', cwd: CWD, runFd });
    expect(calls[0].baseDir).toBe(CWD);
  });

  it('lists the named subdirectory when the prefix ends with a slash', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@sub/', cwd: CWD, runFd });
    expect(calls[0].baseDir).toBe(join(CWD, 'sub'));
    expect(calls[0].query).toBe('');
  });

  it('lists the cwd itself for the ./ prefix', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@./', cwd: CWD, runFd });
    expect(calls[0].baseDir).toBe(CWD);
  });

  it('lists the parent directory for the ../ prefix', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@../', cwd: CWD, runFd });
    expect(calls[0].baseDir).toBe(dirname(CWD));
  });

  it('uses an absolute base directory for an absolute prefix', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@/tmp/', cwd: CWD, runFd });
    expect(calls[0].baseDir).toBe('/tmp');
  });

  it('keeps a repeated separator after the tilde inside the home directory', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@~//notes/', cwd: CWD, runFd });
    expect(calls[0].baseDir).toBe(join(homedir(), 'notes'));
  });

  it('expands ~/ to the home directory for the search root', async () => {
    const { runFd, calls } = fakeFd([]);
    await completeFileRefs({ prefix: '@~/', cwd: CWD, runFd });
    expect(calls[0].baseDir).toBe(homedir());
  });
});

describe('completeFileRefs — item mapping', () => {
  it('maps a file entry to an @-prefixed terminal token', async () => {
    const { runFd } = fakeFd(['index.ts']);
    const { items } = await completeFileRefs({ prefix: '@', cwd: CWD, runFd });

    expect(items).toHaveLength(1);
    expect(items[0].value).toBe('@index.ts');
    expect(items[0].value.endsWith('/')).toBe(false);
    expect(items[0].label).toBe('index.ts');
  });

  it('gives directory entries a trailing slash in the inserted token', async () => {
    const { runFd } = fakeFd(['components/']);
    const { items } = await completeFileRefs({ prefix: '@', cwd: CWD, runFd });

    expect(items).toHaveLength(1);
    expect(items[0].value).toBe('@components/');
  });

  it('reconstructs the full token by prepending the typed directory scope', async () => {
    const { runFd } = fakeFd(['index.ts', 'nested/']);
    const { items } = await completeFileRefs({ prefix: '@src/', cwd: CWD, runFd });

    const values = items.map((i) => i.value);
    expect(values).toContain('@src/index.ts');
    expect(values).toContain('@src/nested/');
  });

  it('preserves the typed ~/ scope in the inserted token rather than the expanded home path', async () => {
    const { runFd } = fakeFd(['notes.txt']);
    const { items } = await completeFileRefs({ prefix: '@~/', cwd: CWD, runFd });

    expect(items[0].value).toBe('@~/notes.txt');
  });
});

describe('completeFileRefs — quoting', () => {
  it('quotes the inserted token when the path contains a space', async () => {
    const { runFd } = fakeFd(['my file.ts']);
    const { items } = await completeFileRefs({ prefix: '@', cwd: CWD, runFd });

    expect(items[0].value).toBe('@"my file.ts"');
  });

  it('quotes the inserted token when the prefix was already a quoted @"…" token', async () => {
    const { runFd } = fakeFd(['index.ts']);
    const { items } = await completeFileRefs({ prefix: '@"src/', cwd: CWD, runFd });

    expect(items[0].value).toBe('@"src/index.ts"');
  });

  it('wraps a quoted directory with the closing quote AFTER the trailing slash', async () => {
    // The client's drill-in directory check must cope with this ordering:
    // the value ends in `"`, not `/`, even though it is a directory.
    const { runFd } = fakeFd(['my dir/']);
    const { items } = await completeFileRefs({ prefix: '@', cwd: CWD, runFd });

    expect(items[0].value).toBe('@"my dir/"');
  });
});

describe('completeFileRefs — fd availability', () => {
  it('reports fd as available and returns mapped items when fd runs', async () => {
    const { runFd } = fakeFd(['a.ts']);
    const result = await completeFileRefs({ prefix: '@', cwd: CWD, runFd });

    expect(result.fdAvailable).toBe(true);
    expect(result.items).toHaveLength(1);
  });

  it('returns no items but stays available when fd runs and matches nothing', async () => {
    const { runFd } = fakeFd([]);
    const result = await completeFileRefs({ prefix: '@nope', cwd: CWD, runFd });

    expect(result.fdAvailable).toBe(true);
    expect(result.items).toEqual([]);
  });

  it('degrades to empty items and signals unavailability when fd is missing', async () => {
    const { runFd } = fakeFd([], false);
    const result = await completeFileRefs({ prefix: '@foo', cwd: CWD, runFd });

    expect(result.fdAvailable).toBe(false);
    expect(result.items).toEqual([]);
  });
});
