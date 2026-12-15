import type { PimoteCommand, PimoteResponse } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { isFileGetData } from '../wire-guards.js';

/** Wire transport seam — the store talks to the server through this alone. */
export type SendCommand = (command: PimoteCommand) => Promise<PimoteResponse>;

/**
 * Shared editor for linked text files and workspace instructions.
 * File reads/writes are last-write-wins `file_get` /
 * `file_put` round trips; `close()` is unconditional — the unsaved-changes
 * confirmation is the dialog's concern.
 */
export class FileEditorStore {
  open = $state(false);
  loading = $state(false);
  /** True only after a completed successful load; saves are refused until then. */
  loaded = $state(false);
  saving = $state(false);
  exists = $state(false);
  path = $state<string | null>(null);
  resolvedPath = $state<string | null>(null);
  title = $state('');
  content = $state('');
  error = $state<string | null>(null);

  /** Baseline of the last loaded/saved content; `dirty` means unsaved edits. */
  private baseline = $state('');
  /** Identifies the open file while reads and writes are pending. */
  private generation = 0;

  constructor(private readonly send: SendCommand) {}

  get dirty(): boolean {
    return this.content !== this.baseline;
  }

  async openLinkedFile(path: string): Promise<void> {
    if (this.dirty || this.saving) {
      return;
    }
    await this.openFile(path, path.split('/').at(-1) || path, 'error');
  }

  async openFile(path: string, title: string, missing: 'create' | 'error' = 'create'): Promise<void> {
    const generation = ++this.generation;
    this.resetFileState();
    this.open = true;
    this.loading = true;
    this.path = path;
    this.title = title;
    await this.loadFile(path, generation, missing);
  }

  /** Opens the instructions file belonging to this workspace, never a relative server-cwd target. */
  async openWorkspaceInstructions(workspacePath: string, workspaceName?: string): Promise<void> {
    if (!workspacePath) {
      return;
    }
    const path = `${workspacePath.replace(/\/+$/, '')}/AGENTS.md`;
    const name = workspaceName ?? workspacePath.split('/').filter(Boolean).at(-1) ?? workspacePath;
    await this.openFile(path, `AGENTS.md — ${name}`);
  }

  /** Saves the submitted draft. Closes on success unless newer edits remain. */
  async save(): Promise<boolean> {
    const path = this.path;
    // `loaded` is the truncation guard: after a failed or unfinished load
    // `content` is '' and saving would empty an existing file.
    if (!this.open || this.saving || !this.loaded || path === null) {
      return false;
    }
    this.saving = true;
    this.error = null;
    const generation = this.generation;
    const content = this.content;
    let saveError: string | null = null;
    try {
      const response = await this.send({ type: 'file_put', path, content });
      if (!response.success) {
        saveError = response.error ?? 'Failed to save';
      }
    } catch (error) {
      saveError = error instanceof Error ? error.message : 'Failed to save';
    }
    if (generation === this.generation) {
      this.saving = false;
      this.error = saveError;
      if (saveError === null) {
        this.exists = true;
        this.baseline = content;
        if (!this.dirty) {
          this.close();
        }
      }
    }
    return saveError === null;
  }

  /** Closes the dialog and resets all per-file state. */
  close(): void {
    this.generation += 1;
    this.resetFileState();
    this.open = false;
  }

  /** Per-file dialog state, shared by openFile and close so the two can't drift. */
  private resetFileState(): void {
    this.loading = false;
    this.saving = false;
    this.loaded = false;
    this.exists = false;
    this.path = null;
    this.resolvedPath = null;
    this.title = '';
    this.content = '';
    this.baseline = '';
    this.error = null;
  }

  private async loadFile(path: string, generation: number, missing: 'create' | 'error'): Promise<void> {
    try {
      const response = await this.send({ type: 'file_get', path });
      if (generation !== this.generation) {
        return;
      }
      if (!response.success) {
        this.error = response.error ?? 'Failed to read file';
        return;
      }
      if (!isFileGetData(response.data)) {
        this.error = 'Failed to read file';
        return;
      }
      const data = response.data;
      if (!data.exists && missing === 'error') {
        this.error = 'File not found.';
        return;
      }
      this.exists = data.exists;
      this.content = data.content;
      this.baseline = data.content;
      this.resolvedPath = data.path;
      this.loaded = true;
    } catch (error) {
      if (generation !== this.generation) {
        return;
      }
      this.error = error instanceof Error ? error.message : 'Failed to read file';
    } finally {
      if (generation === this.generation) {
        this.loading = false;
      }
    }
  }
}

export const fileEditorStore = new FileEditorStore((command) => connection.send(command));
