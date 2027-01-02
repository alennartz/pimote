import type { WorkspaceSource } from '../workspaces/types.js';
import type { WorkItemSource } from './work-items.js';

export type * from './work-items.js';

export interface ExternalHarness {
  id: string;
  label: string;
  /** Optional inline SVG markup or built-in icon identifier for the UI. */
  icon?: string;
  open(options: ExternalHarnessOpenOptions): Promise<ExternalHarnessSession>;
  /** Offer the harness default before any specific models are discovered. */
  supportsDefaultModel?: boolean;
  /** Optionally discover available models without opening a conversation. */
  listModels?(): Promise<ReadonlyArray<ExternalModel>>;
  /** Permanently remove the harness's stored conversation when supported. */
  deleteConversation?(options: { cwd: string; externalId: string }): Promise<void>;
  /** Persist a renamed conversation title in the harness's own store when supported. */
  renameConversation?(options: { cwd: string; externalId: string; title: string }): Promise<void>;
}

export interface ExternalHarnessOpenOptions {
  cwd: string;
  /** If supplied, reopen this conversation or throw. Never create a replacement. */
  externalId?: string;
  /** Preferred model ID when starting a new conversation. */
  modelId?: string;
  /** Preferred thinking level ID for the selected model on a new conversation. */
  thinkingLevel?: string;
  signal: AbortSignal;
  mcpServers: ReadonlyArray<ExternalMcpServer>;
  /** Conversation-scoped environment variables supplied by Pimote (for example AGENT_BROWSER_*). */
  env?: Readonly<Record<string, string>>;
  /** Pimote host instructions to append to the harness's native system prompt when supported. */
  instructions?: string;
  /** Emit live updates only. Pimote stores and replays the display history. */
  emit(event: ExternalHarnessEvent): void;
  /** Ask the attached observers to select one answer. An absent result means dismissed. */
  askQuestion?(question: ExternalQuestion): Promise<string | undefined>;
  onExit(message: string): void;
}

export interface ExternalHarnessSession {
  externalId: string;
  /** Harness title. Undefined means unknown, and null means cleared. */
  readonly title?: string | null;
  /** Omit when the harness does not offer model selection. */
  models?: {
    snapshot(): ExternalModelSelection | undefined;
    select(modelId: string): Promise<void>;
  };
  /** Omit when the harness does not offer thinking level selection. */
  thinking?: {
    snapshot(): ExternalModelSelection | undefined;
    select(levelId: string): Promise<void>;
  };
  /** Only true when the harness accepts images in prompts. */
  acceptsImages?: boolean;
  /** True if the harness reads the workspace's AGENTS.md as instructions. */
  readsFolderInstructions?: boolean;
  /** True if the harness can use literal @path references in prompts. */
  acceptsFileReferences?: boolean;
  /** Commands the harness accepts as ordinary slash-prefixed prompts. */
  readonly promptCommands?: ReadonlyArray<ExternalPromptCommand>;
  /** True if prompt can include other user messages as context in the same turn. */
  acceptsPromptContext?: boolean;
  prompt(text: string, images?: ReadonlyArray<ExternalImage>, context?: ReadonlyArray<ExternalPromptContext>): Promise<ExternalTurnOutcome>;
  /** Inject a user message into the currently running turn. Omit when unsupported. */
  steer?(text: string, images?: ReadonlyArray<ExternalImage>): Promise<void>;
  cancel(): Promise<void>;
  /** True when forkConversation accepts an earlier message fork cursor emitted via fork_cursor. */
  acceptsForkCursor?: boolean;
  /** Fork the whole conversation, or up to the given fork cursor when supported, into a distinct reopenable ID without changing the source conversation. */
  forkConversation?(cursor?: string): Promise<string>;
  /** Compact the active conversation in place when the harness supports native compaction. */
  compact?(instructions?: string): Promise<ExternalCompactionResult>;
  dispose(): Promise<void>;
}

export interface ExternalCompactionResult {
  summary?: string;
}

export type ExternalTurnOutcome = 'completed' | 'cancelled' | 'failed' | { failure: 'token_limit' | 'request_limit' | 'refused' };

/** Tokens the harness reports for one turn, not context window occupancy. */
export interface ExternalTurnUsage {
  input: number;
  output: number;
  total: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

export interface ExternalImage {
  mimeType: string;
  /** Base64-encoded image data, without a data URL prefix. */
  data: string;
}

export interface ExternalPromptContext {
  username: string;
  text: string;
  images?: ReadonlyArray<ExternalImage>;
}

export interface ExternalPromptCommand {
  /** The command name without the leading slash. */
  name: string;
  description: string;
  argumentHint?: string;
}

export interface ExternalModel {
  id: string;
  name: string;
  availableThinkingLevels?: ReadonlyArray<string>;
}

export interface ExternalModelSelection {
  current: ExternalModel;
  available: ReadonlyArray<ExternalModel>;
}

/** A conversation-scoped MCP endpoint on Pimote's loopback HTTP listener. */
export interface ExternalMcpServer {
  name: string;
  url: string;
  headers: ReadonlyArray<{ name: string; value: string }>;
}

export interface ExternalQuestion {
  title: string;
  options: ReadonlyArray<string>;
  allowCustomAnswer?: boolean;
  signal?: AbortSignal;
}

export type ExternalHarnessEvent =
  | { type: 'text'; text: string }
  /** A thinking summary the harness exposes for display. */
  | { type: 'thinking'; text: string }
  /** An opaque fork point for the current assistant reply, accepted by forkConversation(cursor). */
  | { type: 'fork_cursor'; cursor: string }
  /** The harness compacted its context in place. */
  | { type: 'compacted'; summary?: string }
  | { type: 'settings_changed' }
  | { type: 'models_changed' }
  /** The harness has updated its promptCommands snapshot. */
  | { type: 'commands_changed' }
  /** The harness has updated its title snapshot. */
  | { type: 'title_changed' }
  | { type: 'context_usage'; used: number; size: number }
  | {
      type: 'turn_usage';
      tokens: ExternalTurnUsage;
      /** Latest cumulative USD estimate for this conversation, not the price of just this turn. */
      lifetimeCostUsd?: number;
    }
  | {
      type: 'tool';
      id: string;
      title?: string;
      status?: 'pending' | 'in_progress' | 'completed' | 'failed';
      /** Raw tool arguments supplied by the harness. Omit to leave previous input unchanged. */
      input?: unknown;
      /** Current visible text output. Omit to leave previous output unchanged. */
      output?: string;
      /** Raw tool output supplied by the harness. Used as a fallback when no display output or diff is reported. */
      rawOutput?: unknown;
      diff?: Array<{ path: string; oldText: string | null; newText: string }>;
    };

/**
 * A server-global Pimote extension.
 *
 * The host creates a fresh context for each runtime. Extensions must keep all
 * registrations behind that context because the host invalidates it on reload.
 */
export type PimoteExtension = (context: PimoteExtensionContext) => void | Promise<void>;

/**
 * Context exposed to server-global Pimote extensions.
 *
 * This is intentionally separate from pi's session-scoped ExtensionAPI. Pimote
 * extensions contribute work items, workspace discovery, global settings files, read-only
 * theme files, and external harnesses, and can subscribe to conversation archives.
 */
export interface PimoteExtensionContext {
  readonly workItems: {
    registerSource(source: WorkItemSource): void;
  };
  readonly workspaces: {
    registerSource(source: WorkspaceSource): void;
  };
  readonly settings: {
    registerFile(path: string): void;
  };
  readonly themes: {
    /** Register a versioned JSON theme file relative to the extension entry. */
    registerFile(path: string): void;
  };
  readonly conversations: {
    registerHarness(harness: ExternalHarness): void;
    /** Extra extension paths Pimote would pass to Pi for a conversation opened in this directory. */
    additionalExtensionPaths(cwd: string): Promise<ReadonlyArray<string>>;
  };
  on(event: 'shutdown', handler: PimoteShutdownHandler): () => void;
  /** Subscribe to completed archives of saved conversations. The host does not await the handler. */
  on(event: 'conversation_archived', handler: PimoteConversationArchivedHandler): () => void;
}

export type PimoteShutdownHandler = () => void | Promise<void>;
export type PimoteConversationArchivedHandler = (transcriptPath: string) => void | Promise<void>;
