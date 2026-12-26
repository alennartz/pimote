import { lstat, mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ExternalHarnessOpenOptions, ExternalHarnessSession } from '@pimote/sdk/pimote';
import type { Action, Dialog, FromWorker, Identity, Reply, Snapshot, Startup, ToWorker } from './protocol.js';
import type { ClaudeConfig } from './options.js';

interface ConnectionState {
  settings: Snapshot;
  closing: boolean;
  opened: boolean;
}

interface ConnectionConfig extends ClaudeConfig {
  home: string;
  apiKey?: string;
  testBaseUrl?: string;
}

export function contains(parent: string, path: string): boolean {
  const child = relative(parent, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
}

async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw new Error('Claude Agent state requires a private directory owned by the service user (mode 0700).');
  }
  return realpath(path);
}

// Pass Claude's normal configuration and OS helper context, not Pimote's
// environment or login tokens. The CLI owns credential lookup.
function ambientEnvironment() {
  const names = new Set([
    'HOME',
    'USER',
    'LOGNAME',
    'PATH',
    'SHELL',
    'TMPDIR',
    'LANG',
    'TZ',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME',
    'XDG_CACHE_HOME',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'SSH_AUTH_SOCK',
    'GPG_TTY',
    'GNUPGHOME',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_SECURESTORAGE_CONFIG_DIR',
    'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
    'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB',
    'DISABLE_AUTOUPDATER',
    'DISABLE_TELEMETRY',
  ]);
  const env: NodeJS.ProcessEnv = {};
  for (const name of Object.keys(process.env)) {
    if (names.has(name.toUpperCase()) || /^(LC_|CLAUDE_CODE_USE_|ANTHROPIC_(?!.*OAUTH))/.test(name)) {
      env[name] = process.env[name];
    }
  }
  env.HOME ||= homedir();
  return env;
}

function safeSessionEnv(env?: Readonly<Record<string, string>>) {
  const allowed: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (/^AGENT_BROWSER_[A-Z0-9_]+$/.test(key) && typeof value === 'string') {
      allowed[key] = value;
    }
  }
  return allowed;
}

async function environment(root: string, { apiKey, testBaseUrl }: ConnectionConfig, extra?: Readonly<Record<string, string>>) {
  if (testBaseUrl !== undefined && (apiKey !== 'sk-ant-test' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(testBaseUrl))) {
    throw new Error('Invalid offline endpoint.');
  }
  const sessionEnv = safeSessionEnv(extra);
  if (apiKey === undefined) {
    return { ...ambientEnvironment(), ...sessionEnv };
  }
  return {
    HOME: root,
    CLAUDE_CONFIG_DIR: await privateDirectory(join(root, '.claude')),
    TMPDIR: await privateDirectory(join(root, 'tmp')),
    PATH: [dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(delimiter),
    LANG: 'C.UTF-8',
    ANTHROPIC_API_KEY: apiKey,
    ...(testBaseUrl && { ANTHROPIC_BASE_URL: testBaseUrl }),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    ...sessionEnv,
  };
}

// Standalone SDK helpers and the CLI must see the same Claude configuration.
// Never change process.env in the Pimote server or inherit its other credentials.
export async function openClaudeWorker(open: ExternalHarnessOpenOptions, config: ConnectionConfig): Promise<ExternalHarnessSession> {
  const { externalId, mcpServers, signal } = open;
  signal.throwIfAborted();
  const cwd = await realpath(open.cwd);
  const stateDirectory = await privateDirectory(config.home);
  if (contains(cwd, stateDirectory) || contains(stateDirectory, cwd)) {
    throw new Error('Claude Agent state must be outside the workspace.');
  }
  const sessionEnv = safeSessionEnv(open.env);
  const env = await environment(stateDirectory, config, sessionEnv);
  signal.throwIfAborted();
  const mode = config.apiKey === undefined ? 'ambient' : 'isolated';
  const startupOpen: Startup['open'] = { cwd, externalId, mcpServers };
  if (open.thinkingLevel?.trim()) {
    startupOpen.thinkingLevel = open.thinkingLevel.trim();
  }
  if (open.modelId?.trim()) {
    startupOpen.modelId = open.modelId.trim();
  }
  if (open.seedContext?.trim()) {
    startupOpen.seedContext = open.seedContext;
  }
  if (Object.keys(sessionEnv).length) {
    startupOpen.env = sessionEnv;
  }
  if (open.instructions?.trim()) {
    startupOpen.instructions = open.instructions;
  }
  const workerData: Startup = {
    open: startupOpen,
    config: { stateDirectory, mode, model: config.model, maxBudgetUsd: config.maxBudgetUsd },
  };
  const worker = new Worker(new URL('./worker.js', import.meta.url), { env, execArgv: [], stdout: true, stderr: true });
  worker.postMessage(workerData);
  worker.stdout.resume();
  worker.stderr.resume();
  const send = (message: ToWorker) => worker.postMessage(message);
  const ready = Promise.withResolvers<Identity>();
  const closed = Promise.withResolvers<void>();
  const calls = new Map<number, ReturnType<typeof Promise.withResolvers<Reply>>>();
  const dialogs = new Map<number, AbortController>();
  const state: ConnectionState = { settings: {}, closing: false, opened: false };
  let serial = 0;

  function invoke(action: Action): Promise<Reply> {
    if (state.closing) {
      throw new Error('Claude Agent session is closed.');
    }
    const id = ++serial;
    const call = Promise.withResolvers<Reply>();
    calls.set(id, call);
    send({ type: 'request', id, action });
    return call.promise;
  }

  function stop(error: Error) {
    if (state.closing) {
      return;
    }
    state.closing = true;
    clearTimeout(startupTimeout);
    signal.removeEventListener('abort', aborted);
    ready.reject(error);
    for (const call of calls.values()) {
      call.reject(error);
    }
    calls.clear();
    for (const dialog of dialogs.values()) {
      dialog.abort();
    }
    dialogs.clear();
    send({ type: 'close' });
    // The SDK can resolve close before the CLI exits. Its worker needs to stay
    // alive through the stdin grace period (2s) and SIGKILL escalation (5s).
    const deadline = setTimeout(() => void worker.terminate(), 10_000);
    deadline.unref();
    void closed.promise.then(() => clearTimeout(deadline));
  }
  function exited() {
    if (state.closing) {
      return;
    }
    const reason = state.opened
      ? 'Claude Agent exited unexpectedly.'
      : externalId
        ? 'Claude Agent could not reopen this conversation.'
        : 'Claude Agent could not start. Check the adapter configuration and API access.';
    stop(new Error(reason));
    if (state.opened) {
      open.onExit(reason);
    }
  }
  function aborted() {
    stop(new Error('Claude Agent session aborted.'));
  }
  async function dialog(message: Dialog) {
    const controller = new AbortController();
    const { signal } = controller;
    const { id } = message;
    dialogs.set(id, controller);
    let value: string | undefined;
    try {
      value = await open.askQuestion?.({ ...message.request, signal });
    } catch {
      value = undefined;
    } finally {
      if (dialogs.delete(id) && !state.closing) {
        send({ type: 'answer', id, value });
      }
    }
  }

  const startupTimeout = setTimeout(() => stop(new Error('Claude Agent timed out starting.')), 60_000);
  signal.addEventListener('abort', aborted, { once: true });
  worker.once('error', exited);
  worker.once('exit', () => {
    closed.resolve();
    exited();
  });
  worker.on('message', (message: FromWorker) => {
    if (state.closing) {
      return;
    }
    switch (message.type) {
      case 'ready':
        state.settings = message.snapshot;
        state.opened = true;
        clearTimeout(startupTimeout);
        ready.resolve(message.identity);
        break;
      case 'event':
        if (message.snapshot) {
          state.settings = message.snapshot;
        }
        open.emit(message.event);
        break;
      case 'reply': {
        state.settings = message.snapshot;
        const call = calls.get(message.id);
        calls.delete(message.id);
        if (message.failed) {
          call?.reject(new Error('Claude Agent could not complete the operation.'));
        } else {
          call?.resolve(message);
        }
        break;
      }
      case 'dismiss':
        dialogs.get(message.id)?.abort();
        dialogs.delete(message.id);
        break;
      case 'question':
        void dialog(message);
        break;
      case 'exit':
        exited();
        break;
    }
  });
  const setting = (key: 'models' | 'thinking') => ({
    snapshot: () => state.settings[key],
    async select(choice: string) {
      await invoke({ type: 'select', setting: key, choice });
    },
  });
  const models = setting('models');
  const thinking = setting('thinking');
  const { canFork, canSteer, canCompact, ...identity } = await ready.promise.catch(async (error: unknown) => {
    await closed.promise;
    throw error;
  });
  return {
    ...identity,
    get title() {
      return state.settings.title;
    },
    get promptCommands() {
      return state.settings.promptCommands;
    },
    get models() {
      return state.settings.models ? models : undefined;
    },
    get thinking() {
      return state.settings.thinking ? thinking : undefined;
    },
    async prompt(...args) {
      const { outcome } = await invoke({ type: 'prompt', args });
      return outcome ?? 'failed';
    },
    steer: canSteer
      ? async (...args) => {
          await invoke({ type: 'steer', args });
        }
      : undefined,
    async cancel() {
      await invoke({ type: 'cancel' });
    },
    forkConversation: canFork
      ? async (cursor?: string) => {
          const { forkId } = await invoke({ type: 'fork', cursor });
          if (!forkId) {
            throw new Error('Claude Agent could not fork this conversation.');
          }
          return forkId;
        }
      : undefined,
    compact: canCompact
      ? async (instructions?: string) => {
          const { compaction } = await invoke({ type: 'compact', instructions });
          return compaction ?? {};
        }
      : undefined,
    async dispose() {
      stop(new Error('Claude Agent session closed.'));
      await closed.promise;
    },
  };
}

async function runSessionOp(
  config: Pick<ConnectionConfig, 'home' | 'apiKey' | 'testBaseUrl'>,
  cwd: string,
  op: { op: 'delete'; externalId: string } | { op: 'rename'; externalId: string; title: string },
): Promise<void> {
  const canonicalCwd = await realpath(cwd);
  const stateDirectory = await privateDirectory(config.home);
  const env = await environment(stateDirectory, config);
  const workerData = op.op === 'delete' ? { ...op, cwd: canonicalCwd, stateDirectory } : { ...op, cwd: canonicalCwd };
  const worker = new Worker(new URL('./session-ops-worker.js', import.meta.url), { env, execArgv: [], workerData });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error(`Claude Agent ${op.op} timed out.`));
    }, 15_000);
    timer.unref();
    worker.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    worker.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Claude Agent ${op.op} failed.`));
      }
    });
  });
}

export async function deleteClaudeConversation(options: { cwd: string; externalId: string }, config: Pick<ConnectionConfig, 'home' | 'apiKey' | 'testBaseUrl'>): Promise<void> {
  await runSessionOp(config, options.cwd, { op: 'delete', externalId: options.externalId });
}

export async function renameClaudeConversation(
  options: { cwd: string; externalId: string; title: string },
  config: Pick<ConnectionConfig, 'home' | 'apiKey' | 'testBaseUrl'>,
): Promise<void> {
  await runSessionOp(config, options.cwd, { op: 'rename', externalId: options.externalId, title: options.title });
}
