import { lstatSync, renameSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { ConfigRuntime } from '../config-runtime.js';
import type { PimoteConversationManager } from '../conversation-manager.js';
import type { ConversationDirectoryStore } from '../conversations/directory.js';
import type { HubActivity } from '../hub-activity.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { isWithin } from '../workspace-model/traversal.js';
import { agentConversationId } from './id.js';

interface DeletionServices {
  runtime: ConfigRuntime;
  directory: Pick<ConversationDirectoryStore, 'assertOutsideTeams' | 'retireAgent'>;
  manager: Pick<PimoteConversationManager, 'unloadIdleAgent' | 'isAgentLoaded'>;
  activity: Pick<HubActivity, 'closeIdleConversationsAt'>;
  workspaces: Pick<WorkspaceRegistry, 'listLazy'>;
  isOpen(): boolean;
  removed(): void;
}

/** Called under the direct chat lifecycle lock. Only a discovered, confirmed home can move. */
export async function deleteAgent(services: DeletionServices, id: string, folder: string, signal?: AbortSignal): Promise<string> {
  const { runtime, manager, directory, activity, workspaces } = services;
  signal?.throwIfAborted();
  const config = runtime.snapshot();
  if (agentConversationId(folder) !== id || folder === config.managerRoot || isWithin(config.managerRoot, folder)) {
    throw new Error('Expected the exact home of an Agent other than Manager.');
  }
  const rows = await workspaces.listLazy(signal);
  if (!rows.some((row) => row.path === folder && row.nature === 'agent' && !row.missing)) {
    throw new Error('Agent not found.');
  }
  if (rows.some((row) => row.members?.some((member) => member.path === folder))) {
    throw new Error('Remove the Agent from its hubs before deleting it.');
  }
  const roots = await Promise.all(config.roots.map((root) => realpath(root)));
  if ((await realpath(folder)) !== folder || !roots.some((root) => isWithin(folder, root)) || roots.some((root) => root === folder || isWithin(root, folder))) {
    throw new Error('Only canonical Agent homes below a scan root can be deleted.');
  }
  const home = await lstat(folder);
  if (!home.isDirectory() || !(await lstat(join(folder, 'SOUL.md'))).isFile()) {
    throw new Error('Expected a regular Agent home.');
  }
  if (services.isOpen()) {
    throw new Error('Close this Agent’s direct chat for all users first.');
  }
  signal?.throwIfAborted();
  directory.assertOutsideTeams(id);
  await manager.unloadIdleAgent(id);
  if ((await activity.closeIdleConversationsAt([folder])).length) {
    throw new Error('Agent home is still in use.');
  }

  // A private sibling on the same filesystem allows a single rename, never copy-and-remove.
  const trash = join(dirname(folder), '.pimote-deleted-agents');
  await mkdir(trash, { recursive: true, mode: 0o700 });
  if ((await realpath(trash)) !== trash || roots.includes(trash)) {
    throw new Error('Invalid Agent recovery directory.');
  }
  const bucket = await mkdtemp(join(trash, 'agent-'));
  const recoveryPath = join(bucket, basename(folder));
  let moved = false;
  try {
    await runtime.updateAgents(async (global, write) => {
      const trustedExtras = { ...global.trustedExtras };
      const trusted = Object.hasOwn(trustedExtras, folder);
      if (trusted) {
        delete trustedExtras[folder];
        await write({ ...global, trustedExtras });
      }
      try {
        signal?.throwIfAborted();
        // No yield between checking for a concurrent open, revoking invitations and moving the home.
        const current = lstatSync(folder);
        if (current.dev !== home.dev || current.ino !== home.ino || !lstatSync(join(folder, 'SOUL.md')).isFile()) {
          throw new Error('Agent home changed during deletion.');
        }
        if (services.isOpen() || manager.isAgentLoaded(folder)) {
          throw new Error('Agent is still in use.');
        }
        directory.retireAgent(id, () => {
          renameSync(folder, recoveryPath);
          moved = true;
        });
      } catch (error) {
        if (moved) {
          renameSync(recoveryPath, folder);
          moved = false;
        }
        if (trusted) {
          await write(global);
        }
        throw error;
      }
    });
  } finally {
    if (!moved) {
      await rmdir(bucket).catch(() => {});
    }
  }
  services.removed();
  return recoveryPath;
}
