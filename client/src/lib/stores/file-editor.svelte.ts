import { isInstructionVariantName } from '@pimote/shared';
import type { PimoteCommand, PimoteResponse } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { isFileGetData, isObject } from '../wire-guards.js';

export type SendCommand = (command: PimoteCommand) => Promise<PimoteResponse>;

class EditorFile {
  readonly name: string;
  loading = $state(false);
  loaded = $state(false);
  exists = $state(false);
  resolvedPath = $state<string | null>(null);
  content = $state('');
  error = $state<string | null>(null);
  private baseline = $state('');
  dirty = $derived(this.content !== this.baseline);

  constructor(
    readonly path: string,
    readonly title: string,
    private readonly missing: 'create' | 'error',
  ) {
    this.name = path.split('/').at(-1) || path;
  }

  async load(send: SendCommand): Promise<void> {
    if (this.loaded || this.loading) {
      return;
    }
    this.loading = true;
    this.error = null;
    try {
      const response = await send({ type: 'file_get', path: this.path });
      if (!response.success || !isFileGetData(response.data)) {
        this.error = response.error ?? 'Failed to read file';
        return;
      }
      const data = response.data;
      if (!data.exists && this.missing === 'error') {
        this.error = 'File not found.';
        return;
      }
      this.exists = data.exists;
      this.content = data.content;
      this.baseline = data.content;
      this.resolvedPath = data.path;
      this.loaded = true;
    } catch (error) {
      this.error = error instanceof Error ? error.message : 'Failed to read file';
    } finally {
      this.loading = false;
    }
  }

  async save(send: SendCommand): Promise<void> {
    const content = this.content;
    this.error = null;
    try {
      const response = await send({ type: 'file_put', path: this.path, content });
      if (!response.success) {
        this.error = response.error ?? 'Failed to save';
        return;
      }
      this.exists = true;
      this.baseline = content;
    } catch (error) {
      this.error = error instanceof Error ? error.message : 'Failed to save';
    }
  }
}

/** Each opening owns fresh file objects, so late reads and writes cannot change a subsequent opening. */
export class FileEditorStore {
  open = $state(false);
  saving = $state(false);
  files = $state<Array<EditorFile>>([]);
  private active = $state<EditorFile | null>(null);
  private discoveryError = $state<string | null>(null);
  loading = $derived(this.active?.loading ?? false);
  loaded = $derived(this.active?.loaded ?? false);
  exists = $derived(this.active?.exists ?? false);
  path = $derived(this.active?.path ?? null);
  resolvedPath = $derived(this.active?.resolvedPath ?? null);
  title = $derived(this.active?.title ?? '');
  error = $derived(this.active?.error ?? this.discoveryError);
  dirty = $derived(this.files.some((file) => file.dirty));
  tabbed = $derived(this.files.length > 1);
  canSave = $derived(this.tabbed ? this.dirty : this.loaded);

  constructor(private readonly send: SendCommand) {}

  get content(): string {
    return this.active?.content ?? '';
  }

  set content(value: string) {
    if (this.active?.loaded) {
      this.active.content = value;
    }
  }

  async openLinkedFile(path: string): Promise<void> {
    if (this.dirty || this.saving) {
      return;
    }
    await this.openFile(path, path.split('/').at(-1) || path, 'error');
  }

  async openFile(path: string, title: string, missing: 'create' | 'error' = 'create'): Promise<void> {
    const file = new EditorFile(path, title, missing);
    this.files = [file];
    this.active = file;
    this.discoveryError = null;
    this.saving = false;
    this.open = true;
    await file.load(this.send);
  }

  async openWorkspaceInstructions(workspacePath: string, workspaceName?: string, durable = false): Promise<void> {
    if (!workspacePath || this.dirty || this.saving) {
      return;
    }
    const root = workspacePath.replace(/\/+$/, '');
    const name = workspaceName ?? (root.split('/').at(-1) || workspacePath);
    if (durable) {
      return this.openFile(`${root}/SOUL.md`, `SOUL.md — ${name}`);
    }
    const base = this.openFile(`${root}/AGENTS.md`, `AGENTS.md — ${name}`);
    await Promise.all([base, this.discoverVariants(root, name)]);
  }

  private async discoverVariants(root: string, name: string): Promise<void> {
    const files = this.files;
    try {
      const { success, data } = await this.send({ type: 'list_instruction_variants', workspacePath: root || '/' });
      if (!success || !isObject(data) || !('names' in data) || !Array.isArray(data.names) || !data.names.every(isInstructionVariantName)) {
        throw new Error('Invalid instruction variants');
      }
      // eslint-disable-next-line svelte/prefer-svelte-reactivity -- deduplicate this response only
      for (const variant of new Set(data.names)) {
        files.push(new EditorFile(`${root}/${variant}`, `${variant} — ${name}`, 'error'));
      }
    } catch {
      if (files === this.files) {
        this.discoveryError = 'Could not list AGENTS.md variants.';
      }
    }
  }

  async select(path: string): Promise<void> {
    const file = this.files.find((candidate) => candidate.path === path);
    if (!file || this.saving) {
      return;
    }
    this.active = file;
    await file.load(this.send);
  }

  /** Save only loaded drafts. A partial failure keeps failed and newer edits available for retry. */
  async save(): Promise<boolean> {
    if (!this.open || this.saving || !this.canSave) {
      return false;
    }
    const files = this.files;
    const targets = files.filter((file) => file.loaded && (!this.tabbed || file.dirty));
    this.saving = true;
    await Promise.all(targets.map((file) => file.save(this.send)));
    const failed = targets.find((file) => file.error !== null);
    if (files === this.files) {
      this.saving = false;
      if (failed) {
        this.active = failed;
      } else if (!this.dirty) {
        this.close();
      }
    }
    return !failed;
  }

  close(): void {
    this.files = [];
    this.active = null;
    this.discoveryError = null;
    this.saving = false;
    this.open = false;
  }
}

export const fileEditorStore = new FileEditorStore((command) => connection.send(command));
