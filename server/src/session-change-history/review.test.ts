import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionChangeRecorder } from './recorder.js';

const execFileAsync = promisify(execFile);
let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'session-history-review-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function git(cwd: string, args: Array<string>): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout;
}

async function fixture(name = 'repo'): Promise<{ repo: string; recorder: SessionChangeRecorder; checkoutId: string }> {
  const repo = join(tempDir, name);
  await mkdir(repo);
  await git(repo, ['-c', 'init.defaultBranch=main', 'init']);
  await git(repo, ['config', 'user.name', 'Fixture']);
  await git(repo, ['config', 'user.email', 'fixture@example.test']);
  await writeFile(join(repo, 'file.txt'), 'committed\n');
  await git(repo, ['add', '--', 'file.txt']);
  await git(repo, ['commit', '-m', 'initial']);
  await writeFile(join(repo, 'file.txt'), 'before\nkeep\n');
  const recorder = new SessionChangeRecorder({
    stateDir: join(tempDir, 'state'),
    folders: { readHistoryFolder: async () => ({ kind: 'none' }) },
    sessionRecords: { listSessionRecords: async () => [] },
  });
  await recorder.ensureBaseline('root', repo);
  const history = await recorder.read('root');
  if (!history) {
    throw new Error('No fixture history');
  }
  return { repo, recorder, checkoutId: history.scope[0].id };
}

async function capture(recorder: SessionChangeRecorder, repo: string, entry: string): Promise<void> {
  await recorder.capture('root', { sessionId: 'root', messageEntryId: entry }, { cwd: repo });
}

describe('recorded change review', () => {
  it('compares recorded dirty trees in either direction, retaining changes and reverts across commits', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'file.txt'), 'after\nnew\nkeep\n');
    await capture(recorder, repo, 'edit');
    await git(repo, ['add', '--', 'file.txt']);
    await git(repo, ['commit', '-m', 'intermediate']);
    await capture(recorder, repo, 'commit');
    await writeFile(join(repo, 'file.txt'), 'before\nkeep\n');
    await capture(recorder, repo, 'revert');

    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const forward = await review.compare('root', 'root', 1, 2, [checkoutId]);
    const reverse = await review.compare('root', 'root', 2, 1, [checkoutId]);
    expect(forward?.repositories[0]).toMatchObject({ kind: 'available', files: [{ path: 'file.txt', status: 'modified', added: 2, removed: 1 }] });
    expect(reverse?.repositories[0]).toMatchObject({ kind: 'available', files: [{ path: 'file.txt', status: 'modified', added: 1, removed: 2 }] });
    const history = await review.getHistory('root', 'root');
    expect(history?.baselineId).toBe(1);
    expect(history?.points.map((point) => point.deltas[checkoutId]?.kind)).toEqual([undefined, 'available', 'available', 'available']);
    expect(history?.points[2].deltas[checkoutId]).toMatchObject({ summary: { files: 0 } });
    expect(history?.points[3].deltas[checkoutId]).toMatchObject({ summary: { files: 1 } });
    expect(history?.points[0].anchor).toBe('none');
    expect(history?.points[1].anchor).toBe('unresolved');
    expect(JSON.stringify(history)).not.toContain(repo);

    await writeFile(join(repo, 'file.txt'), 'later working tree\n');
    expect(await review.compare('root', 'root', 1, 2, [checkoutId])).toEqual(forward);
    expect((await review.compare('root', 'root', 1, 4, [checkoutId]))?.repositories[0]).toMatchObject({ summary: { files: 0 } });
  }, 30_000);

  it('reports directional renames and binary files with safe on-demand patches', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    const renamed = '- renamed ü.txt';
    const unusual = '- other\nfile.txt';
    await rename(join(repo, 'file.txt'), join(repo, renamed));
    await writeFile(join(repo, 'binary.dat'), Buffer.from([0, 1, 2, 3]));
    await writeFile(join(repo, unusual), 'added\n');
    await capture(recorder, repo, 'rename');
    await git(repo, ['config', 'diff.evil.command', 'false']);
    await git(repo, ['config', 'diff.evil.textconv', 'false']);
    await writeFile(join(repo, '.git', 'info', 'attributes'), '*.txt diff=evil\n');

    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const result = await review.compare('root', 'root', 1, 2, [checkoutId]);
    const repoResult = result?.repositories[0];
    expect(repoResult?.kind).toBe('available');
    if (repoResult?.kind !== 'available') {
      throw new Error('Comparison unavailable');
    }
    expect(repoResult.summary).toMatchObject({ files: 3, renamedFiles: 1, modifiedFiles: 0, addedFiles: 2, deletedFiles: 0, unknownLines: true });
    expect(repoResult.files).toContainEqual(expect.objectContaining({ path: renamed, oldPath: 'file.txt', status: 'renamed', added: 0, removed: 0 }));
    const binary = repoResult.files.find((file) => file.path === 'binary.dat');
    const text = repoResult.files.find((file) => file.path === unusual);
    expect(binary).toMatchObject({ content: 'binary', added: null, removed: null });
    expect(await review.getPatch('root', 'root', 1, 2, checkoutId, binary!.key)).toEqual({ kind: 'binary' });
    expect(await review.getPatch('root', 'root', 1, 2, checkoutId, text!.key)).toMatchObject({ kind: 'text', patch: expect.stringContaining('+added') });
    const reverse = await review.compare('root', 'root', 2, 1, [checkoutId]);
    expect(reverse?.repositories[0]).toMatchObject({ files: expect.arrayContaining([expect.objectContaining({ path: 'file.txt', oldPath: renamed, status: 'renamed' })]) });
  }, 30_000);

  it('renders only the selected file when a file becomes a directory', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'd'), 'selected deletion\n');
    await capture(recorder, repo, 'with-file');
    await rm(join(repo, 'd'));
    await mkdir(join(repo, 'd'));
    await writeFile(join(repo, 'd', 'f'), `unrelated child\n${'x'.repeat(300_000)}\n`);
    await capture(recorder, repo, 'with-directory');
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);

    for (const [from, to] of [
      [2, 3],
      [3, 2],
    ]) {
      const comparison = (await review.compare('root', 'root', from, to, [checkoutId]))?.repositories[0];
      expect(comparison?.kind).toBe('available');
      if (comparison?.kind !== 'available') {
        throw new Error('Comparison unavailable');
      }
      const selected = comparison.files.find((file) => file.path === 'd');
      expect(selected).toBeDefined();
      const patch = await review.getPatch('root', 'root', from, to, checkoutId, selected!.key);
      expect(patch).toMatchObject({ kind: 'text', patch: expect.stringContaining('selected deletion') });
      if (patch?.kind === 'text' || patch?.kind === 'preview') {
        expect(patch.patch).not.toContain('unrelated child');
      }
    }
  }, 30_000);

  it('renders only the selected rename when its old path becomes a directory', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'd'), 'renamed content\n');
    await capture(recorder, repo, 'with-file');
    await rm(join(repo, 'd'));
    await mkdir(join(repo, 'd'));
    await writeFile(join(repo, 'd', 'f'), 'renamed content\n');
    await writeFile(join(repo, 'd', 'other'), 'unrelated content\n');
    await capture(recorder, repo, 'renamed');
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const comparison = (await review.compare('root', 'root', 2, 3, [checkoutId]))?.repositories[0];
    expect(comparison?.kind).toBe('available');
    if (comparison?.kind !== 'available') {
      throw new Error('Comparison unavailable');
    }
    const selected = comparison.files.find((file) => file.path === 'd/f');
    expect(selected).toMatchObject({ status: 'renamed', oldPath: 'd' });
    const patch = await review.getPatch('root', 'root', 2, 3, checkoutId, selected!.key);
    expect(patch).toMatchObject({ kind: 'text', patch: expect.stringContaining('rename from d') });
    if (patch?.kind === 'text' || patch?.kind === 'preview') {
      expect(patch.patch).not.toContain('unrelated content');
    }
  }, 30_000);

  it('reads and renders patches when the checkout storage path contains quotes and newlines', async () => {
    const { repo, recorder, checkoutId } = await fixture('repo\nü"\\special');
    await writeFile(join(repo, 'file.txt'), 'changed in unusual checkout\n');
    await capture(recorder, repo, 'edit');
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const result = (await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0];
    expect(result?.kind).toBe('available');
    if (result?.kind !== 'available') {
      throw new Error('Comparison unavailable');
    }
    expect(await review.getPatch('root', 'root', 1, 2, checkoutId, result.files[0].key)).toMatchObject({
      kind: 'text',
      patch: expect.stringContaining('+changed in unusual checkout'),
    });
  }, 30_000);

  it('reviews gitlinks without requiring submodule commits in the parent object store', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    const source = join(tempDir, 'submodule-source');
    await mkdir(source);
    await git(source, ['init']);
    await git(source, ['config', 'user.name', 'Fixture']);
    await git(source, ['config', 'user.email', 'fixture@example.test']);
    await writeFile(join(source, 'inside'), 'private submodule content\n');
    await git(source, ['add', 'inside']);
    await git(source, ['commit', '-m', 'initial']);
    await git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', source, 'module']);
    await capture(recorder, repo, 'added-module');
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const result = (await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0];
    expect(result?.kind).toBe('available');
    if (result?.kind !== 'available') {
      throw new Error('Comparison unavailable');
    }
    const module = result.files.find((file) => file.path === 'module');
    expect(module).toMatchObject({ status: 'added' });
    expect(result.files.some((file) => file.path === 'module/inside')).toBe(false);
    const patch = await review.getPatch('root', 'root', 1, 2, checkoutId, module!.key);
    expect(patch).toMatchObject({ kind: 'text', patch: expect.stringContaining('Subproject commit') });
    if (patch?.kind === 'text' || patch?.kind === 'preview') {
      expect(patch.patch).not.toContain('private submodule content');
    }
  }, 30_000);

  it('combines omitted metadata with captured files without inventing deletions or equality', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    const size = 10 * 1024 * 1024 + 1;
    await writeFile(join(repo, 'file.txt'), Buffer.alloc(size, 97));
    await capture(recorder, repo, 'omitted');
    await capture(recorder, repo, 'stable');
    const later = new Date('2030-01-01T00:00:00.000Z');
    await utimes(join(repo, 'file.txt'), later, later);
    await capture(recorder, repo, 'metadata');

    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const crossing = await review.compare('root', 'root', 1, 2, [checkoutId]);
    const changed = crossing?.repositories[0];
    expect(changed?.kind).toBe('available');
    if (changed?.kind !== 'available') {
      throw new Error('Comparison unavailable');
    }
    expect(changed.files).toHaveLength(1);
    expect(changed.files[0]).toMatchObject({ path: 'file.txt', status: 'modified', content: 'omitted', beforeSize: 12, afterSize: size, added: null, removed: null });
    expect(await review.getPatch('root', 'root', 1, 2, checkoutId, changed.files[0].key)).toEqual({ kind: 'omitted' });
    const reverse = await review.compare('root', 'root', 2, 1, [checkoutId]);
    expect(reverse?.repositories[0]).toMatchObject({ files: [{ status: 'modified', beforeSize: size, afterSize: 12 }] });
    const stable = await review.compare('root', 'root', 2, 3, [checkoutId]);
    expect(stable?.repositories[0]).toMatchObject({ files: [], summary: { files: 0, unknownContents: true } });
    const metadata = await review.compare('root', 'root', 3, 4, [checkoutId]);
    expect(metadata?.repositories[0]).toMatchObject({ files: [{ status: 'modified', content: 'omitted', beforeSize: size, afterSize: size, added: null, removed: null }] });
    const history = await review.getHistory('root', 'root');
    expect(history?.points[2].deltas[checkoutId]).toMatchObject({ summary: { files: 0, unknownContents: true } });
    expect(history?.points[3].deltas[checkoutId]).toMatchObject({ summary: { files: 1 } });
  }, 30_000);

  it('keeps unavailable endpoints and gaps distinct from complete adjacent summaries', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'file.txt'), 'first\n');
    await capture(recorder, repo, 'first');
    await rename(join(repo, '.git'), join(repo, '.git-away'));
    try {
      await capture(recorder, repo, 'gap');
    } finally {
      await rename(join(repo, '.git-away'), join(repo, '.git'));
    }
    await writeFile(join(repo, 'file.txt'), 'second\n');
    await capture(recorder, repo, 'second');

    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const history = await review.getHistory('root', 'root');
    expect(history?.points[2].deltas[checkoutId]).toEqual({ kind: 'unavailable', checkoutId });
    expect(history?.points[3].deltas[checkoutId]).toMatchObject({ kind: 'available', incomplete: true, summary: { files: 1 } });
    expect(history?.points[3].deltas[checkoutId]).not.toHaveProperty('files');
    expect((await review.compare('root', 'root', 2, 4, [checkoutId]))?.repositories[0]).toMatchObject({ kind: 'available', incomplete: true });
    expect((await review.compare('root', 'root', 4, 2, [checkoutId]))?.repositories[0]).toMatchObject({ kind: 'available', incomplete: true });
    expect((await review.compare('root', 'root', 2, 3, [checkoutId]))?.repositories[0]).toEqual({ kind: 'unavailable', checkoutId });
    expect(await review.getPatch('root', 'root', 2, 3, checkoutId, 'previously-selected')).toEqual({ kind: 'unavailable' });
  }, 30_000);

  it('reports availability for each point after an unavailable baseline', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'file.txt'), 'first available\n');
    await capture(recorder, repo, 'first');
    await writeFile(join(repo, 'file.txt'), 'second available\n');
    await capture(recorder, repo, 'second');
    const history = await recorder.read('root', 'root');
    if (!history) {
      throw new Error('No fixture history');
    }
    const baseline = { ...history.points[0], observations: { ...history.points[0].observations, [checkoutId]: { kind: 'unavailable' as const } } };
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview({ read: async () => ({ ...history, points: [baseline, ...history.points.slice(1)] }) });

    const result = await review.getHistory('root', 'root');
    expect(result?.points.map((item) => item.availability[checkoutId])).toEqual(['unavailable', 'available', 'available']);
    expect(result?.points[1].deltas[checkoutId]).toEqual({ kind: 'unavailable', checkoutId });
    expect(result?.points[2].deltas[checkoutId]).toMatchObject({ kind: 'available', summary: { files: 1 } });
  }, 30_000);

  it('returns a bounded UTF-8 preview without truncating line totals', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'large.txt'), `é${'x'.repeat(80)}\n`.repeat(5000));
    await capture(recorder, repo, 'large');
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const result = (await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0];
    expect(result?.kind).toBe('available');
    if (result?.kind !== 'available') {
      throw new Error('Comparison unavailable');
    }
    expect(result.summary).toMatchObject({ files: 1, addedLines: 5000, removedLines: 0, unknownLines: false });
    const patch = await review.getPatch('root', 'root', 1, 2, checkoutId, result.files[0].key);
    expect(patch?.kind).toBe('preview');
    if (patch?.kind !== 'preview') {
      throw new Error('Expected bounded preview');
    }
    expect(Buffer.byteLength(patch.patch, 'utf8')).toBeLessThanOrEqual(256 * 1024);
    expect(patch.patch).not.toContain('\uFFFD');
    expect(patch.patch).toContain('+é');
  }, 30_000);

  it('validates history and file membership and reports lost retained objects after a cached read', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'file.txt'), 'changed\n');
    await capture(recorder, repo, 'edit');
    const outside = join(tempDir, 'outside');
    await mkdir(outside);
    await git(outside, ['init']);
    await writeFile(join(outside, 'child.txt'), 'child baseline\n');
    await recorder.ensureChildBaseline('root', { sessionId: 'child', cwd: outside }, { cwd: repo });
    await writeFile(join(outside, 'child.txt'), 'child edit\n');
    await recorder.capture('root', { sessionId: 'child', cwd: outside, messageEntryId: 'child-edit' }, { cwd: repo });
    const target = await recorder.resolveChildHistory('root', 'child');
    if (!target) {
      throw new Error('No child history');
    }

    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    expect(await review.getHistory('other-root', target.historyId)).toBeUndefined();
    expect(await review.getHistory('root', 'unknown-history')).toBeUndefined();
    await expect(review.compare('root', target.historyId, 1, 2, [checkoutId])).rejects.toThrow(RangeError);
    await expect(review.compare('root', 'root', 1, 999, [checkoutId])).rejects.toThrow(RangeError);
    await expect(review.getPatch('root', 'root', 1, 2, checkoutId, 'unrecorded')).rejects.toThrow(RangeError);
    expect((await review.compare('root', target.historyId, 1, 2, [target.checkoutId]))?.repositories[0]).toMatchObject({ kind: 'available', summary: { files: 1 } });
    expect((await review.getHistory('root', 'root'))?.points[1].deltas[checkoutId]).toMatchObject({ kind: 'available' });

    await rename(join(repo, '.git', 'objects'), join(repo, '.git', 'objects-away'));
    try {
      expect((await review.getHistory('root', 'root'))?.points[1].deltas[checkoutId]).toEqual({ kind: 'unavailable', checkoutId });
      expect((await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0]).toEqual({ kind: 'unavailable', checkoutId });
    } finally {
      await rename(join(repo, '.git', 'objects-away'), join(repo, '.git', 'objects'));
    }
  }, 30_000);

  it('classifies recorded bytes independently of later Git attribute changes', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'binary.dat'), Buffer.from([1, 0, 2, 3]));
    await writeFile(join(repo, 'file.txt'), 'text change\n');
    await capture(recorder, repo, 'change');
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const before = (await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0];
    expect(before?.kind).toBe('available');
    if (before?.kind !== 'available') {
      throw new Error('Comparison unavailable');
    }
    const binary = before.files.find((file) => file.path === 'binary.dat');
    expect(binary).toMatchObject({ content: 'binary', added: null, removed: null });

    await writeFile(join(repo, '.gitattributes'), '*.txt -diff\n');
    await git(repo, ['add', '--', '.gitattributes']);
    await writeFile(join(repo, '.git', 'info', 'attributes'), '*.dat diff\n');
    expect((await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0]).toEqual(before);
    expect(await review.getPatch('root', 'root', 1, 2, checkoutId, binary!.key)).toEqual({ kind: 'binary' });
  }, 30_000);

  it('reports a missing unchanged blob consistently for warm, cold, and direct reads', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'another.txt'), 'changed file\n');
    await capture(recorder, repo, 'edit');
    await capture(recorder, repo, 'unchanged');
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    await review.getHistory('root', 'root');
    const comparison = (await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0];
    if (comparison?.kind !== 'available') {
      throw new Error('Comparison unavailable');
    }
    const key = comparison.files.find((file) => file.path === 'another.txt')!.key;
    const history = await recorder.read('root');
    const observation = history?.points[0].observations[checkoutId];
    if (observation?.kind !== 'available') {
      throw new Error('Fixture observation unavailable');
    }
    const oid = (await git(repo, ['rev-parse', `${observation.tree}:file.txt`])).trim();
    const blob = join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
    const moved = join(tempDir, 'missing-blob');
    await rename(blob, moved);
    try {
      expect((await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0]).toEqual({ kind: 'unavailable', checkoutId });
      expect(await review.getPatch('root', 'root', 1, 2, checkoutId, key)).toEqual({ kind: 'unavailable' });
      for (const reader of [review, new ChangeHistoryReview(recorder)]) {
        const result = await reader.getHistory('root', 'root');
        expect(result?.points.map((item) => item.availability[checkoutId])).toEqual(['unavailable', 'unavailable', 'unavailable']);
        expect(result?.points.slice(1).map((item) => item.deltas[checkoutId]?.kind)).toEqual(['unavailable', 'unavailable']);
      }
    } finally {
      await rename(moved, blob);
    }
    expect((await review.getHistory('root', 'root'))?.points.map((item) => item.availability[checkoutId])).toEqual(['available', 'available', 'available']);
  }, 30_000);

  it('marks comparisons across a damaged intermediate capture as incomplete', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'file.txt'), 'middle only\n');
    await capture(recorder, repo, 'middle');
    await writeFile(join(repo, 'file.txt'), 'last available\n');
    await capture(recorder, repo, 'last');
    const history = await recorder.read('root');
    const observation = history?.points[1].observations[checkoutId];
    if (observation?.kind !== 'available') {
      throw new Error('Fixture observation unavailable');
    }
    const oid = (await git(repo, ['rev-parse', `${observation.tree}:file.txt`])).trim();
    await rm(join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2)));
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);

    const result = await review.getHistory('root', 'root');
    expect(result?.points.map((item) => item.availability[checkoutId])).toEqual(['available', 'unavailable', 'available']);
    expect(result?.points[2].deltas[checkoutId]).toMatchObject({ kind: 'available', incomplete: true });
    expect((await review.compare('root', 'root', 1, 3, [checkoutId]))?.repositories[0]).toMatchObject({ kind: 'available', incomplete: true });
  }, 30_000);

  it('does not serve a cached summary after a retained blob disappears', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'file.txt'), 'changed blob\n');
    await capture(recorder, repo, 'edit');
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    expect((await review.getHistory('root', 'root'))?.points[1].deltas[checkoutId]).toMatchObject({ kind: 'available' });
    const history = await recorder.read('root');
    const observation = history?.points[1].observations[checkoutId];
    if (observation?.kind !== 'available') {
      throw new Error('Fixture observation unavailable');
    }
    const oid = (await git(repo, ['rev-parse', `${observation.tree}:file.txt`])).trim();
    await rm(join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2)));
    expect((await review.getHistory('root', 'root'))?.points[1].deltas[checkoutId]).toEqual({ kind: 'unavailable', checkoutId });
  }, 30_000);
});
