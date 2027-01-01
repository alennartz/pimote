import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { PIMOTE_CONFIG_PATH, PIMOTE_STATE_DIR } from './paths.js';
import { DEFAULT_APP_NAME } from './branding.js';
import { DEFAULT_THEME_ID, normalizeBuiltinThemeId } from './theme-ids.js';
import { parseAppsConfig } from './apps/validation.js';
import type { AppsConfig } from './apps/types.js';
import type { DefaultModelConfig } from '../../shared/dist/index.js';
import { parseAgentConfig } from './agents/config.js';
import type { AgentConfig } from './agents/config.js';

export type { AppsConfig, DefaultModelConfig };

export interface ModelRef {
  provider: string;
  modelId: string;
}

export interface VoiceConfig {
  /** Public WS URL the client opens for WebRTC signalling. */
  speechmuxSignalUrl?: string;
  /** Internal WS URL the voice extension connects to for the LlmBackend protocol. */
  speechmuxLlmWsUrl?: string;
}

export interface PimoteConfig {
  roots: Array<string>;
  /**
   * The Manager Agent's working directory — distinct from the scan roots. Its entry is excluded
   * from workspace listings and trees, so it never renders as a workspace row even when it sits inside a
   * scan root. Default `~/.local/state/pimote/manager` (the state-local manager directory); a
   * leading `~`/`~/` is expanded to the home directory at load. Never the home directory or one of
   * its ancestors: a Manager workspace must not encompass all user projects.
   */
  managerRoot: string;
  idleTimeout: number;
  bufferSize: number;
  port: number;
  /** Display name for the web app and installed PWA (tab title, manifest, app name). Default "Pimote". */
  appName?: string;
  /** Theme ID used by profiles that do not save an override. Defaults to `pimote/dark`. */
  defaultTheme?: string;
  /** Default harness and model for new conversations. */
  defaultModel?: DefaultModelConfig;
  defaultVoiceModel?: string;
  recapModel?: string;
  /** Completion criteria in the root agent's system prompt. */
  conversationDoneCriteria?: string;
  /** Voice subsystem config. */
  voice?: VoiceConfig;
  /** Durable global Apps gateway config (external Caddy sidecar + public wildcard origin). */
  apps?: AppsConfig;
  agents?: AgentConfig;
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  vapidEmail?: string;
  /** Check npm for newer pimote releases. Default true. */
  updateCheck?: boolean;
  /** Settings paths relative to the native config directory. */
  settingsFiles?: Array<string>;
}

export const CONFIG_PATH = PIMOTE_CONFIG_PATH;

export const DEFAULT_DONE_CRITERIA = [
  'You’re done when all the work the user asked for is complete and you have no plausible follow-ups to offer, or when the user says you’re done.',
  'If there’s no clear goal and the user is chatting, exploring ideas, or asking questions, you’re not done.',
  'If you were done and the user asks for clarification, you’re still done after answering.',
].join(' ');

const DEFAULTS = {
  idleTimeout: 1_800_000,
  bufferSize: 1000,
  port: 3000,
} as const;

const DEFAULT_MANAGER_ROOT = join(PIMOTE_STATE_DIR, 'manager');

interface PimoteConfigInput {
  roots?: unknown;
  managerRoot?: unknown;
  idleTimeout?: unknown;
  bufferSize?: unknown;
  port?: unknown;
  appName?: unknown;
  defaultTheme?: unknown;
  defaultModel?: unknown;
  defaultVoiceModel?: unknown;
  recapModel?: unknown;
  conversationDoneCriteria?: unknown;
  voice?: unknown;
  apps?: unknown;
  agents?: unknown;
  vapidPublicKey?: unknown;
  vapidPrivateKey?: unknown;
  vapidEmail?: unknown;
  updateCheck?: unknown;
  settingsFiles?: unknown;
}

interface ModelRefInput {
  provider?: unknown;
  modelId?: unknown;
}

interface VoiceConfigInput {
  speechmuxSignalUrl?: unknown;
  speechmuxLlmWsUrl?: unknown;
}

function isConfigObject(value: unknown): value is PimoteConfigInput {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isModelRefObject(value: unknown): value is ModelRefInput {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isVoiceConfigObject(value: unknown): value is VoiceConfigInput {
  return typeof value === 'object' && value !== null;
}

/** Expand a leading `~`/`~/` to the home directory; any other value passes through unchanged. */
export function expandHomePath(value: string, home: string): string {
  if (value === '~') {
    return home;
  }
  if (value.startsWith('~/')) {
    return join(home, value.slice(2));
  }
  return value;
}

function isWithin(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Manager is a Git workspace with private Agent state. Never seed it at the
 * home directory or one of its ancestors. Paths must already be canonical.
 *
 * A manager root inside or equal to a scan root is legal: its only consequence
 * is a workspace row beside the pinned manager surface, and the listing assembly
 * (`RepoIndex` `excludeEntryPaths`) drops that row.
 *
 * Returns the error message, or null when the placement is safe.
 */
export function managerRootPlacementError(managerRoot: string, home: string): string | null {
  if (managerRoot === home || isWithin(home, managerRoot)) {
    return (
      `Config "managerRoot" (${managerRoot}) must not be or contain the home directory (${home}). ` +
      'The Manager workspace would include all home directory files. ' +
      'Set managerRoot to a dedicated directory outside your home tree.'
    );
  }
  return null;
}

/**
 * Parse and validate a Pimote configuration candidate.
 *
 * The parser is shared by startup loading and native-config reloads so both
 * paths apply the same defaults, path expansion, and model normalization.
 */
export function parseConfig(raw: string, configPath: string = CONFIG_PATH, home: string = homedir()): PimoteConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Failed to parse ${configPath} as JSON`);
  }

  if (!isConfigObject(parsed)) {
    throw new Error(`Config at ${configPath} must be a JSON object`);
  }

  return parseConfigObject(parsed, configPath, home);
}

function parseConfigObject(obj: PimoteConfigInput, configPath: string, home: string): PimoteConfig {
  if (!Array.isArray(obj.roots) || obj.roots.length === 0 || !obj.roots.every((r): r is string => typeof r === 'string')) {
    throw new Error(`Config "roots" must be a non-empty array of strings in ${configPath}`);
  }

  if (obj.managerRoot !== undefined && (typeof obj.managerRoot !== 'string' || obj.managerRoot.length === 0)) {
    throw new Error(`Config "managerRoot" must be a non-empty string in ${configPath}`);
  }

  if (obj.conversationDoneCriteria !== undefined && (typeof obj.conversationDoneCriteria !== 'string' || !obj.conversationDoneCriteria.trim())) {
    throw new Error(`Config "conversationDoneCriteria" must be a non-empty string in ${configPath}`);
  }

  const settingsFiles = parseStringArray(obj.settingsFiles, 'settingsFiles', configPath);

  return {
    roots: [...obj.roots],
    managerRoot: expandHomePath(typeof obj.managerRoot === 'string' ? obj.managerRoot : DEFAULT_MANAGER_ROOT, home),
    idleTimeout: typeof obj.idleTimeout === 'number' ? obj.idleTimeout : DEFAULTS.idleTimeout,
    bufferSize: typeof obj.bufferSize === 'number' ? obj.bufferSize : DEFAULTS.bufferSize,
    port: typeof obj.port === 'number' ? obj.port : DEFAULTS.port,
    appName: typeof obj.appName === 'string' ? obj.appName : undefined,
    defaultTheme: normalizeBuiltinThemeId(typeof obj.defaultTheme === 'string' && obj.defaultTheme.trim() ? obj.defaultTheme : DEFAULT_THEME_ID),
    defaultModel: parseDefaultModel(obj.defaultModel, configPath),
    defaultVoiceModel: normalizeModelRef(obj.defaultVoiceModel)?.trim() || undefined,
    recapModel: normalizeModelRef(obj.recapModel)?.trim() || undefined,
    conversationDoneCriteria: obj.conversationDoneCriteria?.trim(),
    voice: parseVoiceConfig(obj.voice),
    apps: parseAppsConfig(obj.apps, configPath),
    agents: parseAgentConfig(obj.agents, configPath, home),
    vapidPublicKey: typeof obj.vapidPublicKey === 'string' ? obj.vapidPublicKey : undefined,
    vapidPrivateKey: typeof obj.vapidPrivateKey === 'string' ? obj.vapidPrivateKey : undefined,
    vapidEmail: typeof obj.vapidEmail === 'string' ? obj.vapidEmail : undefined,
    updateCheck: typeof obj.updateCheck === 'boolean' ? obj.updateCheck : undefined,
    settingsFiles,
  };
}

function parseStringArray(value: unknown, field: string, configPath: string): Array<string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === 'string')) {
    throw new Error(`Config "${field}" must be an array of strings in ${configPath}`);
  }
  return [...value];
}

function parseDefaultModel(value: unknown, configPath: string): DefaultModelConfig | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Config "defaultModel" must be an object in ${configPath}`);
  }

  const candidate = value as { harnessId?: unknown; provider?: unknown; modelId?: unknown; thinkingLevel?: unknown };
  if (typeof candidate.harnessId !== 'string' || !candidate.harnessId.trim()) {
    throw new Error(`Config "defaultModel.harnessId" must be a non-empty string in ${configPath}`);
  }
  if (typeof candidate.modelId !== 'string' || !candidate.modelId.trim()) {
    throw new Error(`Config "defaultModel.modelId" must be a non-empty string in ${configPath}`);
  }
  if (candidate.provider !== undefined && (typeof candidate.provider !== 'string' || !candidate.provider.trim())) {
    throw new Error(`Config "defaultModel.provider" must be a non-empty string in ${configPath}`);
  }

  if (candidate.thinkingLevel !== undefined && (typeof candidate.thinkingLevel !== 'string' || !candidate.thinkingLevel.trim())) {
    throw new Error(`Config "defaultModel.thinkingLevel" must be a non-empty string in ${configPath}`);
  }

  const harnessId = candidate.harnessId.trim();
  const modelId = candidate.modelId.trim();
  const provider = candidate.provider?.trim();
  const thinkingLevel = candidate.thinkingLevel?.trim();
  return { harnessId, modelId, ...(provider && { provider }), ...(thinkingLevel && { thinkingLevel }) };
}

export async function loadConfig(): Promise<PimoteConfig> {
  let raw: string;
  try {
    raw = await readFile(CONFIG_PATH, 'utf8');
  } catch (error: unknown) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      throw new Error(
        `Config file not found at ${CONFIG_PATH}\n\n` +
          `Create it with at least a "roots" array, e.g.:\n\n` +
          `  {\n` +
          `    "roots": ["/path/to/scan/roots"]\n` +
          `  }\n\n` +
          `Optional fields: port (default ${DEFAULTS.port}), ` +
          `idleTimeout (default ${DEFAULTS.idleTimeout}ms), ` +
          `bufferSize (default ${DEFAULTS.bufferSize}), ` +
          `managerRoot (the Manager's working directory, default "${DEFAULT_MANAGER_ROOT}"), ` +
          `appName (display name for the web app and installed PWA, default "${DEFAULT_APP_NAME}")`,
        { cause: error },
      );
    }
    throw error;
  }

  return parseConfig(raw, CONFIG_PATH, homedir());
}

function normalizeModelRef(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (!isModelRefObject(value)) {
    return undefined;
  }

  const ref = value;
  if (typeof ref.provider !== 'string' || ref.provider.length === 0 || typeof ref.modelId !== 'string' || ref.modelId.length === 0) {
    return undefined;
  }

  return `${ref.provider}/${ref.modelId}`;
}

function parseVoiceConfig(v: unknown): VoiceConfig | undefined {
  if (!isVoiceConfigObject(v)) {
    return undefined;
  }
  const o = v;
  return {
    speechmuxSignalUrl: typeof o.speechmuxSignalUrl === 'string' ? o.speechmuxSignalUrl : undefined,
    speechmuxLlmWsUrl: typeof o.speechmuxLlmWsUrl === 'string' ? o.speechmuxLlmWsUrl : undefined,
  };
}

export async function ensureVapidKeys(config: PimoteConfig): Promise<void> {
  if (config.vapidPublicKey && config.vapidPrivateKey) {
    return;
  }

  const webpush = await import('web-push');
  const keys = webpush.generateVAPIDKeys();

  config.vapidPublicKey = keys.publicKey;
  config.vapidPrivateKey = keys.privateKey;

  let existing: PimoteConfigInput = {};
  try {
    const raw = await readFile(CONFIG_PATH, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    existing = isConfigObject(parsed) ? parsed : {};
  } catch (error) {
    void error;
  }

  existing.vapidPublicKey = keys.publicKey;
  existing.vapidPrivateKey = keys.privateKey;

  await mkdir(dirname(CONFIG_PATH), { recursive: true });
  const tmpPath = CONFIG_PATH + '.tmp';
  await writeFile(tmpPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
  await rename(tmpPath, CONFIG_PATH);
}
