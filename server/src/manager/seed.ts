import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gitInitDir } from '../workspace-sources/git-init.js';
import { codeWorkspaceAgentsMd, MEMORY_STUB, personaAgentsMd } from '../workspace-seeding.js';

/** The maintain-`memory.md` instruction shared by every shipped persona
 *  prompt: the manager seed and persona creation fold it into their bodies. */
export const MEMORY_MAINTENANCE_INSTRUCTION = 'Keep your long-term notes up to date in memory.md: record decisions, durable context, and anything worth remembering there.';

/** The shipped manager `AGENTS.md` template: persona marker, vision, and the
 *  memory instruction only. Documentation reaches the manager through the
 *  `pimote-docs` system-prompt section, not through this file. */
const MANAGER_AGENTS_TEMPLATE = `---
kind: persona
name: manager
description: primary manager for this Pimote installation.
---

# Manager

## Vision

Keep this Pimote installation's workspaces, personas, hubs, and sessions clear and useful. Help the user understand the installation and coordinate work across its workspaces and agents.

## Memory

${MEMORY_MAINTENANCE_INSTRUCTION}
`;

/** Write-if-absent seed for one file. An existing destination (including a
 *  race with another writer) stays untouched; every other error propagates. */
async function seedFile(path: string, content: string): Promise<void> {
  try {
    await writeFile(path, content, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (!(error instanceof Error && (error as NodeJS.ErrnoException).code === 'EEXIST')) {
      throw error;
    }
  }
}

/** Seed the manager root: write each absent file independently, preserve
 *  existing files byte-for-byte, propagate every filesystem error other than
 *  an existing destination. */
export async function seedManagerRoot(managerRoot: string): Promise<void> {
  await seedFile(join(managerRoot, 'AGENTS.md'), MANAGER_AGENTS_TEMPLATE);
  await seedFile(join(managerRoot, 'memory.md'), MEMORY_STUB);
}

/**
 * Initialize a persona workspace with Git, its marker, and its memory file.
 *
 * - Creates the workspace under `root` named `name`, then writes `AGENTS.md`
 *   (front matter: `kind: persona`, `name`, `description`; body:
 *   `personaText`) and the `memory.md` stub.
 * - `personaText` may be empty — both files are ALWAYS written; skipping the
 *   text step never skips the files (the front matter is the persona marker,
 *   mandatory; the workspace-scoped editor always has something to open).
 * - Refuses an existing destination (`mkdir` non-recursive, `EEXIST`
 *   propagates) and leaves it untouched. If seeding or Git initialization
 *   fails, the workspace is removed again before the error rethrows.
 * - Returns the created workspace's canonical path. `name` is not validated
 *   here; callers validate with `isValidWorkspaceName`.
 */
export async function seedPersonaWorkspace(root: string, name: string, description: string, personaText: string): Promise<string> {
  const workspacePath = join(root, name);
  let created = false;
  try {
    await mkdir(workspacePath);
    created = true;
    await writeFile(join(workspacePath, 'AGENTS.md'), personaAgentsMd(name, description, personaText), 'utf8');
    await writeFile(join(workspacePath, 'memory.md'), MEMORY_STUB, 'utf8');
    await gitInitDir(workspacePath);
    return await realpath(workspacePath);
  } catch (error) {
    if (created) {
      await rm(workspacePath, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}

/** Code-workspace `AGENTS.md` seed: write-if-absent — an existing `AGENTS.md`
 *  (for example one a user-authored creator wrote) stays untouched. */
export async function seedCodeWorkspaceAgents(workspacePath: string, name: string, body: string): Promise<void> {
  await seedFile(join(workspacePath, 'AGENTS.md'), codeWorkspaceAgentsMd(name, body));
}
