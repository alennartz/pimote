import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createJiti } from 'jiti';
import type { ExternalHarness, PimoteExtension, PimoteExtensionContext, PimoteConversationArchivedHandler, PimoteShutdownHandler, WorkItemSource } from '@pimote/sdk/pimote';
import { sdkRuntimeAliases } from './sdk-runtime-aliases.js';
import type {
  PimoteConfiguredPackage,
  PimoteExtensionHost,
  PimoteExtensionHostOptions,
  PimoteExtensionRegistry,
  PimoteExtensionDiagnostic,
  PimoteExtensionModule,
} from './types.js';

export type {
  PimoteConfiguredPackage,
  PimoteExtensionDiagnostic,
  PimoteExtensionHost,
  PimoteExtensionHostOptions,
  PimoteExtensionModule,
  PimoteExtensionRegistry,
  PimotePackageManager,
  PimotePackageScope,
} from './types.js';

const MODULE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']);

type Manifest = { main?: string; pimote?: { extensions?: Array<string> } };

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string';
}

function isManifest(value: unknown): value is Manifest {
  return typeof value === 'object' && value !== null;
}

/** A discovered entry whose default export is a factory, checked before invocation. */
function isPimoteExtensionModule(value: unknown): value is PimoteExtensionModule & { default: PimoteExtension } {
  return typeof value === 'object' && value !== null && 'default' in value && typeof value.default === 'function';
}

async function readManifest(directory: string): Promise<Manifest | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(directory, 'package.json'), 'utf8');
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'ENOENT') {
      throw error;
    }
    return undefined;
  }
  const parsed: unknown = JSON.parse(raw);
  return isManifest(parsed) ? parsed : undefined;
}

async function directoryEntry(directory: string): Promise<string | undefined> {
  const manifest = await readManifest(directory);
  if (typeof manifest?.main === 'string') {
    return resolve(directory, manifest.main);
  }
  for (const name of ['index.ts', 'index.js', 'index.mjs', 'index.cjs', 'index.mts', 'index.cts']) {
    try {
      if ((await stat(join(directory, name))).isFile()) {
        return join(directory, name);
      }
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') {
        throw error;
      }
    }
  }
  return undefined;
}

async function discoverEntries(options: PimoteExtensionHostOptions, diagnostics: Array<PimoteExtensionDiagnostic>): Promise<Array<string>> {
  const paths: Array<string> = [];
  try {
    const entries = await readdir(options.extensionDirectory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = resolve(options.extensionDirectory, entry.name);
      try {
        if (entry.isFile() && MODULE_EXTENSIONS.has(extname(entry.name))) {
          paths.push(path);
        } else if (entry.isDirectory()) {
          const module = await directoryEntry(path);
          if (module) {
            paths.push(module);
          }
        }
      } catch (error) {
        diagnostics.push({ path, message: String(error) });
      }
    }
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'ENOENT') {
      diagnostics.push({ path: options.extensionDirectory, message: String(error) });
    }
  }
  if (options.packageManager) {
    let configuredPackages: ReadonlyArray<PimoteConfiguredPackage> = [];
    try {
      configuredPackages = options.packageManager.listConfiguredPackages();
    } catch (error) {
      diagnostics.push({ path: '<package-manager>', message: String(error) });
    }
    for (const pkg of configuredPackages) {
      if (pkg.scope !== 'user') {
        continue;
      }
      let root: string | undefined;
      try {
        root = options.packageManager.getInstalledPath(pkg.source, pkg.scope);
      } catch (error) {
        diagnostics.push({ path: pkg.source, message: String(error) });
        continue;
      }
      if (!root) {
        continue;
      }
      try {
        const manifest = await readManifest(root);
        const entries = manifest?.pimote?.extensions;
        if (entries === undefined) {
          continue;
        }
        if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string')) {
          throw new Error('pimote.extensions must be a string array');
        }
        for (const entry of entries) {
          paths.push(resolve(root, entry));
        }
      } catch (error) {
        diagnostics.push({ path: join(root, 'package.json'), message: String(error) });
      }
    }
  }
  return [...new Set(paths)];
}

type Subscription = [event: 'shutdown', handler: PimoteShutdownHandler] | [event: 'conversation_archived', handler: PimoteConversationArchivedHandler];

type Registration = {
  path: string;
  subscription: Subscription;
  active: boolean;
  owner: Runtime;
};

function describeExtensionError(error: unknown): string {
  try {
    return String(error);
  } catch {
    return 'Unprintable error';
  }
}

async function invokeArchiveHandler(extensionPath: string, handler: PimoteConversationArchivedHandler, transcriptPath: string): Promise<void> {
  try {
    await handler(transcriptPath);
  } catch (error) {
    console.warn(`[pimote-extensions] ${extensionPath}: conversation archive handler failed: ${describeExtensionError(error)}`);
  }
}

class Runtime {
  readonly sources: Array<PimoteExtensionRegistry['sources'][number]> = [];
  readonly settingsFiles: Array<string> = [];
  readonly themeFiles: Array<string> = [];
  readonly harnesses = new Map<string, ExternalHarness>();
  readonly workItemSources = new Map<string, WorkItemSource>();
  readonly diagnostics: Array<PimoteExtensionDiagnostic> = [];
  readonly handlers: Array<Registration> = [];
  active = true;

  context(
    path: string,
    registered: Runtime,
    additionalExtensionPaths: PimoteExtensionContext['conversations']['additionalExtensionPaths'] = async () => [],
  ): PimoteExtensionContext {
    return {
      workItems: {
        registerSource: (source) => {
          if (!this.active) {
            return;
          }
          const id = source?.id;
          if (typeof id !== 'string' || !id.trim() || typeof source.start !== 'function' || (source.onEvent !== undefined && typeof source.onEvent !== 'function')) {
            throw new Error('Invalid work item source');
          }
          if (id === 'local') {
            throw new Error('Work item source ID "local" is reserved');
          }
          if (this.workItemSources.has(id) || registered.workItemSources.has(id)) {
            throw new Error(`Duplicate work item source ID "${id}"`);
          }
          this.workItemSources.set(id, Object.freeze({ id, start: source.start.bind(source), onEvent: source.onEvent?.bind(source) }));
        },
      },
      workspaces: {
        registerSource: (source) => {
          if (!this.active) {
            return;
          }
          if (
            !source ||
            typeof source.id !== 'string' ||
            !source.id.trim() ||
            typeof source.list !== 'function' ||
            (source.onWorkspaceOpen !== undefined && typeof source.onWorkspaceOpen !== 'function')
          ) {
            throw new Error('Invalid workspace source');
          }
          this.sources.push(source);
        },
      },
      settings: {
        registerFile: (file) => {
          if (!this.active) {
            return;
          }
          if (typeof file !== 'string' || !file.trim()) {
            throw new Error('Invalid settings file path');
          }
          const expanded = file === '~' ? homedir() : file.startsWith('~/') ? join(homedir(), file.slice(2)) : file;
          this.settingsFiles.push(resolve(dirname(path), expanded));
        },
      },
      themes: {
        registerFile: (file) => {
          if (!this.active) {
            return;
          }
          if (typeof file !== 'string' || !file.trim()) {
            throw new Error('Invalid theme file path');
          }
          const expanded = file === '~' ? homedir() : file.startsWith('~/') ? join(homedir(), file.slice(2)) : file;
          this.themeFiles.push(resolve(dirname(path), expanded));
        },
      },
      conversations: {
        registerHarness: (harness) => {
          if (!this.active) {
            return;
          }
          if (
            !harness ||
            typeof harness.id !== 'string' ||
            !harness.id.trim() ||
            typeof harness.label !== 'string' ||
            !harness.label.trim() ||
            typeof harness.open !== 'function'
          ) {
            throw new Error('Invalid external harness');
          }
          const { id } = harness;
          if (id === 'pi') {
            throw new Error('External harness ID "pi" is reserved');
          }
          if (this.harnesses.has(id) || registered.harnesses.has(id)) {
            throw new Error(`Duplicate external harness ID "${id}"`);
          }
          this.harnesses.set(id, harness);
        },
        additionalExtensionPaths,
      },
      on: (...subscription: Subscription) => {
        if (!this.active) {
          return () => {};
        }
        const [event, handler] = subscription;
        if (event === 'conversation_archived') {
          if (typeof handler !== 'function') {
            throw new Error('Invalid conversation archive handler');
          }
        } else if (event !== 'shutdown' || typeof handler !== 'function') {
          throw new Error('Invalid shutdown handler');
        }
        const registration: Registration = { path, subscription, active: true, owner: this };
        this.handlers.push(registration);
        return () => {
          registration.active = false;
          registration.owner.removeHandler(registration);
        };
      },
    };
  }

  /** Publish one successfully initialized entry into this runtime. */
  commit(entry: Runtime): void {
    if (!this.active || !entry.active) {
      return;
    }
    this.sources.push(...entry.sources);
    for (const [id, source] of entry.workItemSources) {
      this.workItemSources.set(id, source);
    }
    this.settingsFiles.push(...entry.settingsFiles);
    this.themeFiles.push(...entry.themeFiles);
    for (const [id, harness] of entry.harnesses) {
      this.harnesses.set(id, harness);
    }
    for (const registration of entry.handlers) {
      registration.owner = this;
      this.handlers.push(registration);
    }
    entry.handlers.length = 0;
    entry.active = false;
  }

  /** Seal a staged entry after a failed factory or a completed commit. */
  seal(): void {
    this.active = false;
  }

  notifyConversationArchived(transcriptPath: string): void {
    if (!this.active) {
      return;
    }
    const subscribers = this.handlers.filter(({ subscription }) => subscription[0] === 'conversation_archived');
    if (subscribers.length === 0) {
      return;
    }
    setImmediate(() => {
      for (const registration of subscribers) {
        const [event, handler] = registration.subscription;
        if (this.active && registration.active && event === 'conversation_archived') {
          void invokeArchiveHandler(registration.path, handler, transcriptPath);
        }
      }
    });
  }

  private removeHandler(registration: Registration): void {
    const index = this.handlers.indexOf(registration);
    if (index >= 0) {
      this.handlers.splice(index, 1);
    }
  }

  snapshot(): PimoteExtensionRegistry {
    return {
      sources: [...this.sources],
      workItemSources: [...this.workItemSources.values()],
      settingsFiles: [...this.settingsFiles],
      themeFiles: [...this.themeFiles],
      harnesses: [...this.harnesses.values()],
      diagnostics: this.diagnostics.map((diagnostic) => ({ ...diagnostic })),
    };
  }

  async stop(): Promise<ReadonlyArray<PimoteExtensionDiagnostic>> {
    this.active = false;
    const shutdownDiagnostics: Array<PimoteExtensionDiagnostic> = [];
    for (const registration of Array.from(this.handlers)) {
      const [event, handler] = registration.subscription;
      if (!registration.active || event !== 'shutdown') {
        continue;
      }
      registration.active = false;
      try {
        await handler();
      } catch (error) {
        const diagnostic = { path: registration.path, message: describeExtensionError(error) };
        this.diagnostics.push(diagnostic);
        shutdownDiagnostics.push(diagnostic);
      }
    }
    this.handlers.length = 0;
    return shutdownDiagnostics;
  }
}

class ExtensionHost implements PimoteExtensionHost {
  private runtime: Runtime | undefined;
  private lifecycle: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: PimoteExtensionHostOptions) {}

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycle.then(operation);
    this.lifecycle = result.catch(() => undefined);
    return result;
  }

  start(): Promise<PimoteExtensionRegistry> {
    return this.serialize(() => (this.runtime ? Promise.resolve(this.runtime.snapshot()) : this.replaceRuntime()));
  }

  reload(): Promise<PimoteExtensionRegistry> {
    return this.serialize(() => this.replaceRuntime());
  }

  get harnesses(): ReadonlyArray<ExternalHarness> {
    return this.runtime ? [...this.runtime.harnesses.values()] : [];
  }

  getRegistry(): PimoteExtensionRegistry {
    return this.runtime?.snapshot() ?? { sources: [], workItemSources: [], settingsFiles: [], themeFiles: [], harnesses: [], diagnostics: [] };
  }

  notifyConversationArchived(transcriptPath: string): void {
    this.runtime?.notifyConversationArchived(transcriptPath);
  }

  shutdown(): Promise<void> {
    return this.serialize(async () => {
      await this.options.workItems?.stopSources();
      const diagnostics = (await this.runtime?.stop()) ?? [];
      for (const diagnostic of diagnostics) {
        console.warn(`[pimote-extensions] ${diagnostic.path}: ${diagnostic.message}`);
      }
      this.runtime = undefined;
    });
  }

  private async replaceRuntime(): Promise<PimoteExtensionRegistry> {
    await this.options.workItems?.stopSources();
    const shutdownDiagnostics = (await this.runtime?.stop()) ?? [];
    const runtime = new Runtime();
    runtime.diagnostics.push(...shutdownDiagnostics);
    try {
      const entries = await discoverEntries(this.options, runtime.diagnostics);
      const jiti = createJiti(import.meta.url, {
        moduleCache: false,
        fsCache: false,
        tryNative: false,
        alias: sdkRuntimeAliases(['@pimote/sdk/pimote']),
      });
      for (const path of entries) {
        const entryRuntime = new Runtime();
        try {
          const module = await jiti.evalModule(await readFile(path, 'utf8'), { filename: path, async: true, forceTranspile: true });
          if (!isPimoteExtensionModule(module)) {
            throw new Error('Pimote extension must export a default factory');
          }
          await module.default(entryRuntime.context(path, runtime, this.options.additionalExtensionPaths));
          runtime.commit(entryRuntime);
        } catch (error) {
          const cleanupDiagnostics = await entryRuntime.stop();
          entryRuntime.seal();
          runtime.diagnostics.push(...cleanupDiagnostics, { path, message: String(error) });
        }
      }
    } catch (error) {
      runtime.diagnostics.push({ path: this.options.extensionDirectory, message: String(error) });
    }
    this.runtime = runtime;
    this.options.workItems?.installSources([...runtime.workItemSources.values()]);
    return runtime.snapshot();
  }
}

export function createPimoteExtensionHost(options: PimoteExtensionHostOptions): PimoteExtensionHost {
  return new ExtensionHost(options);
}
