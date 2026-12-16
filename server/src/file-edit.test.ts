import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readdir, readFile, symlink, lstat, stat, chmod } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { listInstructionVariants, resolveFilePath, readEditableFile, writeEditableFile } from './file-edit.js';

describe('resolveFilePath', () => {
  it('expands a bare ~ to homeDir', () => {
    expect(resolveFilePath('~', '/home/tester')).toBe(resolve('/home/tester'));
  });

  it('expands a leading ~/ against homeDir', () => {
    expect(resolveFilePath('~/.pi/agent/AGENTS.md', '/home/tester')).toBe(resolve('/home/tester/.pi/agent/AGENTS.md'));
  });

  it('keeps redundant slashes after the tilde relative to homeDir', () => {
    expect(resolveFilePath('~//notes.md', '/home/tester')).toBe(resolve('/home/tester/notes.md'));
  });

  it('expands a bare ~/ to homeDir', () => {
    expect(resolveFilePath('~/', '/home/tester')).toBe(resolve('/home/tester'));
  });

  it('does not expand ~user or other non-~//leading tildes', () => {
    expect(resolveFilePath('~other/x', '/home/tester')).toBe(resolve('~other/x'));
  });

  it('resolves absolute paths through normalization', () => {
    expect(resolveFilePath('/a/b/../c', '/home/tester')).toBe(resolve('/a/c'));
  });

  it('resolves relative paths against the cwd', () => {
    expect(resolveFilePath('some/relative.txt', '/home/tester')).toBe(resolve('some/relative.txt'));
  });

  it('throws on an empty path', () => {
    expect(() => resolveFilePath('', '/home/tester')).toThrow();
  });
});

describe('readEditableFile', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'file-edit-read-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('lists only workspace-root instruction variants, including ignored and symlinked files without a base file', async () => {
    await writeFile(join(tempDir, '.gitignore'), 'AGENTS.local.md\n');
    await writeFile(join(tempDir, 'AGENTS.local.md'), 'local');
    await writeFile(join(tempDir, 'AGENTS.team.dev.md'), 'team');
    await writeFile(join(tempDir, 'AGENTS.local.md.bak'), 'backup');
    await mkdir(join(tempDir, 'AGENTS.dir.md'));
    await writeFile(join(tempDir, 'AGENTS.dir.md', 'AGENTS.nested.md'), 'nested');
    await symlink('AGENTS.dir.md', join(tempDir, 'AGENTS.link-dir.md'));
    await symlink('AGENTS.local.md', join(tempDir, 'AGENTS.alias.md'));
    await writeFile(join(tempDir, 'instructions'), 'personal');
    await symlink('instructions', join(tempDir, 'AGENTS.personal.md'));
    expect(await listInstructionVariants(tempDir)).toEqual({ names: ['AGENTS.local.md', 'AGENTS.personal.md', 'AGENTS.team.dev.md'] });
    await symlink('AGENTS.local.md', join(tempDir, 'AGENTS.md'));
    expect(await listInstructionVariants(tempDir)).toEqual({ names: ['AGENTS.personal.md', 'AGENTS.team.dev.md'] });
  });

  it('reads an existing file as UTF-8', async () => {
    const filePath = join(tempDir, 'doc.md');
    await writeFile(filePath, '# hello\n', 'utf8');
    const result = await readEditableFile(filePath);
    expect(result).toEqual({ path: resolve(filePath), exists: true, content: '# hello\n' });
  });

  it('preserves a UTF-8 byte-order mark when a file is opened and saved', async () => {
    const path = join(tempDir, 'doc.md');
    const original = Buffer.from('\uFEFFhello\n');
    await writeFile(path, original);
    await writeEditableFile(path, (await readEditableFile(path)).content);
    expect(await readFile(path)).toEqual(original);
  });

  it('reports a missing file as exists: false with empty content', async () => {
    const filePath = join(tempDir, 'missing.md');
    const result = await readEditableFile(filePath);
    expect(result).toEqual({ path: resolve(filePath), exists: false, content: '' });
  });

  it('reports a missing file inside a missing directory as exists: false', async () => {
    const filePath = join(tempDir, 'nope', 'deeper', 'missing.md');
    const result = await readEditableFile(filePath);
    expect(result).toEqual({ path: resolve(filePath), exists: false, content: '' });
  });

  it('rejects on a directory', async () => {
    const dirPath = join(tempDir, 'a-dir');
    await mkdir(dirPath);
    await expect(readEditableFile(dirPath)).rejects.toThrow();
  });

  it('rejects binary content even when it is valid UTF-8', async () => {
    const path = join(tempDir, 'data.txt');
    await writeFile(path, 'header\0payload');
    await expect(readEditableFile(path)).rejects.toThrow(/binary/i);
  });

  it('rejects oversized files rather than returning partial content for editing', async () => {
    const path = join(tempDir, 'log');
    await writeFile(path, Buffer.alloc(4 * 1024 * 1024 + 1, 'a'));
    await expect(readEditableFile(path)).rejects.toThrow(/too large/i);
  });

  it('rejects on non-UTF-8 content', async () => {
    const filePath = join(tempDir, 'binary.md');
    await writeFile(filePath, Buffer.from([0xff, 0xfe, 0xfd]));
    await expect(readEditableFile(filePath)).rejects.toThrow();
  });

  it.skipIf(process.getuid?.() === 0)('rejects on an unreadable file', async () => {
    const filePath = join(tempDir, 'locked.md');
    await writeFile(filePath, 'secret', 'utf8');
    const { chmod } = await import('node:fs/promises');
    await chmod(filePath, 0o000);
    await expect(readEditableFile(filePath)).rejects.toThrow();
  });

  it('resolves ~ against the real home directory', async () => {
    const result = await readEditableFile('~/definitely-missing-pimote-test-file');
    expect(result).toEqual({ path: join(homedir(), 'definitely-missing-pimote-test-file'), exists: false, content: '' });
  });
});

describe('writeEditableFile', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'file-edit-write-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('creates missing parent directories and writes the file', async () => {
    const filePath = join(tempDir, 'a', 'b', 'AGENTS.md');
    const result = await writeEditableFile(filePath, '# instructions');
    expect(result).toEqual({ path: resolve(filePath) });
    expect(await readFile(filePath, 'utf8')).toBe('# instructions');
  });

  it('preserves the original if a draft would be too large to reopen', async () => {
    const path = join(tempDir, 'notes');
    await writeFile(path, 'original');
    await expect(writeEditableFile(path, 'é'.repeat(2 * 1024 * 1024 + 1))).rejects.toThrow(/too large/i);
    expect(await readFile(path, 'utf8')).toBe('original');
  });

  it('overwrites an existing file (last-write-wins)', async () => {
    const filePath = join(tempDir, 'doc.md');
    await writeFile(filePath, 'old', 'utf8');
    await writeEditableFile(filePath, 'new');
    expect(await readFile(filePath, 'utf8')).toBe('new');
  });

  it('saves a file with a long but valid basename', async () => {
    const path = join(tempDir, 'a'.repeat(240));
    await writeEditableFile(path, 'hello');
    expect(await readFile(path, 'utf8')).toBe('hello');
  });

  it('creates an empty file when content is empty', async () => {
    const filePath = join(tempDir, 'empty.md');
    await writeEditableFile(filePath, '');
    expect(await readFile(filePath, 'utf8')).toBe('');
  });

  it('leaves no temp files behind', async () => {
    const filePath = join(tempDir, 'doc.md');
    await writeEditableFile(filePath, 'content');
    expect(await readdir(tempDir)).toEqual(['doc.md']);
  });

  it('writes through a symlink, keeping the link and updating the real target', async () => {
    await mkdir(join(tempDir, 'dotfiles'));
    const realPath = join(tempDir, 'dotfiles', 'AGENTS.md');
    await writeFile(realPath, 'old', 'utf8');
    const linkPath = join(tempDir, 'AGENTS.md');
    await symlink(realPath, linkPath);

    await writeEditableFile(linkPath, 'new');

    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
    expect(await readFile(realPath, 'utf8')).toBe('new');
  });

  it('writes through a dangling symlink instead of replacing it', async () => {
    await mkdir(join(tempDir, 'dotfiles'));
    const realPath = join(tempDir, 'dotfiles', 'AGENTS.md');
    const linkPath = join(tempDir, 'AGENTS.md');
    await symlink(realPath, linkPath);

    await writeEditableFile(linkPath, 'new');

    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
    expect(await readFile(realPath, 'utf8')).toBe('new');
  });

  it('writes through a dangling symlink with a relative target in a chain', async () => {
    await mkdir(join(tempDir, 'dotfiles'));
    await mkdir(join(tempDir, 'links'));
    // Both links are relative and dangle: the real target is never created first.
    await symlink(join('..', 'dotfiles', 'AGENTS.md'), join(tempDir, 'links', 'mid'));
    const linkPath = join(tempDir, 'AGENTS.md');
    await symlink(join('links', 'mid'), linkPath);

    await writeEditableFile(linkPath, 'new');

    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
    expect((await lstat(join(tempDir, 'links', 'mid'))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(tempDir, 'dotfiles', 'AGENTS.md'), 'utf8')).toBe('new');
  });

  it('resolves a dangling link relative to its real parent, not its alias', async () => {
    const realDir = join(tempDir, 'nested', 'real');
    const alias = join(tempDir, 'alias');
    await mkdir(realDir, { recursive: true });
    await symlink(realDir, alias);
    await symlink('../AGENTS.md', join(realDir, 'instructions'));
    const path = join(alias, 'instructions');

    await writeEditableFile(path, 'new');

    expect(await readFile(path, 'utf8')).toBe('new');
    expect(await readFile(join(tempDir, 'nested', 'AGENTS.md'), 'utf8')).toBe('new');
  });

  it('preserves the existing file mode', async () => {
    const filePath = join(tempDir, 'config.json');
    await writeFile(filePath, '{}', 'utf8');
    await chmod(filePath, 0o600);

    await writeEditableFile(filePath, '{"a":1}');

    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    expect(await readFile(filePath, 'utf8')).toBe('{"a":1}');
  });

  it('leaves no temp files behind when the write fails', async () => {
    const dirPath = join(tempDir, 'a-dir');
    await mkdir(dirPath);
    await expect(writeEditableFile(dirPath, 'content')).rejects.toThrow();
    expect(await readdir(tempDir)).toEqual(['a-dir']);
    expect(await readdir(dirPath)).toEqual([]);
  });
});
