import { constants } from 'node:fs';
import { lstat, mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Legacy worktree team disband checks this exact stub before deleting it. */
export const MEMORY_STUB = '# Memory\n\nDurable notes for this persona. Update this file as you learn.\n';

async function seedFile(path: string, content: string): Promise<void> {
  try {
    await writeFile(path, content, { flag: 'wx' });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST') || !(await lstat(path)).isFile()) {
      throw error;
    }
  }
}

/** A Manager root may already contain user edits. Publish the marker last. */
export async function seedAgentFiles(root: string, name: string, description: string, soul: string): Promise<void> {
  const settings = join(root, '.pimote');
  await mkdir(settings, { recursive: true });
  if (!(await lstat(settings)).isDirectory()) {
    throw new Error(`Expected a directory: ${settings}`);
  }
  const ignore = await open(join(root, '.gitignore'), constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW);
  try {
    const rule = '/.pimote/agent/';
    const content = await ignore.readFile('utf8');
    if (!content.split(/\r?\n/).includes(rule)) {
      await ignore.appendFile(`${content && !content.endsWith('\n') ? '\n' : ''}${rule}\n`);
    }
  } finally {
    await ignore.close();
  }
  await seedFile(join(settings, 'agent.json'), `${JSON.stringify({ name, description }, null, 2)}\n`);
  await seedFile(join(root, 'SOUL.md'), soul);
}

export function codeWorkspaceAgentsMd(name: string, body: string): string {
  const trimmed = body.trim();
  return `# ${name}\n${trimmed ? `\n${trimmed}\n` : ''}`;
}
