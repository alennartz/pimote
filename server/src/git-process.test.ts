import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRecorderGit, runRecorderGitPreview } from './git-process.js';

const execFileAsync = promisify(execFile);
let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'recorder-git-process-'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tempDir, { recursive: true, force: true });
});

async function git(cwd: string, args: Array<string>): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}

describe('isolated recorder Git', () => {
  it('ignores global attributes for historical comparisons and previews', async () => {
    const repo = join(tempDir, 'repo');
    const config = join(tempDir, 'config');
    await mkdir(repo);
    await mkdir(join(config, 'git'), { recursive: true });
    vi.stubEnv('HOME', tempDir);
    vi.stubEnv('XDG_CONFIG_HOME', config);
    vi.stubEnv('GIT_CONFIG_GLOBAL', devNull);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    await git(repo, ['init', '-q']);
    await git(repo, ['config', 'user.name', 'Fixture']);
    await git(repo, ['config', 'user.email', 'fixture@example.test']);
    await writeFile(join(repo, 'file.txt'), 'before\n');
    await git(repo, ['add', 'file.txt']);
    await git(repo, ['commit', '-qm', 'before']);
    const before = await git(repo, ['rev-parse', 'HEAD^{tree}']);
    await writeFile(join(repo, 'file.txt'), 'after\n');
    await git(repo, ['add', 'file.txt']);
    await git(repo, ['commit', '-qm', 'after']);
    const after = await git(repo, ['rev-parse', 'HEAD^{tree}']);
    const args = ['diff', '--numstat', '--no-ext-diff', '--no-textconv', before, after];
    const options = { isolateEnvironment: true };
    const expected = (await runRecorderGit(repo, args, options)).toString('utf8');
    expect(expected).toContain('1\t1\tfile.txt');

    await writeFile(join(config, 'git', 'attributes'), '*.txt -diff\n');
    expect(await git(repo, args)).toContain('-\t-\tfile.txt');
    expect((await runRecorderGit(repo, args, options)).toString('utf8')).toBe(expected);
    const preview = await runRecorderGitPreview(repo, args, options, 1024);
    expect(preview.output.toString('utf8')).toBe(expected);
    expect(preview.truncated).toBe(false);
  }, 30_000);
});
