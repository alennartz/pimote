import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { stdin as input, stdout as output } from 'node:process';
import { CONFIG_PATH } from './config.js';
import { hasServerData, PIMOTE_STATE_DIR } from './paths.js';
import { beginDesktopOnboarding } from './onboarding.js';
import { getVersion } from './version.js';
import { installationInfo } from './installation.js';
import type { JsonValue } from './tool-result.js';

export { getVersion } from './version.js';

export interface ParsedArgs {
  command: 'start' | 'init' | 'help' | 'version';
  port?: number;
  loopback?: boolean;
  roots: Array<string>;
  error?: string;
}

type ExistingConfigValues = Record<string, JsonValue>;

interface ExistingConfigResult {
  exists: boolean;
  data: ExistingConfigValues;
  warning?: string;
}

export function printHelp(): void {
  console.log(`pimote — browser UI for pi

Usage:
  pimote [--port <port>]             Start Pimote (runs first-time setup if needed)
  pimote start [--port <port>]       Start Pimote using your existing config
  pimote init [options]              Create or update Pimote config
  pimote installation info [--json]  Identify this installation and runtime
  pimote help                        Show this help
  pimote version                     Show the installed version

Options:
  -p, --port <port>                  Override the server port for this run, or set it during init
      --server                       Alias for start
      --loopback                     Listen only on 127.0.0.1 for this run
  -r, --root <path>                  Add a scan root during init (repeatable)
  -h, --help                         Show this help
  -v, --version                      Show the installed version

Environment:
  PORT                               Override the configured server port

Examples:
  pimote
  pimote --port 3001
  pimote init --root ~/projects --root ~/work --port 3001
`);
}

export function expandHomePath(value: string): string {
  if (value === '~') {
    return homedir();
  }
  if (value.startsWith('~/')) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function looksLikeCodeWorkspace(path: string): Promise<boolean> {
  return (await pathExists(join(path, '.git'))) || (await pathExists(join(path, 'package.json')));
}

export function parsePort(raw: string | number): number {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid port: ${raw}`);
  }

  const port = Number.parseInt(text, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid port: ${raw}`);
  }

  return port;
}

export async function normalizeRoots(values: Array<string>): Promise<Array<string>> {
  const parts = values.flatMap((value) =>
    String(value)
      .split(',')
      .flatMap((part) => {
        const trimmed = part.trim();
        return trimmed ? [trimmed] : [];
      }),
  );

  if (parts.length === 0) {
    throw new Error('At least one scan root is required.');
  }

  const uniqueRoots: Array<string> = [];
  const seen = new Set<string>();

  for (const part of parts) {
    const resolved = resolve(expandHomePath(part));
    if (!(await isDirectory(resolved))) {
      throw new Error(`Scan root does not exist or is not a directory: ${part}`);
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      uniqueRoots.push(resolved);
    }
  }

  return uniqueRoots;
}

async function suggestDefaultRoot(): Promise<string> {
  const cwd = process.cwd();
  if (await looksLikeCodeWorkspace(cwd)) {
    return dirname(cwd);
  }

  const candidates = [join(homedir(), 'projects'), join(homedir(), 'work'), join(homedir(), 'repos')];
  for (const candidate of candidates) {
    if (await isDirectory(candidate)) {
      return candidate;
    }
  }

  return cwd;
}

function isJsonValue(value: unknown): value is JsonValue {
  const pending: Array<unknown> = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === null || typeof current === 'string' || typeof current === 'boolean' || typeof current === 'number') {
      continue;
    }
    if (Array.isArray(current) || (typeof current === 'object' && current !== null)) {
      const children: Array<unknown> = Object.values(current);
      for (const child of children) {
        pending.push(child);
      }
      continue;
    }
    return false;
  }
  return true;
}

function isJsonObject(value: unknown): value is ExistingConfigValues {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isJsonValue);
}

function isStringArray(value: JsonValue | undefined): value is ReadonlyArray<string> {
  return Array.isArray(value) && value.every((entry): entry is string => typeof entry === 'string');
}

async function readExistingConfigObject(configPath: string): Promise<ExistingConfigResult> {
  try {
    const raw = await readFile(configPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isJsonObject(parsed)) {
      return {
        exists: true,
        data: {},
        warning: `[pimote] Existing config at ${configPath} is not a JSON object. It will be replaced.`,
      };
    }
    return { exists: true, data: parsed };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { exists: false, data: {} };
    }
    return {
      exists: true,
      data: {},
      warning: `[pimote] Existing config at ${configPath} could not be read. It will be replaced.`,
    };
  }
}

type ConfigPayload = ExistingConfigValues & { roots: Array<string>; port: number };

function buildConfigPayload(existingConfig: ExistingConfigValues, roots: Array<string>, port: number): ConfigPayload {
  return {
    ...existingConfig,
    roots,
    port,
  };
}

async function writeConfig(configPath: string, config: ExistingConfigValues): Promise<void> {
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
}

function printSetupIntro(configPath: string, stateDir: string, isUpdate: boolean): void {
  console.log(isUpdate ? '[pimote] Updating Pimote setup.' : '[pimote] Welcome to Pimote.');
  console.log('');
  console.log('Pimote runs a local web app for pi. It discovers your workspaces under the roots you choose,');
  console.log('starts a local server, and opens your pi sessions in the browser.');
  console.log('');
  console.log('Before you start chatting, make sure pi has at least one working provider/model');
  console.log('configured, either through API keys or your existing pi login setup.');
  console.log('');
  console.log(`Config file: ${configPath}`);
  console.log(`State dir:   ${stateDir}`);
  console.log('');
}

async function promptWithDefault(rl: ReturnType<typeof createInterface>, label: string, defaultValue: string): Promise<string> {
  const suffix = defaultValue ? ` [${defaultValue}]` : '';
  const answer = await rl.question(`${label}${suffix}: `);
  return answer.trim() || defaultValue;
}

async function promptForRoots(rl: ReturnType<typeof createInterface>, defaultRoots: Array<string>): Promise<Array<string>> {
  while (true) {
    const answer = await promptWithDefault(rl, 'Scan roots (comma-separated parent directories to scan for workspaces)', defaultRoots.join(', '));

    try {
      return answer ? await normalizeRoots([answer]) : [];
    } catch (error) {
      console.error(`[pimote] ${error instanceof Error ? error.message : error}`);
      console.error('[pimote] Example: ~/projects, ~/work');
    }
  }
}

async function promptForPort(rl: ReturnType<typeof createInterface>, defaultPort: number): Promise<number> {
  while (true) {
    const answer = await promptWithDefault(rl, 'Port', String(defaultPort));
    try {
      return parsePort(answer);
    } catch (error) {
      console.error(`[pimote] ${error instanceof Error ? error.message : error}`);
      console.error('[pimote] Enter a number between 1 and 65535.');
    }
  }
}

interface ResolveInitConfigOptions {
  interactive: boolean;
  existingConfig: ExistingConfigValues;
  configPath: string;
  stateDir: string;
  cliPort?: number;
  cliRoots: Array<string>;
}

async function runInteractiveInit(options: ResolveInitConfigOptions): Promise<{ roots: Array<string>; port: number }> {
  const { configPath, stateDir, existingConfig, cliPort, cliRoots } = options;
  const existingRoots = isStringArray(existingConfig.roots) ? [...existingConfig.roots] : undefined;
  const defaultRoots = cliRoots.length > 0 ? await normalizeRoots(cliRoots) : (existingRoots ?? [await suggestDefaultRoot()]);
  const defaultPort = cliPort ?? (typeof existingConfig.port === 'number' ? existingConfig.port : 3000);

  printSetupIntro(configPath, stateDir, Object.keys(existingConfig).length > 0);
  console.log('Tip: scan roots should be parent directories like ~/projects, not individual repositories.');
  console.log('Pimote discovers workspaces below each scan root sparsely: repositories by .git, personas by AGENTS.md markers.');
  console.log('');

  const rl = createInterface({ input, output });
  try {
    const roots = cliRoots.length > 0 ? defaultRoots : await promptForRoots(rl, defaultRoots);
    const port = cliPort ?? (await promptForPort(rl, defaultPort));
    return { roots, port };
  } finally {
    rl.close();
  }
}

async function resolveInitConfig(options: ResolveInitConfigOptions): Promise<{ roots: Array<string>; port: number }> {
  const { interactive, existingConfig, configPath, stateDir, cliPort, cliRoots } = options;

  if (cliRoots.length > 0 && !interactive) {
    return {
      roots: await normalizeRoots(cliRoots),
      port: cliPort ?? (typeof existingConfig.port === 'number' ? existingConfig.port : 3000),
    };
  }

  if (!interactive) {
    throw new Error(`No interactive terminal detected. Run \`pimote init --root /path/to/projects [--port 3000]\` or create ${configPath} manually.`);
  }

  return runInteractiveInit({
    interactive,
    existingConfig,
    configPath,
    stateDir,
    cliPort,
    cliRoots,
  });
}

export async function initializeConfig(options: {
  command: 'start' | 'init';
  cliPort?: number;
  cliRoots: Array<string>;
}): Promise<{ configPath: string; created: boolean; port: number }> {
  const existing = await readExistingConfigObject(CONFIG_PATH);

  if (existing.warning) {
    console.warn(existing.warning);
  }

  const desired = await resolveInitConfig({
    interactive: Boolean(input.isTTY && output.isTTY),
    existingConfig: existing.data,
    configPath: CONFIG_PATH,
    stateDir: PIMOTE_STATE_DIR,
    cliPort: options.cliPort,
    cliRoots: options.cliRoots,
  });

  const config = buildConfigPayload(existing.data, desired.roots, desired.port);
  await writeConfig(CONFIG_PATH, config);

  console.log(`[pimote] Wrote config to ${CONFIG_PATH}`);
  console.log(`[pimote] Pimote will scan these roots:`);
  for (const root of desired.roots) {
    console.log(`  - ${root}`);
  }
  console.log(`[pimote] Pimote will listen on http://localhost:${desired.port}`);
  console.log(`[pimote] Runtime state will be stored in ${PIMOTE_STATE_DIR}`);

  if (options.command === 'init') {
    console.log('[pimote] Next step: run `pimote` and open the printed URL in your browser.');
  }

  return { configPath: CONFIG_PATH, created: !existing.exists, port: desired.port };
}

export function parseArgs(argv: Array<string>): ParsedArgs {
  const commands = ['start', 'init', 'help', 'version'] as const;
  let command: ParsedArgs['command'] = 'start';
  let index = 0;

  if (argv[0] === '--help' || argv[0] === '-h') {
    return { command: 'help', port: undefined, roots: [] };
  }

  if (argv[0] === '--version' || argv[0] === '-v') {
    return { command: 'version', port: undefined, roots: [] };
  }

  if (argv[0] === '--server') {
    index = 1;
  } else if (argv[0] && !argv[0].startsWith('-')) {
    const requestedCommand = commands.find((candidate) => candidate === argv[0]);
    if (!requestedCommand) {
      return { command: 'start', roots: [], error: `Unknown command: ${argv[0]}` };
    }
    command = requestedCommand;
    index = 1;
  }

  let port: number | undefined;
  let loopback: boolean | undefined;
  const roots: Array<string> = [];

  while (index < argv.length) {
    const arg = argv[index];

    if (arg === '--help' || arg === '-h') {
      return { command: 'help', port, roots };
    }

    if (arg === '--version' || arg === '-v') {
      return { command: 'version', port, roots };
    }

    if (arg === '--loopback' && command === 'start') {
      loopback = true;
      index++;
      continue;
    }

    if (arg === '--port' || arg === '-p') {
      const value = argv[index + 1];
      if (!value) {
        return { command, port, roots, error: 'Missing value for --port' };
      }
      try {
        port = parsePort(value);
      } catch (error) {
        return { command, port, roots, error: error instanceof Error ? error.message : String(error) };
      }
      index += 2;
      continue;
    }

    if (arg === '--root' || arg === '-r') {
      const value = argv[index + 1];
      if (!value) {
        return { command, port, roots, error: 'Missing value for --root' };
      }
      roots.push(value);
      index += 2;
      continue;
    }

    return { command, port, roots, error: `Unknown option: ${arg}` };
  }

  return { command, port, roots, loopback };
}

export async function ensureConfigForStart(parsed: ParsedArgs, embedded = false): Promise<{ created: boolean; configPath: string }> {
  if (await pathExists(CONFIG_PATH)) {
    return { created: false, configPath: CONFIG_PATH };
  }

  if (embedded) {
    if (await hasServerData()) {
      const message =
        `Pimote found existing data in ${PIMOTE_STATE_DIR} but no config at ${CONFIG_PATH}. ` +
        'Restore the original config or check XDG_CONFIG_HOME and XDG_STATE_HOME before restarting. ' +
        'For a fresh setup, choose a separate empty state directory.';
      process.send?.({ type: 'config_error', message });
      throw new Error(message);
    }
    await beginDesktopOnboarding();
    await writeConfig(CONFIG_PATH, { roots: [], port: 3000 });
    return { created: true, configPath: CONFIG_PATH };
  }

  console.log(`[pimote] No config found at ${CONFIG_PATH}.`);
  console.log('');
  const result = await initializeConfig({ command: 'start', cliPort: parsed.port, cliRoots: parsed.roots });
  console.log('');
  console.log('[pimote] Starting server...');
  return result;
}

export async function startServer(parsed: ParsedArgs): Promise<void> {
  const { main } = await import('./index.js');
  await main({
    portOverride: parsed.port,
    loopback: parsed.loopback,
    prepareConfig: async (embedded) => {
      await ensureConfigForStart(parsed, embedded);
    },
  });
}

export async function runCli(argv: Array<string> = process.argv.slice(2)): Promise<void> {
  if (argv[0] === 'installation' && argv[1] === 'info' && (argv.length === 2 || (argv.length === 3 && argv[2] === '--json'))) {
    const info = installationInfo();
    console.log(
      argv[2] === '--json'
        ? JSON.stringify(info)
        : Object.entries(info)
            .filter(([, value]) => value !== null)
            .map(([field, value]) => `${field}: ${value}`)
            .join('\n'),
    );
    return;
  }
  const parsed = parseArgs(argv);

  if (parsed.error) {
    console.error(`[pimote] ${parsed.error}`);
    console.error('Run `pimote help` for usage.');
    process.exit(1);
  }

  if (parsed.command === 'help') {
    printHelp();
    return;
  }

  if (parsed.command === 'version') {
    console.log(await getVersion());
    return;
  }

  if (parsed.command === 'init') {
    await initializeConfig({ command: 'init', cliPort: parsed.port, cliRoots: parsed.roots });
    return;
  }

  await startServer(parsed);
}
