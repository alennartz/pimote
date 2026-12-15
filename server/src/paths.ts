import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

function getXdgConfigHome(): string {
  return process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
}

function getXdgStateHome(): string {
  return process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
}

export const PIMOTE_CONFIG_DIR = join(getXdgConfigHome(), 'pimote');
export const PIMOTE_STATE_DIR = join(getXdgStateHome(), 'pimote');

export const PIMOTE_CONFIG_PATH = join(PIMOTE_CONFIG_DIR, 'config.json');
/** User-authored versioned theme catalog. */
export const PIMOTE_THEMES_PATH = join(PIMOTE_CONFIG_DIR, 'themes.json');
export const PIMOTE_PUSH_SUBSCRIPTIONS_PATH = join(PIMOTE_STATE_DIR, 'push-subscriptions.json');
export const PIMOTE_SESSION_METADATA_PATH = join(PIMOTE_STATE_DIR, 'session-metadata.json');
/** The per-user open-session profile store (`user-profiles.json`). */
export const PIMOTE_USER_PROFILES_PATH = join(PIMOTE_STATE_DIR, 'user-profiles.json');
/** Durable global Apps catalog (`apps.json`). */
export const PIMOTE_APPS_PATH = join(PIMOTE_STATE_DIR, 'apps.json');

/** Directory scanned for user Pimote extension modules. */
export const PIMOTE_EXTENSIONS_DIR = join(PIMOTE_CONFIG_DIR, 'extensions');
/** Directory scanned for user workspace-source modules (legacy source-only loader). */
export const PIMOTE_WORKSPACE_SOURCES_DIR = join(PIMOTE_CONFIG_DIR, 'workspace-sources');
/** Deprecated legacy sources dir — read-compat fallback when PIMOTE_WORKSPACE_SOURCES_DIR is absent (will be retired). */
export const LEGACY_PIMOTE_PROJECT_SOURCES_DIR = join(PIMOTE_CONFIG_DIR, 'project-sources');

/**
 * Directory holding the workspace registry store (`registry.json`). The physical
 * path string is intentionally unchanged from the earlier state dir — registry
 * storage must not move (existing registry data has to survive this rename).
 */
export const PIMOTE_REGISTRY_STORE_DIR = join(PIMOTE_STATE_DIR, 'projects');

/** Directory holding per-session static-host persistence files (`<sessionId>.json`). */
export const PIMOTE_STATIC_HOST_DIR = join(PIMOTE_STATE_DIR, 'static-host');
/** Directory holding per-session pending-download persistence files (`<sessionId>.json`). */
export const PIMOTE_FILE_DOWNLOAD_DIR = join(PIMOTE_STATE_DIR, 'file-downloads');
/** Directory holding tool-result spill files: oversized list results the agent greps/jqs instead of holding in context. */
export const PIMOTE_TOOL_SPILL_DIR = join(PIMOTE_STATE_DIR, 'tool-spill');
export const LEGACY_PIMOTE_PUSH_SUBSCRIPTIONS_PATH = join(PIMOTE_CONFIG_DIR, 'push-subscriptions.json');

/** Desktop preferences and instance locks can already exist on a first launch. */
export async function hasServerData(): Promise<boolean> {
  for (const path of [
    PIMOTE_USER_PROFILES_PATH,
    PIMOTE_SESSION_METADATA_PATH,
    PIMOTE_PUSH_SUBSCRIPTIONS_PATH,
    PIMOTE_APPS_PATH,
    join(PIMOTE_STATE_DIR, 'app-gateways.json'),
    join(PIMOTE_STATE_DIR, 'rotation.json'),
    PIMOTE_REGISTRY_STORE_DIR,
    PIMOTE_STATIC_HOST_DIR,
    PIMOTE_FILE_DOWNLOAD_DIR,
    join(PIMOTE_STATE_DIR, 'session-change-history'),
    join(PIMOTE_STATE_DIR, 'tasks'),
    join(PIMOTE_STATE_DIR, 'manager'),
  ]) {
    try {
      if (!(await lstat(path)).isDirectory() || (await readdir(path)).length > 0) {
        return true;
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error;
      }
    }
  }
  return false;
}
