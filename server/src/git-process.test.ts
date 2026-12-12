import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWorkspaceGit, runRecorderGit, runRecorderGitPreview } from './git-process.js';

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

describe('workspace Git path output', () => {
  it.skipIf(process.platform === 'win32')(
    'preserves a leading byte-order mark and rejects invalid UTF-8 in NUL-delimited paths',
    async () => {
      const repo = join(tempDir, 'repo');
      await mkdir(repo);
      await git(repo, ['init', '-q']);
      await writeFile(join(repo, '\ufeffname'), 'valid');
      await git(repo, ['add', '--', '\ufeffname']);
      expect(await runWorkspaceGit(repo, ['ls-files', '-z'])).toBe('\ufeffname\0');

      const invalid = Buffer.concat([Buffer.from(`${repo}/`), Buffer.from([0xff])]);
      await writeFile(invalid, 'invalid');
      await git(repo, ['add', '--all']);
      await expect(runWorkspaceGit(repo, ['ls-files', '-z'])).rejects.toThrow();
    },
    30_000,
  );
});

describe('isolated recorder Git', () => {
  it.skipIf(process.platform === 'win32')(
    'does not run the configured filesystem monitor for recorder index commands',
    async () => {
      const repo = join(tempDir, 'repo');
      const indexFile = join(tempDir, 'private-index');
      const marker = join(tempDir, 'fsmonitor-ran');
      const hook = join(tempDir, 'fsmonitor');
      await mkdir(repo);
      await git(repo, ['init', '-q']);
      await git(repo, ['config', 'user.name', 'Fixture']);
      await git(repo, ['config', 'user.email', 'fixture@example.test']);
      await writeFile(join(repo, 'file'), 'content\n');
      await git(repo, ['add', 'file']);
      await git(repo, ['commit', '-qm', 'initial']);
      await runRecorderGit(repo, ['read-tree', 'HEAD'], { indexFile });
      await writeFile(hook, `#!/bin/sh\nprintf fired >> '${marker}'\nprintf 'token\\0'\n`);
      await chmod(hook, 0o755);
      await git(repo, ['config', 'core.fsmonitor', hook]);
      await git(repo, ['config', 'core.fsmonitorHookVersion', '2']);

      await runRecorderGit(repo, ['update-index', '--refresh'], { indexFile, disableHooks: true });
      expect(await readFile(marker, 'utf8').catch(() => null)).toBeNull();
      expect(await git(repo, ['config', '--get', 'core.fsmonitor'])).toBe(hook);
      await git(repo, ['status', '--porcelain']);
      expect(await readFile(marker, 'utf8')).toContain('fired');
    },
    30_000,
  );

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
