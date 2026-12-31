import { realpath } from 'node:fs/promises';
import { createBuiltinCreator } from './workspace-sources/builtin.js';
import { seedCodeWorkspaceAgents } from './manager/seed.js';

/**
 * Code-workspace creation routing shared by the ws-handler `create_workspace`
 * command and the manager's `pimote_create_workspace` tool (DR-062).
 *
 * Pimote core owns code-workspace creation. The built-in creator makes the
 * directory and initializes git. This boundary resolves the created path to
 * its canonical identity and seeds the new workspace's AGENTS.md.
 *
 * The seed is best-effort after a successful creation: the creator owns
 * workspace existence and may write its own AGENTS.md — a seed failure must not
 * report an already-created workspace as failed. Discovery invalidation and the
 * `workspaces_changed` broadcast stay the caller's contract (each surface pairs
 * them the way its command twin does).
 */
export async function createCodeWorkspace(root: string, name: string, body?: string): Promise<{ workspacePath: string }> {
  const created = await createBuiltinCreator().create({ root, name });
  // Resolve the lexical path before any seed, broadcast, or conversation open so
  // every downstream workspace identity matches traversal's canonical path.
  const workspacePath = await realpath(created.path);
  await seedCodeWorkspaceAgents(workspacePath, name, body ?? '').catch((error: unknown) => {
    console.warn('[pimote] AGENTS.md seed skipped:', error instanceof Error ? error.message : String(error));
  });
  return { workspacePath };
}
