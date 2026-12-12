import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createJiti } from 'jiti';
import type { WorkspaceSource } from '@pimote/sdk/workspaces';
import { LEGACY_PIMOTE_PROJECT_SOURCES_DIR, PIMOTE_WORKSPACE_SOURCES_DIR } from '../paths.js';

/** Source modules: regular files with these extensions; everything else is ignored. */
const MODULE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts'];

/** Sources collected from one scan of the sources directory. */
export interface LoadedWorkspaceSources {
  sources: Array<WorkspaceSource>;
}

/** Module export shape before the user-authored `sources` value is validated. */
interface SourceModule {
  sources?: unknown;
}

/** Fields checked before an exported value satisfies the SDK source contract. */
interface WorkspaceSourceCandidate {
  id?: unknown;
  list?: unknown;
  onWorkspaceOpen?: unknown;
}

function isNonArrayObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSourceModule(value: unknown): value is SourceModule {
  return isNonArrayObject(value);
}

function isWorkspaceSourceCandidate(value: unknown): value is WorkspaceSourceCandidate {
  return isNonArrayObject(value);
}

/** Structural check for the source contract: an id plus a callable list(). */
function isWorkspaceSource(value: unknown): value is WorkspaceSource {
  return (
    isWorkspaceSourceCandidate(value) &&
    typeof value.id === 'string' &&
    typeof value.list === 'function' &&
    (value.onWorkspaceOpen === undefined || typeof value.onWorkspaceOpen === 'function')
  );
}

/** Sources-directory pair the effective directory is resolved from; injectable for tests. */
export interface SourcesDirs {
  /** The current default sources directory. */
  preferred: string;
  /** The deprecated legacy sources directory, read-compat only. */
  legacy: string;
}

/**
 * Effective sources directory: an explicit configured directory wins unchanged;
 * otherwise `preferred`, falling back to `legacy` when `preferred` is absent —
 * deprecated read-compat so previously installed sources keep loading (will be retired).
 */
export async function resolveSourcesDir(
  configured: string | undefined,
  dirs: SourcesDirs = { preferred: PIMOTE_WORKSPACE_SOURCES_DIR, legacy: LEGACY_PIMOTE_PROJECT_SOURCES_DIR },
): Promise<string> {
  if (configured) {
    return configured;
  }
  try {
    await stat(dirs.preferred);
  } catch {
    return dirs.legacy; // deprecated legacy `project-sources` dir read-compat so installed sources keep loading (will be retired)
  }
  return dirs.preferred;
}

/**
 * Map every `@pimote/sdk` specifier to pimote's own SDK copy, so user modules
 * always run against the runtime's SDK and never one they bundled themselves.
 * Keys must list each export subpath: jiti matches aliases per specifier.
 * Aliases stay partial when a specifier does not resolve (for example a
 * workspace checkout whose SDK dist is not built yet); those specifiers then
 * fall back to ordinary Node resolution.
 */
export interface SdkRuntimeAliasMap {
  [specifier: string]: string;
}

export function sdkRuntimeAliases(additionalSpecifiers: ReadonlyArray<string> = []): SdkRuntimeAliasMap {
  const specifiers = ['@pimote/sdk', '@pimote/sdk/panels', '@pimote/sdk/activity', '@pimote/sdk/workspaces', ...additionalSpecifiers];
  const aliases: SdkRuntimeAliasMap = {};
  for (const specifier of specifiers) {
    try {
      aliases[specifier] = fileURLToPath(import.meta.resolve(specifier));
    } catch {
      // Leave this specifier to ordinary Node resolution.
    }
  }
  return aliases;
}

/**
 * Dynamic-import every JS/TS module in `dir` and collect its `sources` export.
 * Workspace creation is a Pimote core capability, not an external registration
 * seam. Failures are isolated per module: a module that fails to load or
 * evaluate is logged and skipped, and the scan continues. A missing directory
 * yields an empty result.
 */
export async function loadWorkspaceSources(dir: string): Promise<LoadedWorkspaceSources> {
  let entries: Array<Dirent>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { sources: [] };
    }
    throw error;
  }

  // Mirrors pi's jiti-loader.ts: user modules may be authored in TypeScript.
  // The alias pins @pimote/sdk imports to the runtime's own SDK copy.
  const jiti = createJiti(import.meta.url, { moduleCache: false, alias: sdkRuntimeAliases() });

  const sources: Array<WorkspaceSource> = [];

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    if (!MODULE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
      continue;
    }

    const fileUrl = pathToFileURL(join(dir, entry.name)).href;
    try {
      const imported: unknown = await jiti.import<unknown>(fileUrl);
      if (!isSourceModule(imported)) {
        throw new TypeError('Invalid workspace source module');
      }
      if (Array.isArray(imported.sources)) {
        const candidates: Array<unknown> = imported.sources;
        for (const candidate of candidates) {
          if (isWorkspaceSource(candidate)) {
            sources.push(candidate);
          } else {
            console.warn(`[workspace-sources] skipping invalid source in ${entry.name}`);
          }
        }
      }
    } catch (error) {
      console.warn(`[workspace-sources] skipping module ${entry.name}:`, error);
    }
  }

  return { sources };
}
