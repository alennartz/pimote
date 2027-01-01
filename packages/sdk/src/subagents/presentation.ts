import type { AgentSessionServices, InlineExtension, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type {
  AgentPath,
  SubagentBoardPost,
  SubagentBoards,
  SubagentProviderControls,
  SubagentSettlementState,
  SubagentTopologyEvent,
  SubagentTopologySnapshot,
  SubagentTurnSource,
  SubagentTurnStartSource,
  SubagentUsage,
} from './types.js';

/**
 * Presentation is a pure function of native pi data.
 *
 * Tools stream progress through `onUpdate` details, tool results and custom
 * messages carry final details, and the provider's presenters map that data to
 * typed card data. Pimote calls the same presenters for live events and for
 * saved entries, so a live card and a reloaded card cannot differ.
 */

export type SubagentOperationKind = SubagentPresentationData['operation'];

export type SubagentPresentationState = 'active' | 'complete' | 'error' | 'aborted';

/** Child state as an operation reports it. `held` and `removed` are outcomes, not registry states. */
export type SubagentAgentOutcome = 'running' | 'waiting' | SubagentSettlementState | 'held' | 'removed';

export type SubagentAgentStatus = Readonly<{
  path: AgentPath;
  state: SubagentAgentOutcome;
  output?: string;
  error?: string;
  conversationId?: string;
  usage?: SubagentUsage;
  /** A settlement that replaced a held one the parent never received. */
  replacedHeldResult?: boolean;
}>;

export type SubagentDelegatedAgent = Readonly<{
  id: string;
  task: string;
  persona?: string;
  model?: string;
  cwd?: string;
  channels?: ReadonlyArray<string>;
}>;

export type SubagentDelegatedChild = Readonly<{
  path: AgentPath;
  task: string;
  persona?: string;
  status?: SubagentAgentOutcome;
}>;

/** One agent affected by a teardown or resurrection. */
export type SubagentAffectedAgent = Readonly<{
  path: AgentPath;
  conversationId: string;
  incarnation?: string;
  state: SubagentAgentOutcome;
  usage?: SubagentUsage;
  task?: string;
  channels?: ReadonlyArray<string>;
  model?: string;
  output?: string;
  error?: string;
}>;

export type SubagentInterruptTarget = Readonly<{ path: AgentPath; output?: string; error?: string }>;

export type SubagentResurrectItem = Readonly<{
  conversationId: string;
  id: string;
  task: string;
  channels?: ReadonlyArray<string>;
  model?: string;
}>;

/** Who started a lifecycle operation: the model through a tool, or the user through Pimote. */
export type SubagentOperationSource = 'model' | 'user';

type BoardScope = 'local' | 'downstream';
type BoardEntry = Pick<SubagentBoardPost, 'sequence' | 'kind' | 'author' | 'message' | 'mentions'>;

/** Typed card data, one variant per operation kind. */
export type SubagentPresentationData =
  | Readonly<{
      operation: 'board_read';
      parameters: Readonly<{ board?: BoardScope; before?: number; limit?: number }>;
      result: Readonly<{ members?: ReadonlyArray<string>; posts: ReadonlyArray<BoardEntry>; latest?: number; nextBefore?: number; error?: string }>;
    }>
  | Readonly<{
      operation: 'board_post';
      parameters: Readonly<{ board?: BoardScope; message: string }>;
      result: Readonly<{ sequence?: number; mentions?: ReadonlyArray<string>; error?: string }>;
    }>
  | Readonly<{
      operation: 'board_mention';
      parameters: Readonly<{ board: BoardScope; sequence: number; author: string; message: string }>;
      result: Readonly<{ error?: string }>;
    }>
  | Readonly<{
      operation: 'board_wait';
      parameters: Readonly<Record<never, never>>;
      result: Readonly<{ reason?: 'notice' | 'stalled' | 'refused'; explanation?: string; error?: string }>;
    }>
  | Readonly<{
      operation: 'delegation';
      parameters: Readonly<{ agents: ReadonlyArray<SubagentDelegatedAgent>; fork: boolean }>;
      result: Readonly<{ children: ReadonlyArray<SubagentDelegatedChild>; error?: string }>;
    }>
  | Readonly<{
      operation: 'send';
      parameters: Readonly<{ to: string; target?: AgentPath; message: string; expectResponse: boolean }>;
      result: Readonly<{ phase: 'sending' | 'waiting' | 'responding' | 'complete'; response?: string; error?: string }>;
    }>
  | Readonly<{
      operation: 'message_received';
      parameters: Readonly<{ from: AgentPath; message: string; expectResponse: boolean }>;
      result: Readonly<{ error?: string }>;
    }>
  | Readonly<{
      operation: 'respond';
      parameters: Readonly<{ to?: AgentPath; message: string }>;
      result: Readonly<{ error?: string }>;
    }>
  | Readonly<{
      operation: 'await';
      parameters: Readonly<{ agents?: ReadonlyArray<string> }>;
      result: Readonly<{ statuses: ReadonlyArray<SubagentAgentStatus>; interrupted?: boolean; error?: string }>;
    }>
  | Readonly<{
      operation: 'completion';
      parameters: Readonly<Record<never, never>>;
      result: SubagentAgentStatus;
    }>
  | Readonly<{
      operation: 'interrupt';
      parameters: Readonly<{ agents?: ReadonlyArray<string> }>;
      result: Readonly<{
        interrupted: ReadonlyArray<SubagentInterruptTarget>;
        pending: ReadonlyArray<SubagentInterruptTarget>;
        failed: ReadonlyArray<SubagentInterruptTarget>;
        error?: string;
      }>;
    }>
  | Readonly<{
      operation: 'teardown';
      parameters: Readonly<{ agent?: string; source: SubagentOperationSource }>;
      result: Readonly<{ affectedAgents: ReadonlyArray<SubagentAffectedAgent>; error?: string }>;
    }>
  | Readonly<{
      operation: 'resurrect';
      parameters: Readonly<{ agents: ReadonlyArray<SubagentResurrectItem>; source: SubagentOperationSource }>;
      result: Readonly<{ affectedAgents: ReadonlyArray<SubagentAffectedAgent>; error?: string }>;
    }>;

/** One card. `path` is the root-relative agent that performed the operation. */
export type SubagentPresentation = Readonly<{
  kind: SubagentOperationKind;
  state: SubagentPresentationState;
  path: AgentPath;
  data: SubagentPresentationData;
}>;

/** A JSON value: what tool arguments, progress, and details hold once saved. */
export type SubagentJsonValue = string | number | boolean | null | ReadonlyArray<SubagentJsonValue> | SubagentJsonObject;
export type SubagentJsonObject = { readonly [key: string]: SubagentJsonValue };

/** What Pimote knows about a tool call when it asks for its card. */
export type SubagentToolExecution =
  /** Arguments are still streaming or the call has not started. */
  | Readonly<{ state: 'pending' }>
  /** The call runs. `progress` is the latest `onUpdate` details, when any arrived. */
  | Readonly<{ state: 'running'; progress?: SubagentJsonValue }>
  /** The call finished. `text` is the result's text content. */
  | Readonly<{ state: 'complete' | 'error'; details?: SubagentJsonValue; text: string }>
  /** The assistant message ended without a result for this call. */
  | Readonly<{ state: 'aborted' }>;

export type SubagentToolCallInput = Readonly<{
  /** Root-relative path of the conversation that holds the call. */
  ownerPath: AgentPath;
  toolName: string;
  toolCallId: string;
  /** Partial while streaming, final once `argsComplete`. */
  args: SubagentJsonObject;
  argsComplete: boolean;
  execution: SubagentToolExecution;
}>;

export type SubagentMessageInput = Readonly<{
  ownerPath: AgentPath;
  customType: string;
  content: string;
  details?: SubagentJsonValue;
}>;

/**
 * Pure presenters. They read only their input, return the same output for the
 * same input, and never throw for malformed input: they return `undefined`,
 * and Pimote renders the native content instead.
 */
export interface SubagentPresenters {
  /** Tool names `presentToolCall` covers. */
  readonly toolNames: ReadonlyArray<string>;
  /** Custom message types `presentMessage` covers. */
  readonly customTypes: ReadonlyArray<string>;
  presentToolCall(input: SubagentToolCallInput): SubagentPresentation | undefined;
  /** One custom message can carry several operations, in order. */
  presentMessage(input: SubagentMessageInput): ReadonlyArray<SubagentPresentation> | undefined;
  /**
   * The latest `onUpdate` details of a call that still runs, for a surface
   * that attaches after the call started. `undefined` once the call ends.
   */
  runningToolProgress(input: Readonly<{ conversationId: string; toolCallId: string }>): SubagentJsonValue | undefined;
}

/** One provider per root conversation: topology, controls, and presenters. */
export interface SubagentPresentationProvider extends SubagentProviderControls {
  readonly boards?: SubagentBoards;
  /** Installed before restore. Run the returned factories in each child's own resource loader. */
  setChildExtensionFactory?(factory: (context: { cwd: string; path: AgentPath }) => ReadonlyArray<InlineExtension>): void;
  /** Installed before restore. Apply only to the built-in local Bash tool, with the child's own tool policy. */
  setChildBashFactory?(factory: (services: AgentSessionServices, path: AgentPath, sections?: Record<string, string>) => Promise<ToolDefinition | undefined>): void;
  snapshot(): SubagentTopologySnapshot;
  /** Subscribe before reading the snapshot, then drop events at or below its sequence. */
  subscribe(listener: (event: SubagentTopologyEvent) => void): () => void;
  /** Listeners are awaited before the child's model request and tool effects. Unsubscribe stops future delivery. */
  subscribeTurnStart?(listener: (source: SubagentTurnStartSource) => Promise<void>): () => void;
  /** Listeners are awaited. Unsubscribe stops future child turn delivery. */
  subscribeTurnEnd?(listener: (source: SubagentTurnSource) => Promise<void>): () => void;
  readonly presenters: SubagentPresenters;
}
