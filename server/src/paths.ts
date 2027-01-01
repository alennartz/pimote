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
export const PIMOTE_FEDERATION_PATH = join(PIMOTE_CONFIG_DIR, 'federation.json');
/** User-authored versioned theme catalog. */
export const PIMOTE_THEMES_PATH = join(PIMOTE_CONFIG_DIR, 'themes.json');
export const PIMOTE_PUSH_SUBSCRIPTIONS_PATH = join(PIMOTE_STATE_DIR, 'push-subscriptions.json');
export const PIMOTE_CONVERSATION_METADATA_PATH = join(PIMOTE_STATE_DIR, 'conversation-metadata.json');
/** The per-user open-conversation profile store (`user-profiles.json`). */
export const PIMOTE_USER_PROFILES_PATH = join(PIMOTE_STATE_DIR, 'user-profiles.json');
/** Durable global Apps catalog (`apps.json`). */
export const PIMOTE_APPS_PATH = join(PIMOTE_STATE_DIR, 'apps.json');

/** Directory scanned for user Pimote extension modules. */
export const PIMOTE_EXTENSIONS_DIR = join(PIMOTE_CONFIG_DIR, 'extensions');

/**
 * Directory holding the workspace registry store (`registry.json`). The physical
 * path string is intentionally unchanged from the earlier state dir — registry
 * storage must not move (existing registry data has to survive this rename).
 */
export const PIMOTE_REGISTRY_STORE_DIR = join(PIMOTE_STATE_DIR, 'projects');

/** Directory holding per-conversation static-host persistence files (`<conversationId>.json`). */
export const PIMOTE_STATIC_HOST_DIR = join(PIMOTE_STATE_DIR, 'static-host');
/** Directory holding per-conversation pending-download persistence files (`<conversationId>.json`). */
export const PIMOTE_FILE_DOWNLOAD_DIR = join(PIMOTE_STATE_DIR, 'file-downloads');
/** Directory holding tool-result spill files: oversized list results the agent greps/jqs instead of holding in context. */
export const PIMOTE_TOOL_SPILL_DIR = join(PIMOTE_STATE_DIR, 'tool-spill');
export const LEGACY_PIMOTE_PUSH_SUBSCRIPTIONS_PATH = join(PIMOTE_CONFIG_DIR, 'push-subscriptions.json');
