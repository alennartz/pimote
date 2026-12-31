import { execFile } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** Reproduce the files left by older Pimote versions, independently of today's primary hub format. */
export async function seedLegacyWorktreeHub(path: string, repos: Array<string>, linkedMembers: Array<string> = []): Promise<void> {
  await mkdir(path);
  await exec('git', ['init', '-b', 'main'], { cwd: path });
  await exec('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'], { cwd: path });
  await writeFile(join(path, '.pimote-hub.json'), '{"memberRepresentation":"worktree"}\n');
  const agents = [
    `# ${basename(path)}`,
    '',
    'A hub is a workspace composed of its members. Code members are nested detached Git worktrees; persona members are symlinks:',
    '',
    '<!-- pimote:members (managed block) -->',
    ...repos.map((repo) => `- ${basename(repo)} (code): read nested AGENTS.md for context.`),
    ...linkedMembers.map((member) => `- ${basename(member)} (persona): always spin a sub-agent in this workspace to interact with it.`),
    '<!-- /pimote:members -->',
    '',
  ].join('\n');
  const ignore = ['.pimote-hub.json', ...repos, ...linkedMembers].map((member) => `/${basename(member)}\n`).join('');
  await writeFile(join(path, 'AGENTS.md'), agents);
  await writeFile(join(path, '.gitignore'), ignore);
  await mkdir(join(path, '.git', 'info'), { recursive: true });
  await writeFile(join(path, '.git', 'info', 'pimote-generated-baseline.json'), JSON.stringify({ 'AGENTS.md': agents, '.gitignore': ignore }));
  for (const repo of repos) {
    await exec('git', ['worktree', 'add', '--detach', join(path, basename(repo)), 'HEAD'], { cwd: repo });
  }
  for (const member of linkedMembers) {
    await symlink(member, join(path, basename(member)));
  }
}
