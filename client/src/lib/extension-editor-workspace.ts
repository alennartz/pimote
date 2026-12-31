export interface EditorWorkspaceKey {
  readonly conversationId: string;
  readonly requestId: string;
}

export interface EditorRequest {
  readonly key: EditorWorkspaceKey;
  readonly title?: string;
  readonly message?: string;
  readonly prefill?: string;
}

export type EditorAction = 'save' | 'cancel' | 'discard';

export type EditorWireAnswer = { value: string } | { cancelled: true };

export type EditorWorkspaceStatus = 'pending' | 'restoring' | 'answering';

export interface EditorWorkspaceRecord {
  readonly key: EditorWorkspaceKey;
  request: EditorRequest;
  value: string;
  readonly baseline: string;
  dirty: boolean;
  minimized: boolean;
  status: EditorWorkspaceStatus;
  readonly sequence: number;
}

export type EditorAnswerResult =
  { kind: 'submitted' } | { kind: 'needs-discard-confirmation' } | { kind: 'retryable' } | { kind: 'stale' } | { kind: 'ignored'; reason: 'unknown-workspace' | 'not-pending' };

export interface ExtensionEditorWorkspaceOptions {
  sendResponse: (key: EditorWorkspaceKey, answer: EditorWireAnswer) => Promise<boolean>;
  /** Return false when another pending extension request owns the modal slot. */
  isModalOwner?: (key: EditorWorkspaceKey) => boolean;
}

interface RestoreWindow {
  epoch: number;
  replayed: Set<string>;
  completed: boolean;
}

interface InternalWorkspace extends EditorWorkspaceRecord {
  attempt: number;
}

/**
 * Conversation-owned lifecycle for extension editor workspaces.
 *
 * This module owns request identity, replay retention, presentation selection,
 * and response-attempt races. The editor renderer owns the live CodeMirror
 * runtime and keeps it mounted while a record remains in this host.
 */
export class ExtensionEditorWorkspaceHost {
  private readonly workspacesByConversation = new Map<string, Map<string, InternalWorkspace>>();
  private readonly ordered: Array<InternalWorkspace> = [];
  private readonly restoreWindows = new Map<string, RestoreWindow>();
  private readonly listeners = new Set<() => void>();
  private readonly isModalOwner: (key: EditorWorkspaceKey) => boolean;
  private nextSequence = 0;
  private _viewedConversationId: string | null = null;

  constructor(private readonly options: ExtensionEditorWorkspaceOptions) {
    this.isModalOwner = options.isModalOwner ?? (() => true);
  }

  get viewedConversationId(): string | null {
    return this._viewedConversationId;
  }

  get workspaces(): ReadonlyArray<EditorWorkspaceRecord> {
    return this.ordered;
  }

  get active(): EditorWorkspaceRecord | null {
    const conversationId = this._viewedConversationId;
    if (conversationId === null) {
      return null;
    }
    return this.ordered.find((workspace) => workspace.key.conversationId === conversationId && workspace.status === 'pending' && this.isModalOwner(workspace.key)) ?? null;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Notify presentation consumers when an external modal owner changed. */
  refresh(): void {
    this.notify();
  }

  setViewedConversation(conversationId: string | null): void {
    this._viewedConversationId = conversationId;
    this.notify();
  }

  ingestRequest(request: EditorRequest): void {
    const existing = this.find(request.key);
    const restore = this.restoreWindows.get(request.key.conversationId);
    const requestKey = workspaceKeyId(request.key);
    if (restore) {
      restore.replayed.add(requestKey);
    }

    if (existing) {
      existing.request = { ...request, key: { ...request.key } };
      if (existing.status === 'restoring' || existing.status === 'answering') {
        existing.status = 'pending';
        existing.attempt += 1;
      }
      this.notify();
      return;
    }

    const prefill = request.prefill ?? '';
    const workspace: InternalWorkspace = {
      key: { ...request.key },
      request: { ...request, key: { ...request.key } },
      value: prefill,
      baseline: prefill,
      dirty: false,
      minimized: false,
      status: 'pending',
      sequence: this.nextSequence++,
      attempt: 0,
    };
    this.ordered.push(workspace);
    let conversationWorkspaces = this.workspacesByConversation.get(request.key.conversationId);
    if (!conversationWorkspaces) {
      conversationWorkspaces = new Map();
      this.workspacesByConversation.set(request.key.conversationId, conversationWorkspaces);
    }
    conversationWorkspaces.set(request.key.requestId, workspace);
    this.notify();
  }

  setMinimized(key: EditorWorkspaceKey, minimized: boolean): void {
    const workspace = this.find(key);
    if (workspace?.status !== 'pending' || workspace.minimized === minimized) {
      return;
    }
    workspace.minimized = minimized;
    this.notify();
  }

  getValue(key: EditorWorkspaceKey): string | undefined {
    return this.find(key)?.value;
  }

  setValue(key: EditorWorkspaceKey, value: string): void {
    const workspace = this.find(key);
    if (!workspace || workspace.status === 'answering') {
      return;
    }
    workspace.value = value;
    workspace.dirty = value !== workspace.baseline;
    this.notify();
  }

  async answer(key: EditorWorkspaceKey, action: EditorAction): Promise<EditorAnswerResult> {
    const workspace = this.find(key);
    if (!workspace) {
      return { kind: 'ignored', reason: 'unknown-workspace' };
    }
    if (workspace.status !== 'pending') {
      return { kind: 'ignored', reason: 'not-pending' };
    }
    if (action === 'cancel' && workspace.dirty) {
      return { kind: 'needs-discard-confirmation' };
    }

    const answer: EditorWireAnswer = action === 'save' ? { value: workspace.value } : { cancelled: true };
    workspace.status = 'answering';
    const attempt = ++workspace.attempt;
    this.notify();

    let accepted: boolean;
    try {
      accepted = await this.options.sendResponse(workspace.key, answer);
    } catch {
      accepted = false;
    }

    if (this.find(key) !== workspace || workspace.attempt !== attempt || workspace.status !== 'answering') {
      return { kind: 'stale' };
    }
    if (!accepted) {
      workspace.status = 'pending';
      this.notify();
      return { kind: 'retryable' };
    }

    this.remove(workspace);
    return { kind: 'submitted' };
  }

  resolved(key: EditorWorkspaceKey): void {
    const workspace = this.find(key);
    if (workspace) {
      this.remove(workspace);
    } else {
      this.notify();
    }
  }

  restoreStarted(conversationId: string): void {
    const previous = this.restoreWindows.get(conversationId);
    const restore: RestoreWindow = {
      epoch: (previous?.epoch ?? 0) + 1,
      replayed: new Set(),
      completed: false,
    };
    this.restoreWindows.set(conversationId, restore);
    for (const workspace of this.conversationWorkspaces(conversationId)) {
      workspace.status = 'restoring';
      workspace.attempt += 1;
    }
    this.notify();
  }

  /** The wire event is not the prune barrier. Replay can follow it. */
  restoreCompleted(conversationId: string): void {
    const restore = this.restoreWindows.get(conversationId);
    if (!restore) {
      return;
    }
    restore.completed = true;
    this.notify();
  }

  /** Called after the matching open_conversation response has arrived. */
  restoreBarrier(conversationId: string): void {
    const restore = this.restoreWindows.get(conversationId);
    if (!restore) {
      return;
    }
    for (const workspace of this.conversationWorkspaces(conversationId)) {
      if (!restore.replayed.has(workspaceKeyId(workspace.key))) {
        this.remove(workspace, false);
      } else if (workspace.status === 'restoring') {
        workspace.status = 'pending';
      }
    }
    this.restoreWindows.delete(conversationId);
    this.notify();
  }

  conversationClosed(conversationId: string): void {
    for (const workspace of this.conversationWorkspaces(conversationId)) {
      this.remove(workspace, false);
    }
    this.restoreWindows.delete(conversationId);
    this.notify();
  }

  conversationReplaced(oldConversationId: string, _newConversationId: string): void {
    this.conversationClosed(oldConversationId);
  }

  private conversationWorkspaces(conversationId: string): ReadonlyArray<InternalWorkspace> {
    return [...(this.workspacesByConversation.get(conversationId)?.values() ?? [])];
  }

  private find(key: EditorWorkspaceKey): InternalWorkspace | undefined {
    return this.workspacesByConversation.get(key.conversationId)?.get(key.requestId);
  }

  private remove(workspace: InternalWorkspace, notify = true): void {
    const conversationWorkspaces = this.workspacesByConversation.get(workspace.key.conversationId);
    if (conversationWorkspaces?.get(workspace.key.requestId) !== workspace) {
      return;
    }
    conversationWorkspaces.delete(workspace.key.requestId);
    if (conversationWorkspaces.size === 0) {
      this.workspacesByConversation.delete(workspace.key.conversationId);
    }
    const index = this.ordered.indexOf(workspace);
    if (index >= 0) {
      this.ordered.splice(index, 1);
    }
    if (notify) {
      this.notify();
    }
  }

  private notify(): void {
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }
}

export function workspaceKeyId(key: EditorWorkspaceKey): string {
  return JSON.stringify([key.conversationId, key.requestId]);
}
