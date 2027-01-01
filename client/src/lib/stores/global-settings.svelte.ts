import type { GlobalSettingsFile, GetGlobalSettingsResponseData, PimoteCommand, PimoteResponse, ConversationHarnessDescriptor } from '@pimote/shared';
import { SvelteMap } from 'svelte/reactivity';
import { isFileGetData, isObject } from '../wire-guards.js';
import { connection } from './connection.svelte.js';
import { serverCapabilities } from './server-capabilities.svelte.js';

export type { GlobalSettingsFile } from '@pimote/shared';

export interface GlobalSettingsDraft extends GlobalSettingsFile {
  draft: string;
  exists: boolean;
  loaded: boolean;
  loading: boolean;
  saving: boolean;
  dirty: boolean;
  error: string | null;
}

export function isConfigurationFile(file: GlobalSettingsDraft): file is GlobalSettingsDraft & { kind: 'pi' | 'pimote' } {
  return file.kind === 'pi' || file.kind === 'pimote';
}

export type SettingsModel = NonNullable<GetGlobalSettingsResponseData['models']>[number];
export type GlobalSettingsTransport = (command: PimoteCommand) => Promise<PimoteResponse>;
export type BuiltInSettingsTab = 'user' | 'phone' | 'apps' | 'integrations' | 'federation' | 'browser-diagnostics';

type SettingsTab = BuiltInSettingsTab | { readonly path: string };

function createDraft(file: GlobalSettingsFile): GlobalSettingsDraft {
  return {
    ...file,
    draft: '',
    exists: false,
    loaded: false,
    loading: false,
    saving: false,
    dirty: false,
    error: null,
  };
}

function responseError(response: PimoteResponse, fallback: string): string {
  return response.error ?? fallback;
}

function isGlobalSettingsFile(value: unknown): value is GlobalSettingsFile {
  return isObject(value) && 'path' in value && typeof value.path === 'string' && 'label' in value && typeof value.label === 'string';
}

function isSettingsModel(value: unknown): value is SettingsModel {
  return (
    isObject(value) &&
    'provider' in value &&
    typeof value.provider === 'string' &&
    'id' in value &&
    typeof value.id === 'string' &&
    'name' in value &&
    typeof value.name === 'string'
  );
}

function isHarnessDescriptor(value: unknown): value is ConversationHarnessDescriptor {
  return isObject(value) && 'id' in value && typeof value.id === 'string' && 'label' in value && typeof value.label === 'string';
}

function isGlobalSettingsManifest(data: unknown): data is GetGlobalSettingsResponseData {
  return isObject(data) && 'files' in data && Array.isArray(data.files) && data.files.every(isGlobalSettingsFile);
}

/**
 * Client state for the Global settings dialog.
 *
 * Each opening takes a new manifest snapshot and restores the selected tab.
 * File contents load lazily, and drafts stay local to each opening.
 */
export class GlobalSettingsStore {
  open = $state(false);
  loading = $state(false);
  error = $state<string | null>(null);
  files = $state<Array<GlobalSettingsDraft>>([]);
  models = $state.raw<Array<SettingsModel>>([]);
  discardConfirmation = $state(false);

  #harnesses = $state.raw<ReadonlyArray<ConversationHarnessDescriptor> | null>(null);
  #tab = $state<SettingsTab | null>(null);
  private readonly send: GlobalSettingsTransport;
  private generation = 0;
  private baselines = new SvelteMap<string, string>();
  private editRevisions = new SvelteMap<string, number>();
  private fileLoads = new SvelteMap<string, Promise<void>>();

  constructor(send: GlobalSettingsTransport) {
    this.send = send;
  }

  get harnesses(): ReadonlyArray<ConversationHarnessDescriptor> {
    const source = this.#harnesses && this.#harnesses.length > 0 ? this.#harnesses : serverCapabilities.harnesses;
    if (source.length > 0) {
      if (this.models.length === 0) {
        return source;
      }
      return source.map((harness) => {
        if (harness.models && harness.models.length > 0) {
          return harness;
        }
        const matching = this.models.filter((model) => (model.harnessId ?? 'pi') === harness.id);
        return matching.length > 0 ? { ...harness, models: matching } : harness;
      });
    }
    if (this.models.length > 0) {
      return [{ id: 'pi', label: 'Pi', icon: 'pi', default: true, models: this.models }];
    }
    return [];
  }

  get activeBuiltInTab(): BuiltInSettingsTab | null {
    return this.open && typeof this.#tab === 'string' ? this.#tab : null;
  }

  get activePath(): string | null {
    const tab = this.#tab;
    return this.open && tab && typeof tab !== 'string' && this.findFile(tab.path) ? tab.path : null;
  }

  /** Open a fresh manifest snapshot. An open dialog never refreshes its tabs. */
  async loadManifest(): Promise<void> {
    if (this.open) {
      return;
    }

    const generation = ++this.generation;
    this.resetStateForOpening();
    this.open = true;
    this.loading = true;

    try {
      const response = await this.send({ type: 'get_global_settings' });
      if (generation !== this.generation) {
        return;
      }
      if (!response.success) {
        this.error = responseError(response, 'Failed to load settings files');
        return;
      }

      if (!isGlobalSettingsManifest(response.data)) {
        this.error = 'Invalid settings manifest';
        return;
      }
      const data = response.data;
      this.files = data.files.map(createDraft);
      this.models = Array.isArray(data.models) ? data.models.filter(isSettingsModel) : [];
      this.#harnesses = Array.isArray(data.harnesses) ? data.harnesses.filter(isHarnessDescriptor) : null;
      if (!this.activeBuiltInTab) {
        await this.select(this.activePath);
      }
    } catch (error) {
      if (generation !== this.generation) {
        return;
      }
      this.error = error instanceof Error ? error.message : 'Failed to load settings files';
    } finally {
      if (generation === this.generation) {
        this.loading = false;
      }
    }
  }

  selectBuiltInTab(tab: BuiltInSettingsTab): void {
    if (this.open) {
      this.#tab = tab;
    }
  }

  get configurationFiles() {
    return this.files.filter(isConfigurationFile);
  }

  /** Configuration shares one page, but each file retains its own draft and baseline. */
  async select(requestedPath: string | null): Promise<void> {
    if (!this.open) {
      return;
    }
    const entry = requestedPath === null ? (this.files.find((file) => file.kind === 'pimote') ?? this.files[0]) : this.findFile(requestedPath);
    if (!entry) {
      if (requestedPath === null) {
        this.#tab = null;
      }
      return;
    }

    this.#tab = { path: entry.path };
    const files = isConfigurationFile(entry) ? this.configurationFiles : [entry];
    await Promise.all(files.map((file) => this.ensureLoaded(file)));
  }

  async refreshNativeConfig(): Promise<void> {
    const file = this.files.find((item) => item.kind === 'pimote');
    if (file?.loaded && !file.dirty && !file.saving) {
      file.loaded = false;
      await this.ensureLoaded(file);
    }
  }

  private async ensureLoaded(entry: GlobalSettingsDraft): Promise<void> {
    const { path } = entry;
    if (entry.loaded) {
      return;
    }

    const existing = this.fileLoads.get(path);
    if (existing) {
      await existing;
      return;
    }

    const generation = this.generation;
    const load = this.loadFile(entry, generation);
    this.fileLoads.set(path, load);
    try {
      await load;
    } finally {
      if (this.fileLoads.get(path) === load) {
        this.fileLoads.delete(path);
      }
    }
  }

  /** Update one tab's draft while retaining its independent baseline. */
  edit(path: string, draft: string): void {
    const entry = this.findFile(path);
    if (!entry) {
      return;
    }

    if (entry.loaded) {
      entry.error = null;
    }
    entry.draft = draft;
    this.editRevisions.set(path, (this.editRevisions.get(path) ?? 0) + 1);
    entry.dirty = draft !== (this.baselines.get(path) ?? '');
  }

  revert(path: string): void {
    const saved = this.baselines.get(path);
    if (saved !== undefined) {
      this.edit(path, saved);
    }
  }

  /** Save a complete loaded draft for one file. */
  async save(path: string): Promise<boolean> {
    const entry = this.findFile(path);
    if (!this.open || !entry || !entry.loaded || entry.saving) {
      return false;
    }

    const generation = this.generation;
    const submittedDraft = entry.draft;
    entry.saving = true;
    entry.error = null;

    try {
      const response = await this.send({ type: 'file_put', path, content: submittedDraft });
      if (generation !== this.generation) {
        return false;
      }
      if (!response.success) {
        entry.error = responseError(response, 'Failed to save');
        return false;
      }

      this.baselines.set(path, submittedDraft);
      entry.exists = true;
      entry.dirty = entry.draft !== submittedDraft;
      entry.error = null;
      return true;
    } catch (error) {
      if (generation !== this.generation) {
        return false;
      }
      entry.error = error instanceof Error ? error.message : 'Failed to save';
      return false;
    } finally {
      if (generation === this.generation) {
        entry.saving = false;
      }
    }
  }

  hasDirtyDrafts(): boolean {
    return this.files.some((entry) => entry.dirty);
  }

  /** Close cleanly, or open the one discard-confirmation state when dirty. */
  close(otherUnsavedChanges = false): void {
    if (!this.open) {
      return;
    }
    if (otherUnsavedChanges || this.hasDirtyDrafts()) {
      this.discardConfirmation = true;
      return;
    }
    this.resetOpening();
  }

  keepEditing(): void {
    this.discardConfirmation = false;
  }

  discardAndClose(): void {
    if (!this.open) {
      this.discardConfirmation = false;
      return;
    }
    this.resetOpening();
  }

  private findFile(path: string): GlobalSettingsDraft | undefined {
    return this.files.find((entry) => entry.path === path);
  }

  private async loadFile(entry: GlobalSettingsDraft, generation: number): Promise<void> {
    const path = entry.path;
    const editRevision = this.editRevisions.get(path) ?? 0;
    entry.loading = true;
    entry.error = null;

    try {
      const response = await this.send({ type: 'file_get', path });
      if (generation !== this.generation) {
        return;
      }
      if (!response.success) {
        entry.error = responseError(response, 'Failed to read file');
        return;
      }

      if (!isFileGetData(response.data)) {
        entry.error = 'Invalid file response';
        return;
      }
      const data = response.data;

      const baseline = data.content;
      this.baselines.set(path, baseline);
      if ((this.editRevisions.get(path) ?? 0) === editRevision) {
        entry.draft = baseline;
      }
      entry.exists = data.exists;
      entry.loaded = true;
      entry.dirty = entry.draft !== baseline;
      entry.error = null;
    } catch (error) {
      if (generation !== this.generation) {
        return;
      }
      entry.error = error instanceof Error ? error.message : 'Failed to read file';
    } finally {
      if (generation === this.generation) {
        entry.loading = false;
      }
    }
  }

  private resetStateForOpening(): void {
    this.files = [];
    this.models = [];
    this.#harnesses = null;
    this.error = null;
    this.loading = false;
    this.discardConfirmation = false;
    this.baselines.clear();
    this.editRevisions.clear();
    this.fileLoads.clear();
  }

  private resetOpening(): void {
    this.generation += 1;
    this.open = false;
    this.resetStateForOpening();
  }
}

export const globalSettingsStore = new GlobalSettingsStore((command) => connection.send(command));
