import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { HubSourceEntry } from '@pimote/sdk/workspaces';
import { checkHubMemberName, commitInitialHub, HUB_MARKER_FILE, memberIgnoreLine } from '../hub-manifest.js';
import { seedAgentFiles } from '../workspace-seeding.js';
import { gitInitDir } from './git-init.js';

export { hasWorktreeMarker, HUB_MARKER_FILE, memberIgnoreLine } from '../hub-manifest.js';

/** Exclusively create the hub directory: the layout is only ever built into
 *  a directory this call created, and a failed build removes it again. Both
 *  entry paths get the same guarantees this way — a retry (e.g. after a
 *  failed `git init`) rebuilds fully instead of inheriting a half-built hub
 *  that open-time materialization would then leave git-less forever. */
async function createHubDirectory(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  try {
    await mkdir(path);
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Directory already exists: ${path}`, { cause: error });
    }
    throw error;
  }
}

/** The worktree hub's .gitignore content: the mode marker plus every member
 *  basename, so the hub repository ignores its own layout. One root-anchored
 *  literal pattern per line. */
export function worktreeHubIgnore(memberNames: Array<string>): string {
  return [HUB_MARKER_FILE, ...memberNames].map((name) => `${memberIgnoreLine(name)}\n`).join('');
}

/**
 * The hub workspace layout, owned by pimote: one absolute symlink
 * per member, a generated AGENTS.md declaring the sub-project convention
 * (each member is an independent git repo whose own AGENTS.md takes
 * precedence), plus `git init` and a .gitignore for the member links — the
 * hub is a self-describing git repo whose members surface as shortcuts.
 * Both `WorkspaceRegistry.createHub` and the open-time
 * materialization of source-listed hubs render this same layout through this
 * function — user sources never replicate it by hand. Callers that own a
 * different AGENTS.md layout (registry `createHub`) pass it as `agentsMd`.
 */
export async function materializeHubWorkspace(
  entry: HubSourceEntry,
  agentsMd: string = agentsMarkdown(entry.name, entry.memberPaths),
  team?: { description: string; soul: string },
): Promise<string> {
  await createHubDirectory(entry.path);
  try {
    for (const memberPath of entry.memberPaths) {
      checkHubMemberName(basename(memberPath));
      // Dangling symlinks are fine: members may themselves be listed-but-not-yet-
      // created. The link is by path and self-heals when the member materializes.
      await symlink(memberPath, join(entry.path, basename(memberPath)));
    }
    await writeFile(join(entry.path, 'AGENTS.md'), agentsMd, { flag: 'wx' });
    await writeFile(join(entry.path, '.gitignore'), memberIgnore(entry.memberPaths), { flag: 'wx' });
    await gitInitDir(entry.path);
    if (team) {
      await seedAgentFiles(entry.path, entry.name, team.description, team.soul);
    } else {
      await commitInitialHub(entry.path, entry.memberPaths);
    }
    return await realpath(entry.path);
  } catch (error) {
    await rm(entry.path, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** The hub's .gitignore: one root-anchored literal pattern per member symlink
 *  basename, so the links stay untracked. */
function memberIgnore(memberPaths: Array<string>): string {
  return memberPaths.map((memberPath) => `${memberIgnoreLine(basename(memberPath))}\n`).join('');
}

/** The generated hub AGENTS.md: members plus the sub-project convention. */
export function agentsMarkdown(hubName: string, memberPaths: Array<string>): string {
  const members = memberPaths.map((memberPath) => `- ${basename(memberPath)}/`).join('\n');
  return [
    `# ${hubName}`,
    '',
    'The following member workspaces are available in this hub:',
    '',
    members,
    '',
    '## Convention',
    '',
    'For members with SOUL.md, use the Agent’s persistent Pimote conversation, not a sub-agent.',
    'Each code member is an independent git repository with its own AGENTS.md. When working',
    'inside a member directory, that repository is a sub-project: its AGENTS.md takes precedence',
    "over this file, and keep each repository's work inside its own directory.",
    '',
  ].join('\n');
}
