import { mkdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isValidWorkspaceName } from '../workspace-registry.js';
import { gitInitDir } from './git-init.js';

interface BuiltinCodeWorkspaceParams {
  root?: unknown;
  name?: unknown;
}

export interface BuiltinCodeWorkspaceCreator {
  readonly id: string;
  describe(): { label: string; paramSchema: Record<string, 'string' | 'string[]'> };
  create(params: BuiltinCodeWorkspaceParams): Promise<{ path: string }>;
}

function isMissing(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * The built-in workspace creator makes a new single-repo workspace from
 * `{ root, name }` — mkdir under `root` and `git init` it. It backs the
 * dashboard's core create-workspace flow (root + name → mkdir + git init).
 * It rejects an existing target and returns the new workspace's canonical
 * filesystem identity.
 */
export function createBuiltinCreator(): BuiltinCodeWorkspaceCreator {
  return {
    id: 'builtin-workspace',

    describe() {
      return { label: 'New repository', paramSchema: { root: 'string', name: 'string' } };
    },

    async create(params: BuiltinCodeWorkspaceParams): Promise<{ path: string }> {
      const root = params.root;
      const name = params.name;

      // Validate everything before any filesystem mutation. Shared rule with
      // the registry and the WS create_workspace path.
      if (typeof name !== 'string' || !isValidWorkspaceName(name)) {
        throw new Error('Invalid workspace name');
      }
      if (typeof root !== 'string' || !root) {
        throw new Error('Invalid root');
      }
      try {
        await stat(root);
      } catch {
        throw new Error('Root does not exist');
      }

      const target = join(root, name);
      try {
        await stat(target);
        throw new Error('Directory already exists');
      } catch (error) {
        if (!isMissing(error)) {
          throw error;
        }
        // ENOENT — target is free, proceed.
      }

      await mkdir(target, { recursive: true });
      await gitInitDir(target);
      // Workspace-model identity is canonical, even when the configured root
      // reaches the new workspace through a symlink alias.
      return { path: await realpath(target) };
    },
  };
}
