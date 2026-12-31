import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRecorderGit, runRecorderGitPreview } from '../git-process.js';
import { HistoryLog } from './log.js';
import { ConversationChangeRecorder } from './recorder.js';

vi.mock(import('../git-process.js'), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, runRecorderGit: vi.fn(original.runRecorderGit), runRecorderGitPreview: vi.fn(original.runRecorderGitPreview) };
});

const execFileAsync = promisify(execFile);
let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'conversation-history-review-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function git(cwd: string, args: Array<string>): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout;
}

async function fixture(name = 'repo'): Promise<{ repo: string; recorder: ConversationChangeRecorder; checkoutId: string }> {
  const repo = join(tempDir, name);
  await mkdir(repo);
  await git(repo, ['-c', 'init.defaultBranch=main', 'init']);
  await git(repo, ['config', 'user.name', 'Fixture']);
  await git(repo, ['config', 'user.email', 'fixture@example.test']);
  await writeFile(join(repo, 'file.txt'), 'committed\n');
  await git(repo, ['add', '--', 'file.txt']);
  await git(repo, ['commit', '-m', 'initial']);
  await writeFile(join(repo, 'file.txt'), 'before\nkeep\n');
  const recorder = new ConversationChangeRecorder({
    stateDir: join(tempDir, 'state'),
    workspaces: { readHistoryWorkspace: async () => ({ kind: 'none' }) },
    conversationRecords: { listConversationRecords: async () => [] },
  });
  await recorder.ensureBaseline('root', repo);
  const history = await recorder.read('root');
  if (!history) {
    throw new Error('No fixture history');
  }
  return { repo, recorder, checkoutId: history.scope[0].id };
}

async function capture(recorder: ConversationChangeRecorder, repo: string, entry: string): Promise<void> {
  await recorder.capture('root', { conversationId: 'root', messageEntryId: entry }, { cwd: repo });
}

async function truncateLooseObject(repo: string, oid: string): Promise<{ path: string; original: Buffer }> {
  const path = join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
  const original = await readFile(path);
  await rm(path);
  await writeFile(path, original.subarray(0, Math.floor(original.length / 2)));
  return { path, original };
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
    expect(history?.points.map((point) => point.deltas[checkoutId]?.kind)).toEqual([undefined, 'available', 'available']);
    expect(history?.points[2].deltas[checkoutId]).toMatchObject({ summary: { files: 1 } });
    expect(history?.points[0].anchor).toBe('none');
    expect(history?.points[1].anchor).toBe('unresolved');
    expect(JSON.stringify(history)).not.toContain(repo);

    await writeFile(join(repo, 'file.txt'), 'later working tree\n');
    expect(await review.compare('root', 'root', 1, 2, [checkoutId])).toEqual(forward);
    expect((await review.compare('root', 'root', 1, 3, [checkoutId]))?.repositories[0]).toMatchObject({ summary: { files: 0 } });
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

  it('opens a selected patch without another unrestricted comparison, and resolves the same key on a cold read', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'file.txt'), 'selected edit\n');
    await writeFile(join(repo, 'other.txt'), 'unrelated edit\n');
    await capture(recorder, repo, 'edit');
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const comparison = (await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0];
    if (comparison?.kind !== 'available') {
      throw new Error('Comparison unavailable');
    }
    const key = comparison.files.find((file) => file.path === 'file.txt')!.key;
    const trees = (await recorder.read('root'))!.points.flatMap(({ observations }) => {
      const observation = observations[checkoutId];
      return observation.kind === 'available' ? [observation.tree] : [];
    });
    const run = vi.mocked(runRecorderGit);
    const preview = vi.mocked(runRecorderGitPreview);
    run.mockClear();
    preview.mockClear();
    const patch = await review.getPatch('root', 'root', 1, 2, checkoutId, key);
    expect(patch).toMatchObject({ kind: 'text', patch: expect.stringContaining('+selected edit') });
    const commands = [...run.mock.calls, ...preview.mock.calls].map(([, args]) => args);
    expect(commands.filter((args) => (args.includes('diff-tree') || args.includes('diff')) && trees.every((tree) => args.includes(tree)) && !args.includes('--'))).toEqual([]);
    expect(await new ChangeHistoryReview(recorder).getPatch('root', 'root', 1, 2, checkoutId, key)).toEqual(patch);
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

    await rm(join(repo, 'module'), { recursive: true });
    await capture(recorder, repo, 'removed-module');
    for (const [from, to] of [
      [1, 3],
      [3, 1],
    ]) {
      expect((await review.compare('root', 'root', from, to, [checkoutId]))?.repositories[0]).toMatchObject({ kind: 'available', incomplete: false });
    }
  }, 30_000);

  it('combines omitted metadata with captured files without inventing deletions or equality', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    const size = 10 * 1024 * 1024 + 1;
    await writeFile(join(repo, 'file.txt'), Buffer.alloc(size, 97));
    await capture(recorder, repo, 'omitted');
    await writeFile(join(repo, 'companion.txt'), 'captured text\n');
    await capture(recorder, repo, 'companion');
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
    expect(stable?.repositories[0]).toMatchObject({ files: [{ path: 'companion.txt', status: 'added' }], summary: { files: 1, unknownContents: true } });
    const metadata = await review.compare('root', 'root', 3, 4, [checkoutId]);
    expect(metadata?.repositories[0]).toMatchObject({ files: [{ status: 'modified', content: 'omitted', beforeSize: size, afterSize: size, added: null, removed: null }] });
    const history = await review.getHistory('root', 'root');
    expect(history?.points[2].deltas[checkoutId]).toMatchObject({ summary: { files: 1, unknownContents: true } });
    expect(history?.points[3].deltas[checkoutId]).toMatchObject({ summary: { files: 1 } });
  }, 30_000);

  it('distinguishes omitted and captured files even when both comparisons span the same trees', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'large.txt'), 'captured text\n');
    await capture(recorder, repo, 'added');
    await writeFile(join(repo, 'large.txt'), Buffer.alloc(10 * 1024 * 1024 + 1, 97));
    await capture(recorder, repo, 'omitted');
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const comparison = (await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0];
    if (comparison?.kind !== 'available') {
      throw new Error('Comparison unavailable');
    }
    const key = comparison.files.find((file) => file.path === 'large.txt')!.key;
    expect(await review.getPatch('root', 'root', 1, 2, checkoutId, key)).toMatchObject({ kind: 'text', patch: expect.stringContaining('+captured text') });
    expect(await review.getPatch('root', 'root', 3, 2, checkoutId, key)).toEqual({ kind: 'omitted' });
  }, 30_000);

  it('reads a previously persisted failed capture as an unavailable endpoint and gap', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'file.txt'), 'first\n');
    await capture(recorder, repo, 'first');
    await new HistoryLog(join(tempDir, 'state')).appendPoint('root', 'root', {
      id: 3,
      timestamp: '2026-01-01T00:00:00.000Z',
      source: { conversationId: 'root', messageEntryId: 'gap' },
      observations: { [checkoutId]: { kind: 'unavailable' } },
    });
    await writeFile(join(repo, 'file.txt'), 'second\n');
    await capture(recorder, repo, 'second');

    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const history = await review.getHistory('root', 'root');
    expect(history?.points.map((point) => point.availability[checkoutId])).toEqual(['available', 'available', 'unavailable', 'available']);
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
    await recorder.ensureChildBaseline('root', { conversationId: 'child', cwd: outside }, { cwd: repo });
    await writeFile(join(outside, 'child.txt'), 'child edit\n');
    await recorder.capture('root', { conversationId: 'child', cwd: outside, messageEntryId: 'child-edit' }, { cwd: repo });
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
    await writeFile(join(repo, 'another.txt'), 'changed again\n');
    await capture(recorder, repo, 'another-edit');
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
      for (const reader of [review, new ChangeHistoryReview(recorder)]) {
        expect(await reader.getPatch('root', 'root', 1, 2, checkoutId, key)).toEqual({ kind: 'unavailable' });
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

  it('marks a range incomplete when an intermediate subtree is missing', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await mkdir(join(repo, 'nested'));
    await writeFile(join(repo, 'nested', 'file.txt'), 'intermediate subtree\n');
    await capture(recorder, repo, 'with-subtree');
    await rm(join(repo, 'nested'), { recursive: true });
    await writeFile(join(repo, 'file.txt'), 'last available\n');
    await capture(recorder, repo, 'without-subtree');
    const history = await recorder.read('root');
    const observation = history?.points[1].observations[checkoutId];
    if (observation?.kind !== 'available') {
      throw new Error('Fixture observation unavailable');
    }
    const oid = (await git(repo, ['rev-parse', `${observation.tree}:nested`])).trim();
    await rm(join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2)));
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const result = await review.getHistory('root', 'root');
    expect(result?.points.map((item) => item.availability[checkoutId])).toEqual(['available', 'unavailable', 'available']);
    for (const [from, to] of [
      [1, 3],
      [3, 1],
    ]) {
      expect((await review.compare('root', 'root', from, to, [checkoutId]))?.repositories[0]).toMatchObject({ kind: 'available', incomplete: true });
    }
  }, 30_000);

  it('reads and verifies SHA-256 retained trees', async ({ skip }) => {
    const repo = join(tempDir, 'sha256-repo');
    await mkdir(repo);
    try {
      await git(repo, ['init', '-q', '--object-format=sha256']);
    } catch {
      skip();
      return;
    }
    await writeFile(join(repo, 'file.txt'), 'before\n');
    const recorder = new ConversationChangeRecorder({
      stateDir: join(tempDir, 'state'),
      workspaces: { readHistoryWorkspace: async () => ({ kind: 'none' }) },
      conversationRecords: { listConversationRecords: async () => [] },
    });
    await recorder.ensureBaseline('root', repo);
    await writeFile(join(repo, 'file.txt'), Array.from({ length: 256 }, (_, index) => `after line ${index}\n`).join(''));
    await capture(recorder, repo, 'edit');
    const history = await recorder.read('root');
    const checkoutId = history!.scope[0].id;
    const observation = history!.points[1].observations[checkoutId];
    if (observation?.kind !== 'available') {
      throw new Error('Fixture observation unavailable');
    }
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const comparison = (await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0];
    expect(comparison?.kind).toBe('available');
    if (comparison?.kind !== 'available') {
      throw new Error('Comparison unavailable');
    }
    const key = comparison.files[0].key;
    expect(await review.getPatch('root', 'root', 1, 2, checkoutId, key)).toMatchObject({ kind: 'text', patch: expect.stringContaining('+after line') });
    const oid = (await git(repo, ['rev-parse', `${observation.tree}:file.txt`])).trim();
    expect(oid).toHaveLength(64);
    await truncateLooseObject(repo, oid);
    expect((await git(repo, ['cat-file', '-t', oid])).trim()).toBe('blob');
    expect((await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0]).toEqual({ kind: 'unavailable', checkoutId });
    expect(await review.getPatch('root', 'root', 1, 2, checkoutId, key)).toEqual({ kind: 'unavailable' });
  }, 30_000);

  it('reports an unreadable shared blob consistently across history, comparison, and patch reads', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    const shared = Array.from({ length: 2048 }, (_, index) => `shared line ${index}\n`).join('');
    await writeFile(join(repo, 'shared.txt'), shared);
    await capture(recorder, repo, 'shared');
    await writeFile(join(repo, 'file.txt'), 'changed independently\n');
    await capture(recorder, repo, 'changed');
    await rm(join(repo, 'shared.txt'));
    await capture(recorder, repo, 'removed-shared');

    const { ChangeHistoryReview } = await import('./review.js');
    const warm = new ChangeHistoryReview(recorder);
    const before = await warm.getHistory('root', 'root');
    expect(before?.points.map((item) => item.availability[checkoutId])).toEqual(['available', 'available', 'available', 'available']);
    const comparison = (await warm.compare('root', 'root', 2, 3, [checkoutId]))?.repositories[0];
    if (comparison?.kind !== 'available') {
      throw new Error('Comparison unavailable');
    }
    const key = comparison.files.find((file) => file.path === 'file.txt')!.key;
    const history = await recorder.read('root');
    const observation = history?.points[1].observations[checkoutId];
    if (observation?.kind !== 'available') {
      throw new Error('Fixture observation unavailable');
    }
    const oid = (await git(repo, ['rev-parse', `${observation.tree}:shared.txt`])).trim();
    const blob = await truncateLooseObject(repo, oid);
    try {
      expect((await git(repo, ['cat-file', '-t', oid])).trim()).toBe('blob');
      await expect(git(repo, ['cat-file', 'blob', oid])).rejects.toThrow();

      for (const reader of [warm, new ChangeHistoryReview(recorder)]) {
        const result = await reader.getHistory('root', 'root');
        expect(result?.points.map((item) => item.availability[checkoutId])).toEqual(['available', 'unavailable', 'unavailable', 'available']);
        expect(result?.points[1].deltas[checkoutId]).toEqual({ kind: 'unavailable', checkoutId });
        expect(result?.points[2].deltas[checkoutId]).toEqual({ kind: 'unavailable', checkoutId });
        expect(result?.points[3].deltas[checkoutId]).toMatchObject({ kind: 'available', incomplete: true });
        expect((await reader.compare('root', 'root', 2, 3, [checkoutId]))?.repositories[0]).toEqual({ kind: 'unavailable', checkoutId });
        expect(await reader.getPatch('root', 'root', 2, 3, checkoutId, key)).toEqual({ kind: 'unavailable' });
        for (const [from, to] of [
          [1, 4],
          [4, 1],
        ]) {
          expect((await reader.compare('root', 'root', from, to, [checkoutId]))?.repositories[0]).toMatchObject({ kind: 'available', incomplete: true });
        }
      }
    } finally {
      await rm(blob.path);
      await writeFile(blob.path, blob.original);
    }
    expect((await warm.getHistory('root', 'root'))?.points.map((item) => item.availability[checkoutId])).toEqual(['available', 'available', 'available', 'available']);
    expect((await warm.compare('root', 'root', 2, 3, [checkoutId]))?.repositories[0]).toMatchObject({ kind: 'available' });
    expect(await warm.getPatch('root', 'root', 2, 3, checkoutId, key)).toMatchObject({ kind: 'text', patch: expect.stringContaining('+changed independently') });
  }, 30_000);

  it('reports an unreadable packed blob after a cached history read', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'large.txt'), Array.from({ length: 5000 }, (_, index) => `packed content line ${index}\n`).join(''));
    await capture(recorder, repo, 'added');
    const history = await recorder.read('root');
    const observation = history?.points[1].observations[checkoutId];
    if (observation?.kind !== 'available') {
      throw new Error('Fixture observation unavailable');
    }
    const oid = (await git(repo, ['rev-parse', `${observation.tree}:large.txt`])).trim();
    await git(repo, ['add', '--', 'large.txt']);
    const refs = await git(repo, ['for-each-ref', '--format=%(refname) %(objectname)']);
    const index = await git(repo, ['ls-files', '--stage', '-z']);
    const status = await git(repo, ['status', '--porcelain=v1', '-z']);
    expect(refs.split('\n').some((ref) => ref.endsWith(` ${observation.tree}`))).toBe(true);
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    expect((await review.getHistory('root', 'root'))?.points[1].availability[checkoutId]).toBe('available');
    const comparison = (await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0];
    if (comparison?.kind !== 'available') {
      throw new Error('Comparison unavailable');
    }
    const key = comparison.files.find((file) => file.path === 'large.txt')!.key;
    expect(await review.getPatch('root', 'root', 1, 2, checkoutId, key)).toMatchObject({ kind: 'text' });
    expect(await git(repo, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(refs);
    expect(await git(repo, ['ls-files', '--stage', '-z'])).toBe(index);
    expect(await git(repo, ['status', '--porcelain=v1', '-z'])).toBe(status);

    await git(repo, ['repack', '-a', '-d']);
    await git(repo, ['prune-packed']);
    const packDir = join(repo, '.git', 'objects', 'pack');
    const indexes = (await readdir(packDir)).filter((name) => name.endsWith('.idx'));
    let packed: { path: string; offset: number } | undefined;
    for (const index of indexes) {
      const entries = (await git(repo, ['verify-pack', '-v', join(packDir, index)])).split('\n');
      const entry = entries.find((line) => line.startsWith(`${oid} blob `));
      if (entry) {
        const fields = entry.trim().split(/\s+/);
        packed = { path: join(packDir, index.replace(/\.idx$/, '.pack')), offset: Number(fields[4]) + Math.floor(Number(fields[3]) / 2) };
        break;
      }
    }
    if (!packed) {
      throw new Error('Fixture blob not packed');
    }
    const bytes = await readFile(packed.path);
    bytes[packed.offset] ^= 0xff;
    await chmod(packed.path, 0o600);
    await writeFile(packed.path, bytes);
    expect((await git(repo, ['cat-file', '-t', oid])).trim()).toBe('blob');
    await expect(git(repo, ['cat-file', 'blob', oid])).rejects.toThrow();
    for (const reader of [review, new ChangeHistoryReview(recorder)]) {
      expect((await reader.getHistory('root', 'root'))?.points[1].availability[checkoutId]).toBe('unavailable');
      expect((await reader.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0]).toEqual({ kind: 'unavailable', checkoutId });
      expect(await reader.getPatch('root', 'root', 1, 2, checkoutId, key)).toEqual({ kind: 'unavailable' });
    }
  }, 30_000);

  it('batches a range of distinct trees while identifying damaged intermediate captures', async () => {
    const { repo, recorder, checkoutId } = await fixture();
    await writeFile(join(repo, 'shared.txt'), 'unchanged across the range\n');
    for (let point = 2; point <= 19; point++) {
      await writeFile(join(repo, 'file.txt'), Array.from({ length: 256 }, (_, line) => `point ${point}, line ${line}\n`).join(''));
      await capture(recorder, repo, `point-${point}`);
    }
    const { ChangeHistoryReview } = await import('./review.js');
    const review = new ChangeHistoryReview(recorder);
    const run = vi.mocked(runRecorderGit);
    const preview = vi.mocked(runRecorderGitPreview);
    run.mockClear();
    preview.mockClear();
    try {
      expect((await review.compare('root', 'root', 1, 2, [checkoutId]))?.repositories[0]).toMatchObject({ kind: 'available', incomplete: false });
      const shortCalls = run.mock.calls.length + preview.mock.calls.length;
      expect((await review.compare('root', 'root', 1, 19, [checkoutId]))?.repositories[0]).toMatchObject({ kind: 'available', incomplete: false });
      const rangeCalls = run.mock.calls.length + preview.mock.calls.length - shortCalls;
      expect(rangeCalls).toBeLessThanOrEqual(shortCalls + 8);
    } finally {
      run.mockClear();
      preview.mockClear();
    }

    const history = await recorder.read('root');
    for (const point of [5, 14]) {
      const observation = history?.points[point - 1].observations[checkoutId];
      if (observation?.kind !== 'available') {
        throw new Error('Fixture observation unavailable');
      }
      const oid = (await git(repo, ['rev-parse', `${observation.tree}:file.txt`])).trim();
      await truncateLooseObject(repo, oid);
      expect((await git(repo, ['cat-file', '-t', oid])).trim()).toBe('blob');
      await expect(git(repo, ['cat-file', 'blob', oid])).rejects.toThrow();
    }
    const result = await review.getHistory('root', 'root');
    expect(result?.points.map((item) => item.availability[checkoutId])).toEqual(
      Array.from({ length: 19 }, (_, index) => (index === 4 || index === 13 ? 'unavailable' : 'available')),
    );
    expect(result?.points[5].deltas[checkoutId]).toMatchObject({ kind: 'available', incomplete: true });
    expect(result?.points[14].deltas[checkoutId]).toMatchObject({ kind: 'available', incomplete: true });
    for (const [from, to] of [
      [1, 19],
      [19, 1],
    ]) {
      expect((await review.compare('root', 'root', from, to, [checkoutId]))?.repositories[0]).toMatchObject({ kind: 'available', incomplete: true });
    }
    expect((await review.compare('root', 'root', 6, 13, [checkoutId]))?.repositories[0]).toMatchObject({ kind: 'available', incomplete: false });
  }, 60_000);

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
