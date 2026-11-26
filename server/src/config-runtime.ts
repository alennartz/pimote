import { watch } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import type { ServerCapabilitiesEvent } from '../../shared/dist/index.js';
import { normalizeTagSnippets, parseConfig } from './config.js';
import type { PimoteConfig } from './config.js';
import { resolveFilePath, writeEditableFile } from './file-edit.js';

export interface ConfigChangeEvent {
  previous: PimoteConfig;
  current: PimoteConfig;
}

export type ConfigChangeListener = (event: ConfigChangeEvent) => void | Promise<void>;

export interface ConfigRuntimeReader {
  read(path: string): Promise<string>;
  watch?(path: string, listener: () => void): () => void;
}

export interface ConfigRuntimeOptions {
  configPath: string;
  config: PimoteConfig;
  /** Optional authority for the active voice transport. */
  voiceAvailable?: boolean | (() => boolean);
  /** Optional authority for the active Apps gateway. */
  appsAvailable?: boolean | (() => boolean);
  /** Injectable file reader and watcher for deterministic tests. */
  reader?: ConfigRuntimeReader;
}

function cloneConfig(config: PimoteConfig): PimoteConfig {
  return {
    ...config,
    roots: [...config.roots],
    voice: config.voice ? { ...config.voice } : undefined,
    apps: config.apps ? { ...config.apps } : undefined,
    tagSnippets: normalizeTagSnippets(config.tagSnippets),
    settingsFiles: config.settingsFiles ? [...config.settingsFiles] : undefined,
  };
}

function hasVoiceTransport(config: PimoteConfig): boolean {
  return Boolean(config.voice?.speechmuxSignalUrl && config.voice?.speechmuxLlmWsUrl);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (isMissingFileError(error)) {
      return path;
    }
    throw error;
  }
}

function defaultWatchFile(path: string, listener: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const targetName = basename(path);
  const watcher = watch(dirname(path), { persistent: false }, (_event, filename) => {
    const changedName = filename === null || filename === undefined ? targetName : filename.toString();
    if (changedName !== targetName) {
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(listener, 25);
  });
  return () => {
    clearTimeout(timer);
    watcher.close();
  };
}

/** Native configuration validation, file watching, and effective runtime state. */
export class ConfigRuntime {
  private readonly configPath: string;
  private readonly startupConfig: PimoteConfig;
  private effectiveConfig: PimoteConfig;
  private readonly voiceAvailability: () => boolean;
  private readonly appsAvailability: () => boolean;
  private readonly reader: ConfigRuntimeReader;
  private readonly listeners = new Set<ConfigChangeListener>();
  private writeQueue: Promise<void> = Promise.resolve();
  private stopWatchers: Array<() => void> = [];

  constructor(options: ConfigRuntimeOptions) {
    this.configPath = resolveFilePath(options.configPath, homedir());
    this.startupConfig = cloneConfig(options.config);
    this.effectiveConfig = cloneConfig(options.config);
    this.reader = options.reader ?? {
      read: (path) => readFile(path, 'utf8'),
      watch: defaultWatchFile,
    };

    if (typeof options.voiceAvailable === 'function') {
      this.voiceAvailability = options.voiceAvailable;
    } else if (options.voiceAvailable !== undefined) {
      const voiceAvailable = options.voiceAvailable;
      this.voiceAvailability = () => voiceAvailable;
    } else {
      this.voiceAvailability = () => hasVoiceTransport(this.effectiveConfig);
    }

    if (typeof options.appsAvailable === 'function') {
      this.appsAvailability = options.appsAvailable;
    } else if (options.appsAvailable !== undefined) {
      const appsAvailable = options.appsAvailable;
      this.appsAvailability = () => appsAvailable;
    } else {
      this.appsAvailability = () => this.effectiveConfig.apps !== undefined;
    }
  }

  async isNativeConfig(path: string): Promise<boolean> {
    const resolvedPath = resolveFilePath(path, homedir());
    if (resolvedPath === this.configPath) {
      return true;
    }

    const [candidateIdentity, nativeIdentity] = await Promise.all([canonicalPath(resolvedPath), canonicalPath(this.configPath)]);
    return candidateIdentity === nativeIdentity;
  }

  validate(content: string): PimoteConfig {
    return parseConfig(content, this.configPath, homedir());
  }

  onChange(listener: ConfigChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private computeNextConfig(candidate: PimoteConfig): PimoteConfig {
    const next = cloneConfig(this.startupConfig);

    // Immediate hot-reload fields
    next.roots = [...candidate.roots];
    next.appName = candidate.appName;
    next.defaultTheme = candidate.defaultTheme ?? 'pimote/light';
    next.settingsFiles = candidate.settingsFiles ? [...candidate.settingsFiles] : undefined;
    next.tagSnippets = normalizeTagSnippets(candidate.tagSnippets);
    next.idleTimeout = candidate.idleTimeout;
    next.updateCheck = candidate.updateCheck;
    if (candidate.vapidPublicKey && candidate.vapidPrivateKey) {
      next.vapidPublicKey = candidate.vapidPublicKey;
      next.vapidPrivateKey = candidate.vapidPrivateKey;
    } else {
      next.vapidPublicKey = this.effectiveConfig.vapidPublicKey;
      next.vapidPrivateKey = this.effectiveConfig.vapidPrivateKey;
    }
    next.vapidEmail = candidate.vapidEmail;

    // Per-session / per-call snapshotted fields
    next.bufferSize = candidate.bufferSize;
    next.defaultInterpreterModel = candidate.defaultInterpreterModel;
    next.defaultWorkerModel = candidate.defaultWorkerModel;
    next.voice = candidate.voice ? { ...candidate.voice } : undefined;
    next.apps = candidate.apps ? { ...candidate.apps } : undefined;

    return next;
  }

  private warnStartupOnlyChanges(candidate: PimoteConfig): void {
    const startupOnly: Array<string> = [];
    if (candidate.port !== this.startupConfig.port) {
      startupOnly.push('port');
    }
    if (candidate.managerRoot !== this.startupConfig.managerRoot) {
      startupOnly.push('managerRoot');
    }
    if (startupOnly.length > 0) {
      console.warn(`[config] Change to startup-only field(s) (${startupOnly.join(', ')}) requires a server restart`);
    }
  }

  private async notifyListeners(previous: PimoteConfig, current: PimoteConfig): Promise<void> {
    for (const listener of Array.from(this.listeners)) {
      try {
        await listener({ previous: cloneConfig(previous), current: cloneConfig(current) });
      } catch (error) {
        console.warn('[config] Hot-reload listener failed:', error instanceof Error ? error.message : String(error));
      }
    }
  }

  apply(candidate: PimoteConfig): PimoteConfig {
    const previous = cloneConfig(this.effectiveConfig);
    const next = this.computeNextConfig(candidate);
    this.warnStartupOnlyChanges(candidate);
    this.effectiveConfig = next;
    const current = cloneConfig(this.effectiveConfig);
    if (JSON.stringify(previous) !== JSON.stringify(current)) {
      void this.notifyListeners(previous, current);
    }
    return current;
  }

  private async applyAndNotify(candidate: PimoteConfig): Promise<PimoteConfig> {
    const previous = cloneConfig(this.effectiveConfig);
    const next = this.computeNextConfig(candidate);
    this.warnStartupOnlyChanges(candidate);
    this.effectiveConfig = next;
    const current = cloneConfig(this.effectiveConfig);
    if (JSON.stringify(previous) !== JSON.stringify(current)) {
      await this.notifyListeners(previous, current);
    }
    return current;
  }

  snapshot(): PimoteConfig {
    return cloneConfig(this.effectiveConfig);
  }

  capabilities(): ServerCapabilitiesEvent {
    return {
      type: 'server_capabilities',
      voice: this.voiceAvailability(),
      apps: this.appsAvailability(),
      tagSnippets: this.effectiveConfig.tagSnippets ? [...this.effectiveConfig.tagSnippets] : [],
    };
  }

  /** Read and validate the native config file from disk, applying changes when valid. */
  reloadFromDisk(): Promise<PimoteConfig | null> {
    const operation = this.writeQueue.then(async (): Promise<PimoteConfig | null> => {
      try {
        const raw = await this.reader.read(this.configPath);
        const candidate = this.validate(raw);
        return await this.applyAndNotify(candidate);
      } catch (error) {
        console.warn(`[config] Ignoring invalid native config on disk (${this.configPath}):`, error instanceof Error ? error.message : String(error));
        return null;
      }
    });
    this.writeQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  /** Watch the native config file on disk and hot-reload on external edits. */
  async startWatching(): Promise<void> {
    if (this.stopWatchers.length > 0 || !this.reader.watch) {
      return;
    }
    const watchFn = this.reader.watch.bind(this.reader);
    const targets = new Set<string>([this.configPath]);
    try {
      targets.add(await canonicalPath(this.configPath));
    } catch {
      // Fall back to watching the configured path only.
    }
    for (const target of targets) {
      try {
        this.stopWatchers.push(watchFn(target, () => void this.reloadFromDisk()));
      } catch (error) {
        console.warn(`[config] Unable to watch ${target}:`, error instanceof Error ? error.message : String(error));
      }
    }
  }

  /** Stop watching the native config file. Idempotent. */
  close(): void {
    for (const stop of this.stopWatchers) {
      try {
        stop();
      } catch {
        /* ignore */
      }
    }
    this.stopWatchers = [];
  }

  /** Validate before writing, then apply and notify listeners. Ordinary files retain generic writes. */
  putFile(path: string, content: string): Promise<{ path: string }> {
    const operation = this.writeQueue.then(async () => {
      if (await this.isNativeConfig(path)) {
        const candidate = this.validate(content);
        const result = await writeEditableFile(path, content);
        await this.applyAndNotify(candidate);
        return result;
      }

      return writeEditableFile(path, content);
    });
    this.writeQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }
}
