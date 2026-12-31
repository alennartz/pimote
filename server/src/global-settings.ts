import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { GetGlobalSettingsResponseData, GlobalSettingsFile, ConversationHarnessDescriptor } from '../../shared/dist/index.js';
import { NATIVE_HARNESS_ID } from './conversation-features.js';

export interface GlobalSettingsCatalogOptions {
  home: string;
  agentDir: string;
  configPath: string;
  settingsFiles?: ReadonlyArray<string>;
  /** Paths already resolved by the Pimote extension host. */
  extensionFiles?: ReadonlyArray<string>;
}

function hasErrnoCode(error: unknown, codes: ReadonlyArray<string>): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' && codes.includes(error.code);
}

type ManifestEntry = Pick<GlobalSettingsFile, 'path' | 'kind'>;

/** Builds the global settings manifest. File contents travel separately via file-edit. */
export class GlobalSettingsCatalog {
  private readonly home: string;
  private readonly agentDir: string;
  private readonly configPath: string;
  private readonly settingsFiles: ReadonlyArray<string>;
  private readonly extensionFiles: ReadonlyArray<string>;

  constructor(options: GlobalSettingsCatalogOptions) {
    this.home = options.home;
    this.agentDir = options.agentDir;
    this.configPath = options.configPath;
    this.settingsFiles = [...(options.settingsFiles ?? [])];
    this.extensionFiles = [...(options.extensionFiles ?? [])];
  }

  async snapshot(modelRuntime?: Pick<ModelRuntime, 'getAvailableSnapshot'>, harnesses?: ReadonlyArray<ConversationHarnessDescriptor>): Promise<GetGlobalSettingsResponseData> {
    const entries: Array<ManifestEntry> = [];
    const knownIdentities = new Set<string>();

    for (const entry of this.declaredFiles()) {
      const identity = (await canonicalExistingPath(entry.path)) ?? entry.path;
      if (knownIdentities.has(identity)) {
        continue;
      }
      knownIdentities.add(identity);
      entries.push(entry);
    }

    const labels = makeLabels(entries.map(({ path }) => path));
    const files = entries.map((entry, index) => ({ ...entry, label: labels[index] }));

    if (harnesses) {
      const models: NonNullable<GetGlobalSettingsResponseData['models']> = [];
      const harnessesSnapshot: Array<ConversationHarnessDescriptor> = harnesses.map((harness) => {
        let harnessModels = harness.models;
        if (harnessModels === undefined && harness.id === NATIVE_HARNESS_ID && modelRuntime) {
          try {
            harnessModels = modelRuntime.getAvailableSnapshot().map(({ provider, id, name }) => ({ provider, id, name }));
          } catch {
            harnessModels = [];
          }
        }
        if (harnessModels) {
          for (const model of harnessModels) {
            models.push({
              provider: model.provider,
              id: model.id,
              name: model.name,
              harnessId: harness.id,
              harnessLabel: harness.label,
            });
          }
        }
        const clone: ConversationHarnessDescriptor = {
          id: harness.id,
          label: harness.label,
        };
        if (harness.icon !== undefined) {
          clone.icon = harness.icon;
        }
        if (harness.default !== undefined) {
          clone.default = harness.default;
        }
        if (harness.features !== undefined) {
          clone.features = [...harness.features];
        }
        if (harnessModels !== undefined) {
          clone.models = harnessModels.map((model) => ({ ...model }));
        }
        return clone;
      });
      return { files, models, harnesses: harnessesSnapshot };
    }

    if (!modelRuntime) {
      return { files };
    }
    try {
      const models = modelRuntime.getAvailableSnapshot().map(({ provider, id, name }) => ({ provider, id, name }));
      return { files, models };
    } catch {
      return { files, models: [] };
    }
  }

  private declaredFiles(): Array<ManifestEntry> {
    return [
      { path: join(this.agentDir, 'AGENTS.md'), kind: 'instructions' },
      { path: join(this.agentDir, 'settings.json'), kind: 'pi' },
      { path: this.configPath, kind: 'pimote' },
      ...this.settingsFiles.map((path) => ({ path: resolveConfiguredPath(path, this.configPath, this.home) })),
      ...this.extensionFiles.map((path) => ({ path })),
    ];
  }
}

/** Resolve a config-listed path without consulting the process working directory. */
function resolveConfiguredPath(path: string, configPath: string, home: string): string {
  if (path === '~') {
    return resolve(home);
  }
  if (path.startsWith('~/')) {
    return resolve(home, path.slice(2));
  }
  if (isAbsolute(path)) {
    return normalize(path);
  }
  return resolve(dirname(configPath), path);
}

/** Return the canonical identity for an existing target, or undefined when missing. */
async function canonicalExistingPath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    if (hasErrnoCode(error, ['ENOENT', 'ENOTDIR'])) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Produce labels from the shortest useful path suffix. Parent segments are
 * added only for labels that collide, while declaration order remains intact.
 */
function makeLabels(paths: ReadonlyArray<string>): Array<string> {
  const segments = paths.map(pathSegments);
  const depths = segments.map(() => 1);

  while (true) {
    const labels = segments.map((parts, index) => labelAtDepth(parts, depths[index]));
    const collisions = new Map<string, Array<number>>();
    labels.forEach((label, index) => {
      const indexes = collisions.get(label);
      if (indexes) {
        indexes.push(index);
      } else {
        collisions.set(label, [index]);
      }
    });

    let expanded = false;
    for (const indexes of collisions.values()) {
      if (indexes.length < 2) {
        continue;
      }
      for (const index of indexes) {
        if (depths[index] < segments[index].length) {
          depths[index] += 1;
          expanded = true;
        }
      }
    }
    if (!expanded) {
      return labels;
    }
  }
}

function pathSegments(path: string): Array<string> {
  const normalized = normalize(path);
  // `split` on the platform separator keeps labels readable and avoids ever
  // exposing the process-relative part of a configured path.
  const parts = normalized.split(sep).filter(Boolean);
  return parts.length > 0 ? parts : [normalized];
}

function labelAtDepth(parts: ReadonlyArray<string>, depth: number): string {
  return parts.slice(Math.max(0, parts.length - depth)).join('/');
}
