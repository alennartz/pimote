import type { ConversationId, ConversationMember, SaveTeamInput } from './conversations.js';
import type { RotationAction, RotationEvent, RotationPhase } from './rotation.js';
import type {
  AgentPath,
  SubagentBoard,
  SubagentBoardPost,
  SubagentPresentation,
  SubagentResurrectResult,
  SubagentTeardownResult,
  SubagentTopologyEvent as SdkSubagentTopologyEvent,
  SubagentTopologySnapshot,
} from '@pimote/sdk/subagents';
import type { Card as SdkCard } from '@pimote/sdk/panels';
import type { AgentInfo, WorkspaceNature, RepoInfo as SdkRepoInfo } from '@pimote/sdk/workspaces';
import type { ThemeCatalogSnapshot } from './themes.js';
import type { TaskRequest } from './task-workspaces.js';

/** JSON values carried by Pimote-owned structured wire payloads. */
export type PimoteJsonValue = null | boolean | number | string | ReadonlyArray<PimoteJsonValue> | PimoteJsonObject;
export interface PimoteJsonObject {
  readonly [key: string]: PimoteJsonValue;
}

export type {
  AnsiColorName,
  EditorSurfaceRole,
  ResolvedTheme,
  ThemeCatalogSnapshot,
  ThemeColorValue,
  ThemeDefinition,
  ThemeDiagnostic,
  ThemeFile,
  ThemeSourceKind,
  SyntaxChild,
  SyntaxRoot,
  SyntaxScope,
  UiColorToken,
} from './themes.js';

// Canonical subagent, panel, and workspace types live in @pimote/sdk. The wire
// re-exports them; nothing here redeclares a shape the SDK already owns.
export type {
  AgentPath,
  SubagentAffectedAgent,
  SubagentAgentOutcome,
  SubagentAgentStatus,
  SubagentBoard,
  SubagentBoardPost,
  SubagentCostBreakdown,
  SubagentDelegatedAgent,
  SubagentDelegatedChild,
  SubagentInterruptTarget,
  SubagentNodeSnapshot,
  SubagentOperationKind,
  SubagentOperationSource,
  SubagentPresentation,
  SubagentPresentationData,
  SubagentPresentationState,
  SubagentResurrectItem,
  SubagentSettlementState,
  SubagentState,
  SubagentStopRequest,
  SubagentTeardownResult,
  SubagentTopologySnapshot,
  SubagentUsage,
} from '@pimote/sdk/subagents';
export type { BodySection, BodySectionStyle, CardColor } from '@pimote/sdk/panels';
export type { QuestionTranscript } from '@pimote/sdk';

export type { AgentInfo, WorkspaceNature } from '@pimote/sdk/workspaces';
export type Card = SdkCard;

/** How a hub materializes its code members on disk. */
export type HubMemberRepresentation = 'symlink' | 'worktree';

/** Hub fact on a workspace row: the selected member representation. */
export interface HubInfo {
  representation: HubMemberRepresentation;
}

/** A git repository as discovered by the server's repo index. */
export type RepoInfo = SdkRepoInfo;

/** One hub member behind `WorkspaceInfo.members` — a symlink or, in worktree
 *  hubs, a nested detached Git worktree for code members. */
export interface WorkspaceMemberInfo {
  /** Canonical source/member identity used by add/remove commands. */
  path: string;
  /** Basename inside the hub. */
  name: string;
  nature: WorkspaceNature;
  /** How this member is materialized inside the hub. */
  representation: HubMemberRepresentation;
  /** Present for code worktree members: the checkout inside the hub. */
  worktreePath?: string;
}

/**
 * A discovered workspace of interest plus its curation state (workspace-model
 * foundation). The live wire workspace row: list_workspaces, workspaces_changed, and
 * the session workspace payloads all serve this shape.
 */
export interface WorkspaceInfo {
  /** Canonical path — curation key. */
  path: string;
  /** Navigation folders, not inferred from the canonical path: absolute scan
   *  or source root followed by folder basenames. Empty for a top-level row. */
  folderPath?: Array<string>;
  /** Basename. */
  name: string;
  nature: WorkspaceNature;
  agent?: AgentInfo;
  /** Number of symlink shortcuts. Hub identity is reported by `hub`. */
  shortcutCount: number;
  favorite: boolean;
  archived: boolean;
  tags: Array<string>;
  /** True when a source-listed repo/hub is absent on disk. */
  missing: boolean;
  /** Hub fact — present for every discovered or promised hub, including a
   *  worktree hub with only Agent symlinks. */
  hub?: HubInfo;
  /** Code member repos with git facts; derived from hub shape or a source promise. */
  repos?: Array<RepoInfo>;
  /** Hub members from symlinks and verified nested worktrees.
   *  `repos` carries code-member git facts, not membership identity. */
  members?: Array<WorkspaceMemberInfo>;
  /** This row's own repo facts — copied from the repo index's cache for plain
   *  code rows it knows. Distinct from hub `repos` (the member list with git
   *  facts). Agent rows and hub rows omit it. */
  repo?: RepoInfo;
  /** Own-path user tags — the subset of `tags` that is user-removable. */
  userTags?: Array<string>;
  /** Epoch ms of the row's most recent session activity — the ordering fact
   *  the pinned order sorts on. Display-only: shipping it lets the client's
   *  live re-sort mirror the server order before lazy session lists load. */
  lastActivity?: number;
  /** Session ids matched by a server-side search — present when the row matched
   *  via the session tier (narrows the lazily-loaded session list to just these);
   *  absent on workspace-tier matches (all sessions shown). */
  matchedSessionIds?: Array<string>;
  /** Present for task-capable primaries. The active count includes ready tasks. */
  taskCount?: number;
  archivedTaskCount?: number;
  /** Distinct root sessions in users' open sets, independent of live runtimes. */
  openSessionCount?: number;
  openUsers?: Array<string>;
  activeSessionCount: number;
  externalProcessCount: number;
}

/** Native session features implicit on versions before capability advertisement. */
export const LEGACY_SESSION_FEATURES = [
  'modelSelection',
  'thinkingLevel',
  'imageInput',
  'promptWhileRunning',
  'configureWhileRunning',
  'sessionMetadata',
  'sharedChat',
  'chatTyping',
  'recap',
  'queuedPrompts',
  'shell',
  'commands',
  'fileReferences',
  'treeNavigation',
  'fork',
  'changeHistory',
  'delete',
  'usage',
  'contextUsage',
  'voice',
  'folderInstructions',
  'autoCompaction',
  'cancel',
] as const;

export type ConversationFeature =
  (typeof LEGACY_SESSION_FEATURES)[number] | 'promptCommands' | 'forkConversation' | 'pimoteNewSession' | 'stageContext' | 'manualCompaction' | 'switchHarness' | 'handoff';

export const AGENT_CONVERSATION_FEATURES: ReadonlyArray<ConversationFeature> = [
  'usage',
  'contextUsage',
  'folderInstructions',
  'changeHistory',
  'cancel',
  'promptWhileRunning',
  'queuedPrompts',
];

export interface HarnessModelInfo {
  availableThinkingLevels?: ReadonlyArray<string>;
  provider: string;
  id: string;
  name: string;
}

export interface DefaultModelConfig {
  thinkingLevel?: string;
  harnessId: string;
  provider?: string;
  modelId: string;
}

export interface HarnessSwitchDetails {
  fromHarnessId: string;
  toHarnessId: string;
  toHarnessLabel: string;
  toModel?: string;
  freshSessionOnly?: boolean;
}

export interface SessionHarnessDescriptor {
  id: string;
  label: string;
  /** Trusted inline SVG markup or built-in icon identifier. */
  icon?: string;
  default?: boolean;
  /** Features known before open. Live state supplies the negotiated features. */
  features?: ReadonlyArray<ConversationFeature>;
  /** Known models for this harness (live for Pi, cached/discovered for external harnesses). */
  models?: ReadonlyArray<HarnessModelInfo>;
}

export interface ConversationInfo {
  durable?: true;
  id: ConversationId;
  harnessId?: string;
  harnessLabel?: string;
  features?: ReadonlyArray<ConversationFeature>;
  openUsers?: Array<string>;
  name?: string;
  /** ISO 8601 date string */
  created: string;
  /** ISO 8601 date string */
  modified: string;
  messageCount: number;
  firstMessage?: string;
  archived?: boolean;
  /** Live status if this is an active in-memory session, null otherwise */
  liveStatus?: 'working' | 'idle' | null;
  /** Session working directory (may differ from the parent workspace path) */
  cwd?: string;
}

export interface ConversationState {
  harnessId?: string;
  harnessLabel?: string;
  features?: ReadonlyArray<ConversationFeature>;
  contextUsage?: ConversationMeta['contextUsage'];
  tokenUsage?: PimoteTokenTotals;
  promptCommands?: ReadonlyArray<PromptCommandInfo>;
  model: { provider: string; id: string; name: string } | null;
  thinkingLevel: string;
  /**
   * Thinking levels supported by the current model, in display order.
   * Server-authoritative (derived from pi-ai's per-model capabilities), so
   * adding new levels (e.g. "xhigh") Just Works without client changes.
   */
  availableThinkingLevels: Array<string>;
  isStreaming: boolean;
  isCompacting: boolean;
  /** True while a tree navigation (optional branch summary) is in progress. */
  isNavigatingTree?: boolean;
  /** Whether the in-progress tree navigation will produce a branch summary. */
  treeNavigationSummarizing?: boolean;
  sessionFile: string | undefined;
  sessionId: ConversationId;
  /** Working directory of this conversation's runtime. */
  cwd?: string;
  sessionName?: string;
  autoCompactionEnabled: boolean;
  messageCount: number;
}

/** Typed card data a provider presenter derived from native pi data. */
export type PimoteSubagentPresentation = SubagentPresentation;

/** Maximum base64 image payload accepted by image input and tool-result mapping. */
export const MAX_IMAGE_BASE64_LENGTH = 4 * 1024 * 1024;

/** Display text used when an image exceeds the transcript payload limit. */
export const IMAGE_TOO_LARGE_PLACEHOLDER = '[Image omitted: exceeds the 4 MiB display limit]';

/** Inline image data carried in a projected transcript message. */
export interface PimoteImageContent {
  /** Content-addressed URL served by the server (`/i/<sha256-hex>`). The wire
   *  never carries image bytes, so transcripts replay without image payloads. */
  url?: string;
  mimeType: string;
  /** Inline base64. Only set on client-staged optimistic entries before the
   *  server echo replaces them with URL references. */
  data?: string;
}

/** Common fields for projected message content. */
interface PimoteMessageContentBase {
  text?: string;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: unknown;
  /** Monotonic-clock execution time of the tool call in milliseconds,
   *  excluding hooks. Absent when the tool did not run and for results
   *  recorded before pi 1.1.0. */
  durationMs?: number;
  isError?: boolean;
  /** True while this content block is still receiving streaming deltas. Only set on StreamingMessage blocks. */
  streaming?: boolean;
}

export type PimoteMessageContent = PimoteMessageContentBase &
  (
    | { type: 'text' | 'thinking'; data?: unknown }
    | {
        type: 'tool_call';
        data?: unknown;
        /** Card for this call. Absent means the client renders the call natively. */
        presentation?: PimoteSubagentPresentation;
      }
    | { type: 'tool_result'; data?: unknown; images?: Array<PimoteImageContent> }
    | { type: 'image'; image: PimoteImageContent }
  );

/** Provider usage reported by Pi for one assistant response or nested tool call. */
export interface PimoteUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  /** Subset of cacheWrite retained for one hour. */
  cacheWrite1h?: number;
  /** Subset of output spent on reasoning. */
  reasoning?: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

export interface PimoteTokenTotals {
  input: number;
  output: number;
  total: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

/** Token and category-dollar totals used by session and assistant-row disclosures. */
export interface PimoteUsageBreakdown {
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
}

export interface RecentTurnCost {
  turns: number;
  meanUsd: number;
}

export interface AssistantRowUsage {
  totalCostUsd: number;
  breakdown: PimoteUsageBreakdown;
}

/** Two text blocks: sender attribution for the model, then the message body. */
export const SESSION_MESSAGE_TYPE = 'pimote:session-message';

export interface SessionMessageDetails {
  sessionId: string;
  sessionName?: string;
  workspacePath: string;
}

export interface PimoteAgentMessage {
  author?: ConversationMember;
  /** Some content is a preview. Request the complete entry by native ID. */
  deferred?: boolean;
  role: string;
  content: Array<PimoteMessageContent>;
  /** Reported usage for the entire turn, attached to its final assistant reply. */
  turnTokenUsage?: PimoteTokenTotals;
  /** True when an external harness recorded a fork cursor for this assistant message. */
  canFork?: boolean;
  /** Stable session entry ID from the pi SDK, used for targeting specific messages. */
  entryId?: string;
  /** Unix milliseconds when the user message or tool result was created. */
  createdAtMs?: number;
  /** Identifies the same authored submission before and after Pi receives it. */
  submissionId?: string;
  /** Username at submission. Historical unattributed rows omit it. */
  username?: string;
  /** Present when role === 'custom' — the extension-defined message type (e.g. 'agent-complete') */
  customType?: string;
  /** Structured custom-message metadata. This is separate from display text. */
  details?: unknown;
  /** Cards for a custom row, in order. Absent means the client renders the row natively. */
  presentations?: ReadonlyArray<PimoteSubagentPresentation>;
  /** For custom messages: if false, the message should be hidden from the UI */
  display?: boolean;
  /**
   * True for role === 'custom' messages synthesized from persisted custom
   * entries (pi.appendEntry). Display-only: unlike extension custom messages,
   * these never participate in LLM context. Rendered with the same generic
   * custom-message card (label + collapsible body).
   */
  fromEntry?: boolean;
  /**
   * True for assistant messages whose turn ended with `stopReason: 'aborted'`.
   * Common in voice sessions (every barge-in produces one) — the UI renders
   * these with an "interrupted" indicator rather than as empty bubbles.
   */
  aborted?: boolean;
  /** Present on assistant messages whose turn failed before producing content. */
  errorMessage?: string;
  /** Present on compactionSummary rows created by a harness switch or fresh-session fallback compaction. */
  harnessSwitch?: HarnessSwitchDetails;
  /** Provider usage for assistant responses and nested tool-result model work. */
  usage?: PimoteUsage;
  /**
   * Present when role === 'system' — pi 0.87+ transcript system-prompt bookkeeping.
   * Named prompt-section updates keyed by section name; `null` marks a removed section.
   * The session's leading system message (the full base prompt) is omitted by the
   * server mapper; later section deltas surface as collapsed chips in the client.
   */
  sections?: Record<string, string | null>;
  /** Native bash metadata when role === 'bashExecution'. */
  command?: string;
  /** Native bash combined output when role === 'bashExecution'. */
  output?: string;
  /** Native bash exit status; omitted when the process was cancelled. */
  exitCode?: number;
  /** Native bash cancellation marker. */
  cancelled?: boolean;
  /** Native bash output truncation marker. */
  truncated?: boolean;
  /** Path to the complete output when Pi truncated the visible result. */
  fullOutputPath?: string;
  /** Whether this bash result is excluded from LLM context (`!!`). */
  excludeFromContext?: boolean;
}

/** Session tree node transferred over the wire. */
export interface PimoteTreeNode {
  id: string;
  type: string;
  role?: string;
  customType?: string;
  preview: string;
  /** Full user/assistant text, with content blocks joined by two newlines. */
  conversationText?: string;
  /** ISO 8601 */
  timestamp: string;
  label?: string;
  /** ISO 8601 */
  labelTimestamp?: string;
  children: Array<PimoteTreeNode>;
}

export type SubagentViewCursor = number;

interface CommandBase {
  /** Correlation ID for request/response matching */
  id?: string;
  /** Target session (required for session-scoped commands) */
  sessionId?: string;
}

export interface PromptCommand extends CommandBase {
  type: 'prompt';
  message: string;
  /** Content-addressed image paths (`/i/<sha256>`). Legacy data URLs remain accepted. */
  images?: Array<string>;
  streamingBehavior?: 'streaming' | 'blocking';
  /** Sender-chosen id for the optimistic transcript entry. When the prompt
   *  starts a run, the server stamps the echoed user message with it. */
  clientMessageId?: string;
}

/**
 * How pi dispatched an accepted prompt:
 * - `started`: the prompt began a run; its user message echoes with the
 *   command's `clientMessageId`.
 * - `queued`: the prompt joined the active run's steering queue; it echoes
 *   unstamped when the run consumes it.
 * - `handled`: an extension command or input handler consumed the prompt; no
 *   user message echoes.
 */
export type PromptOutcome = 'started' | 'queued' | 'handled';

/** Response data for a plain `prompt` (not the `/new`, `/reload`, `/tree` built-ins). */
export interface PromptResponseData {
  outcome: PromptOutcome;
}

export interface SteerCommand extends CommandBase {
  type: 'steer';
  message: string;
  /** Content-addressed image paths (`/i/<sha256>`). Legacy data URLs remain accepted. */
  images?: Array<string>;
}

export interface FollowUpCommand extends CommandBase {
  type: 'follow_up';
  message: string;
}

export type ChatDelivery = 'steer' | 'followUp' | 'nextTurn';

export interface SubmitChatMessageCommand extends CommandBase {
  type: 'submit_chat_message';
  message: string;
  delivery: ChatDelivery;
  images?: Array<string>;
  clientMessageId?: string;
  archiveAfterReplyRevision?: string;
}

export interface RecallChatMessageCommand extends CommandBase {
  type: 'recall_chat_message';
  submissionId: string;
}

export interface SetChatHoldCommand extends CommandBase {
  type: 'set_chat_hold';
  held: boolean;
}

export interface SetChatTypingCommand extends CommandBase {
  type: 'set_chat_typing';
  typing: boolean;
}

export interface RunChatNowCommand extends CommandBase {
  type: 'run_chat_now';
}

export type ChatCommand = SubmitChatMessageCommand | RecallChatMessageCommand | SetChatHoldCommand | SetChatTypingCommand | RunChatNowCommand;

export interface ChatPendingMessage {
  submissionId: string;
  username: string;
  message: string;
  delivery: Exclude<ChatDelivery, 'nextTurn'>;
  images?: ReadonlyArray<string>;
}

export interface ChatKickoff {
  held: boolean;
  manualHeld?: boolean;
  heldBy?: string;
  autoHeld?: boolean;
  /** The countdown clock stops at this timestamp while typing holds it. */
  pausedAtMs?: number;
  deadlineMs: number;
  startedAtMs: number;
  error?: string;
}

export interface SessionChatSnapshot {
  participants: ReadonlyArray<string>;
  pending: ReadonlyArray<ChatPendingMessage>;
  typingUsers?: ReadonlyArray<string>;
  kickoff?: ChatKickoff;
}

/** Stop the active session operation and remove queued input before cancellation.
 * The response data contains the removed steering/followUp strings so the client
 * can restore them as an unsent draft, including on abort failure or timeout.
 */
export interface AbortCommand extends CommandBase {
  type: 'abort';
}

/** Queued input removed by explicit abort and returned for unsent draft recovery. */
export interface AbortResponseData {
  steering: Array<string>;
  followUp: Array<string>;
  /** Unsent attachments from the cleared queue. */
  images?: Array<string>;
}

/** Execute shell text through the live Pi session. A leading `!!` sets
 * `excludeFromContext` so Pi records the visible result without adding it to
 * the next model context. */
export interface BashCommand extends CommandBase {
  type: 'bash';
  command: string;
  excludeFromContext?: boolean;
}

/** Cancel the currently running native bash execution for a session. */
export interface AbortBashCommand extends CommandBase {
  type: 'abort_bash';
}

/** Final result returned by a native bash execution. */
export interface BashResult {
  output: string;
  exitCode?: number;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
}

/** Data carried by a successful `bash` command response. */
export interface BashResponseData {
  result: BashResult;
}

/**
 * Diagnostic log entry from the client. The server forwards each entry to its
 * own logger so client-side voice/call tracing merges into the same
 * journalctl/log stream as the server-side voice extension. Fire-and-forget
 * (no response). Strictly for debugging — not part of the persisted
 * conversation state.
 */
export interface ClientLogCommand extends CommandBase {
  type: 'client_log';
  /** Log severity. */
  level: 'debug' | 'info' | 'warn' | 'error';
  /** Free-form tag, e.g. 'voice_call', 'webrtc', 'signaling'. */
  tag: string;
  /** Short message. */
  message: string;
  /** Client wall-clock at the moment of logging (ms since epoch). */
  clientTimestampMs: number;
  /** Optional structured data; must be JSON-serializable. */
  data?: PimoteJsonObject;
}

export interface SetModelCommand extends CommandBase {
  type: 'set_model';
  provider: string;
  modelId: string;
}

export interface CycleModelCommand extends CommandBase {
  type: 'cycle_model';
}

export interface GetAvailableModelsCommand extends CommandBase {
  type: 'get_available_models';
  /** Omit to recheck availability without refreshing provider catalogs. */
  catalog?: 'snapshot' | 'refresh';
}

export interface SetThinkingLevelCommand extends CommandBase {
  type: 'set_thinking_level';
  level: string;
}

export interface CycleThinkingLevelCommand extends CommandBase {
  type: 'cycle_thinking_level';
}

export interface CompactCommand extends CommandBase {
  type: 'compact';
  customInstructions?: string;
}

export interface SetAutoCompactionCommand extends CommandBase {
  type: 'set_auto_compaction';
  enabled: boolean;
}

export interface GetStateCommand extends CommandBase {
  type: 'get_state';
}

export interface GetMessagesCommand extends CommandBase {
  type: 'get_messages';
}

export interface NewSessionCommand extends CommandBase {
  type: 'new_session';
}

export interface GetSessionStatsCommand extends CommandBase {
  type: 'get_session_stats';
}

export interface GetSessionMetaCommand extends CommandBase {
  type: 'get_session_meta';
}

export type GitScope = 'checkout' | 'detached' | 'hub' | 'none' | 'unavailable';

export interface ConversationMeta {
  team?: true;
  durable?: true;
  gitBranch: string | null;
  gitScope?: GitScope;
  contextUsage: {
    percent: number | null;
    contextWindow: number;
  } | null;
  /** Total USD cost, when the harness reports it. */
  lifetimeCostUsd?: number;
  /** Tokens reported without a cost breakdown. */
  tokenUsage?: PimoteTokenTotals;
  /** Agent memory and other background work, excluded from the conversation cost. */
  backgroundCostUsd?: number;
  /** Category rollup from persisted usage entries. Absent on older servers. */
  usageBreakdown?: PimoteUsageBreakdown;
}

export interface GetCommandsCommand extends CommandBase {
  type: 'get_commands';
}

export interface CompleteArgsCommand extends CommandBase {
  type: 'complete_args';
  commandName: string;
  prefix: string;
}

/**
 * `@`-file-path autocomplete request (client → server). Mirrors pi's interactive
 * TUI `@` behavior: the client extracts the `@`-token immediately before the
 * cursor (including `@"…"` quoted tokens) and asks the server for `fd`-backed
 * path suggestions resolved against the session's working directory. The
 * response reuses the generic `AutocompleteResponseItem` shape. This is
 * autocomplete-only — there is no server-side `@`-reference expansion.
 */
export interface CompleteFileRefsCommand extends CommandBase {
  type: 'complete_file_refs';
  /** The client-extracted `@`-token as typed, including the leading `@` (and opening quote if quoted), e.g. `@src/`, `@"my dir/`. */
  prefix: string;
}

export interface PromptCommandInfo {
  name: string;
  description: string;
  argumentHint?: string;
}

export interface CommandInfo {
  name: string;
  description: string;
  hasArgCompletions: boolean;
  /** Model input sources. Extension handlers and built-ins can omit this. */
  source?: 'prompt' | 'skill' | 'extension' | 'builtin';
}

export interface AutocompleteResponseItem {
  value: string;
  label: string;
  description?: string;
}

export interface SetSessionNameCommand extends CommandBase {
  type: 'set_session_name';
  name: string;
}

export interface RenameSessionCommand extends CommandBase {
  type: 'rename_session';
  workspacePath: string;
  sessionId: string;
  name: string;
}

export interface DequeueSteeringCommand extends CommandBase {
  type: 'dequeue_steering';
  /** When set, remove only the newest steering entry matching this exact text and requeue the rest. */
  message?: string;
}

export interface ForkCommand extends CommandBase {
  type: 'fork';
  entryId: string;
  /** Absolute working directory of the new session. Defaults to the source workspace. */
  workspacePath?: string;
}

export interface ForkConversationCommand extends CommandBase {
  type: 'fork_conversation';
  sessionId: string;
  /** Current final assistant entry. Reject if the transcript has moved on. */
  entryId: string;
}

export interface ForkConversationResponseData {
  sessionId: string;
  workspacePath: string;
}

export interface SwitchHarnessCommand extends CommandBase {
  type: 'switch_harness';
  sessionId: string;
  harnessId: string;
  modelId?: string;
  provider?: string;
  compactionPrompt?: string;
}

export interface SwitchHarnessResponseData {
  sessionId: string;
  harnessId: string;
  harnessLabel: string;
  model: ConversationState['model'];
}

export interface HandoffCommand extends CommandBase {
  type: 'handoff';
  sessionId: string;
  prompt: string;
  harnessId?: string;
  modelId?: string;
  provider?: string;
  workspacePath?: string;
  fromEntryId?: string;
}

export interface GetTreeCommand extends CommandBase {
  type: 'get_tree';
}

export interface GetTreeResponseData {
  tree: Array<PimoteTreeNode>;
  currentLeafId: string | null;
}

export interface ListChangeHistoriesCommand extends CommandBase {
  type: 'list_change_histories';
  sessionId: string;
  childSessionId?: string;
}

export interface GetChangeHistoryPreviewCommand extends CommandBase {
  type: 'get_change_history_preview';
  details?: boolean;
  sessionId: string;
  childSessionId?: string;
}

export interface ChangeHistoryPreviewDetails {
  addedLines: number;
  removedLines: number;
  unknownLines: boolean;
  files: ReadonlyArray<Pick<ChangeHistoryFile, 'path' | 'oldPath' | 'status' | 'added' | 'removed'>>;
}

export interface ChangeHistoryBranchPreview {
  historyId: string;
  repoIds?: ReadonlyArray<string>;
  repositories: ReadonlyArray<{
    label: string;
    branch?: string | null;
    details?: ChangeHistoryPreviewDetails;
    counts: Pick<ChangeHistoryCounts, 'addedFiles' | 'modifiedFiles' | 'deletedFiles' | 'renamedFiles' | 'unknownContents'> | null;
  }>;
}

export interface GetChangeHistoryPreviewResponseData {
  preview: ChangeHistoryBranchPreview | null;
}

export interface ChangeHistorySummary {
  id: string;
  kind: 'root' | 'checkout';
  checkouts: ReadonlyArray<{ id: string; label: string }>;
}

export type ChangeHistorySelection = { kind: 'available'; historyId: string; repoIds: ReadonlyArray<string> } | { kind: 'unavailable' };

export interface ListChangeHistoriesResponseData {
  histories: ReadonlyArray<ChangeHistorySummary>;
  selection?: ChangeHistorySelection;
}

export interface ChangeHistoryRevision {
  through: number;
  digest: string;
}

export interface GetChangeHistoryCommand extends CommandBase {
  type: 'get_change_history';
  sessionId: string;
  historyId: string;
  initialComparison?: { repoIds?: ReadonlyArray<string> };
  known?: ChangeHistoryRevision;
}

export interface CompareChangeHistoryCommand extends CommandBase {
  type: 'compare_change_history';
  sessionId: string;
  historyId: string;
  from: number;
  to: number;
  repoIds: ReadonlyArray<string>;
}

export interface GetChangePatchCommand extends CommandBase {
  type: 'get_change_patch';
  sessionId: string;
  historyId: string;
  from: number;
  to: number;
  repoId: string;
  fileKey: string;
}

export const MAX_DIFF_QUOTES = 128;

export interface ChangeQuoteRef {
  historyId: string;
  revision: ChangeHistoryRevision;
  from: number;
  to: number;
  repoId: string;
  fileKey: string;
}

export interface CheckChangeQuotesCommand extends CommandBase {
  type: 'check_change_quotes';
  sessionId: string;
  quotes: ReadonlyArray<ChangeQuoteRef>;
}

export interface CheckChangeQuotesResponseData {
  /** Zero-based indices into the request's quotes. */
  stale: Array<number>;
}

export interface GetChangeTranscriptCommand extends CommandBase {
  type: 'get_change_transcript';
  sessionId: string;
  historyId: string;
  pointId: number;
}

export interface ChangeHistoryFile {
  key: string;
  path: string;
  oldPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  content: 'text' | 'binary' | 'omitted';
  added: number | null;
  removed: number | null;
  beforeSize?: number | null;
  afterSize?: number | null;
  beforeMtime?: number | null;
  afterMtime?: number | null;
}

export interface ChangeHistoryCounts {
  files: number;
  addedFiles: number;
  modifiedFiles: number;
  deletedFiles: number;
  renamedFiles: number;
  addedLines: number;
  removedLines: number;
  unknownLines: boolean;
  unknownContents: boolean;
}

export type ChangeHistoryDelta = { kind: 'available'; checkoutId: string; summary: ChangeHistoryCounts; incomplete: boolean } | { kind: 'unavailable'; checkoutId: string };

export type ChangeHistoryRepositoryComparison =
  | { kind: 'available'; checkoutId: string; files: ReadonlyArray<ChangeHistoryFile>; summary: ChangeHistoryCounts; incomplete: boolean }
  | { kind: 'unavailable'; checkoutId: string };

export type ChangeHistoryAnchor =
  { kind: 'none' | 'unavailable' } | { kind: 'available'; sessionId: string; entryId: string; turnEndEntryId?: string; branch: 'current' | 'abandoned' };

export interface ChangeHistoryData {
  id: string;
  baselineId: number;
  scope: ReadonlyArray<{ id: string; label: string }>;
  points: ReadonlyArray<{
    id: number;
    timestamp: string;
    anchor: ChangeHistoryAnchor;
    availability: Readonly<Record<string, 'available' | 'unavailable'>>;
    deltas: Readonly<Record<string, ChangeHistoryDelta | undefined>>;
  }>;
}

export type GetChangeHistoryResponseData =
  | { history: ChangeHistoryData; revision: ChangeHistoryRevision; comparison?: CompareChangeHistoryResponseData['comparison'] }
  | { appendedPoints: ChangeHistoryData['points']; revision: ChangeHistoryRevision };

export interface CompareChangeHistoryResponseData {
  comparison: { from: number; to: number; repositories: ReadonlyArray<ChangeHistoryRepositoryComparison> };
}

export type ChangeHistoryPatch = { kind: 'text' | 'preview'; patch: string } | { kind: 'binary' | 'omitted' | 'unavailable' };

export interface GetChangePatchResponseData {
  patch: ChangeHistoryPatch;
}

export type GetChangeTranscriptResponseData =
  { kind: 'unavailable' } | { kind: 'available'; sessionId: string; entryId: string; branch: 'current' | 'abandoned'; messages: ReadonlyArray<PimoteAgentMessage> };

export interface ChangeHistoryChangedEvent {
  type: 'change_history_changed';
  sessionId: string;
  historyId: string;
}

export interface NavigateTreeCommand extends CommandBase {
  type: 'navigate_tree';
  targetId: string;
  summarize?: boolean;
  customInstructions?: string;
  replaceInstructions?: boolean;
  label?: string;
}

export interface SetTreeLabelCommand extends CommandBase {
  type: 'set_tree_label';
  entryId: string;
  /** Empty string or undefined clears the label. */
  label?: string;
}

export interface TaskWorkspaceCommand extends CommandBase {
  type: 'task_workspace';
  sessionId?: never;
  request: TaskRequest;
}

/** Available destinations for the workspace creation dialog. */
export interface ListWorkspaceParentsCommand extends CommandBase {
  type: 'list_workspace_parents';
}

export interface ListWorkspaceParentsResponseData {
  /** Scanned directory paths in root order, parents before descendants. */
  paths: Array<string>;
}

export interface CreateWorkspaceCommand extends CommandBase {
  type: 'create_workspace';
  /** Parent path from list_workspace_parents. */
  root: string;
  /** Workspace name — no slashes, non-empty */
  name: string;
  /** Seeded as the new workspace's AGENTS.md body; the stub is written even when empty. */
  body?: string;
}

/** Create an Agent home with SOUL.md and .pimote/agent.json. resp: CreateAgentWorkspaceResponseData */
export interface CreateAgentWorkspaceCommand extends CommandBase {
  type: 'create_agent_workspace';
  /** Parent path from list_workspace_parents. */
  root: string;
  /** Workspace name — no slashes, non-empty */
  name: string;
  /** Agent description in .pimote/agent.json. */
  description: string;
  /** Initial SOUL.md instructions. */
  prompt: string;
}

/** Disband a worktree hub: remove its nested worktrees and delete the hub
 *  directory. Only worktree hubs accept it. resp: DisbandHubResponseData */
export interface DisbandHubCommand extends CommandBase {
  type: 'disband_hub';
  /** Canonical hub path. */
  hubPath: string;
}

/** Add a hub member according to the hub representation.
 *  memberPath must be a discovered workspace-model entry (any nature). */
export interface AddHubMemberCommand extends CommandBase {
  type: 'add_hub_member';
  hubPath: string;
  memberPath: string;
}

/** Remove a hub member by canonical path. Worktree members require a clean checkout.
 *  Symlink members can be removed even when the target workspace is missing. */
export interface RemoveHubMemberCommand extends CommandBase {
  type: 'remove_hub_member';
  hubPath: string;
  memberPath: string;
}

export interface LauncherContextRow {
  workspacePath: string;
  sessionId: string;
  phase: RotationPhase | 'current' | 'parked';
  since: number;
}

export type LauncherSearchScope = 'all' | 'workspaces' | 'sessions';

/** Search cached workspaces and session summaries for the global launcher without
 *  mutating connection pins or dashboard filter state. resp: SearchLauncherResponseData */
export interface SearchLauncherCommand extends CommandBase {
  type: 'search_launcher';
  query: string;
  /** Snapshot at launch, only for empty searches. */
  context?: Array<LauncherContextRow>;
  /** Only primary destinations for task creation, filtered before limiting. */
  taskCapableOnly?: boolean;
  /** Narrow server search when a category prefix is active. Default 'all'. */
  scope?: LauncherSearchScope;
  /** Max hits per category, clamped to [1, 25]. Defaults to 10, except
   *  an empty query returns all primary and task destinations by default. */
  limit?: number;
  /** Default false, matching list_workspaces. */
  includeArchived?: boolean;
}

export interface LauncherSessionHit {
  sessionId: string;
  harnessId?: string;
  harnessLabel?: string;
  features?: ReadonlyArray<ConversationFeature>;
  /** Task conversations can be previewed but not opened after checkout retirement. */
  taskId?: string;
  primary?: string;
  taskArchived?: boolean;
  workspacePath: string;
  workspaceName: string;
  /** Primary workspace identity; task hits carry taskId instead. */
  workspace?: Pick<WorkspaceInfo, 'nature' | 'shortcutCount' | 'hub' | 'agent'>;
  name?: string;
  firstMessage: string;
  /** Ranking context for empty searches, including the viewer's current or parked session. */
  phase?: LauncherContextRow['phase'];
  /** Open in at least one profile on the owning server. */
  open?: { phase: RotationPhase; otherUsers: Array<string> };
  /** Epoch ms from session summary modification time. */
  modified: number;
  archived: boolean;
}

export interface SearchLauncherResponseData {
  /** Primary and task paths in combined relevance order. */
  workspaceOrder?: Array<string>;
  /** Read-only results for Home; never offered as new-session destinations. */
  archivedTasks?: Array<{ id: string; name: string; primary: string }>;
  tasks?: Array<{ id: string; name: string; path: string; primary: string; ready?: boolean; unarchivedSessionCount?: number }>;
  workspaces: Array<WorkspaceInfo & { unarchivedSessionCount?: number }>;
  sessions: Array<LauncherSessionHit>;
}

/** List discovered workspaces (merged scan + registry curation) — one window of a
 *  pinned order. resp: ListWorkspacesResponseData */
export interface ListWorkspacesCommand extends CommandBase {
  type: 'list_workspaces';
  /** Window start into the pinned (optionally filtered) order. */
  offset?: number; // default 0
  /** Window size; server-clamped to [1, 200]. */
  limit?: number; // default 100
  /** Two-tier search (workspace text, then non-archived sessions unless
   *  `includeArchived`), case-insensitive substring. */
  query?: string;
  includeArchived?: boolean; // default false
  /** Omitted → use this connection's pin (created at WebSocket open). */
  orderToken?: string;
  /** Explicit refresh: replace this connection's pinned order. */
  repin?: boolean;
  /** Request a checked window: empty at offset 0, otherwise the preceding page's prefix token. */
  prefixToken?: string;
}

/** List the discovery index (repos), used by multi-repo configuration and creation flows. resp: ListReposResponseData */
export interface ListReposCommand extends CommandBase {
  type: 'list_repos';
}

/** Apply curation flags to a workspace (favorite/archive/tags), keyed by canonical path. */
export interface UpdateWorkspaceCommand extends CommandBase {
  type: 'update_workspace';
  workspacePath: string;
  favorite?: boolean;
  archived?: boolean;
  /** Tags to add (stored as user tags at the workspace path). */
  addTags?: Array<string>;
  /** User tags to remove. Source-contributed and inherited tags are not removable. */
  removeTags?: Array<string>;
}

/** Create a hub with member symlinks and generated AGENTS.md. resp: CreateHubResponseData */
export interface CreateHubCommand extends CommandBase {
  type: 'create_hub';
  name: string;
  /** Parent path from list_workspace_parents. */
  root: string;
  /** Every memberPath must be a discovered workspace-model entry (any nature). */
  memberPaths: Array<string>;
  /** Seeded as the AGENTS.md body (hub variant); stub even when empty. */
  body?: string;
}

export interface RemoteManager {
  /** Stable origin server ID and its display name. */
  id: string;
  name: string;
  /** Routed path for open_session and list_sessions. */
  managerRoot: string;
}

export interface ListWorkspacesResponseData {
  /** Epoch observed while computing this window. */
  epoch: number;
  /** Rows may carry matchedSessionIds?: string[] (session-tier search matches). */
  workspaces: Array<WorkspaceInfo>;
  roots: Array<string>;
  /** Local Manager path, separate from scan roots. */
  managerRoot: string;
  /** Reachable origins that explicitly share their Manager. */
  remoteManagers?: Array<RemoteManager>;
  /** Matches under query + includeArchived, over the whole set. */
  total: number;
  /** Token this window was served under (client adopts it). */
  orderToken: string;
  more: boolean;
  /** Present for checked windows. Unrecognized prefixes restart the window at offset 0. */
  window?: {
    offset: number;
    /** Opaque token covering the ordered paths through the end of this page. */
    prefixToken: string;
  };
}

export interface ListReposResponseData {
  repos: Array<RepoInfo>;
}

export interface CreateHubResponseData {
  workspacePath: string;
}

export interface DisbandHubResponseData {
  /** Nested checkouts removed through Git, in removal order. */
  removedWorktreePaths: Array<string>;
}

export interface CreateAgentWorkspaceResponseData {
  workspacePath: string;
}

export interface ListSessionsCommand extends CommandBase {
  type: 'list_sessions';
  workspacePath: string;
  includeArchived?: boolean;
}

export interface TranscriptQuery {
  anchor: { kind: 'tail' } | { kind: 'before' | 'after' | 'around'; entryId: string } | { kind: 'previous'; role: string; entryId?: string };
  /** Select a path without navigating the session. Defaults to the active leaf. */
  leafId?: string;
  /** Visible conversation items, not raw entries. */
  count: number;
  maxBytes?: number;
  knownEntryIds?: ReadonlyArray<string>;
}

export interface TranscriptEntry {
  id: string;
  parentId: string | null;
  type: string;
  visible: boolean;
  /** Tool result's issuing assistant or a received submission's original post. */
  ownerEntryId?: string;
  /** Native user message for tree operations on a staged post after receipt. */
  actionEntryId?: string;
  message?: PimoteAgentMessage;
}

export interface TranscriptWindow {
  entries: Array<TranscriptEntry>;
  hasOlder: boolean;
  hasNewer: boolean;
  anchorId?: string;
  /** Paging anchors exclude structural links outside the selected rows. */
  firstId?: string;
  lastId?: string;
}

export interface TranscriptAttachment {
  initial?: TranscriptQuery;
}

/** Refresh transient state and presentation, never the entire branch. */
export interface TranscriptSyncEvent extends Omit<FullResyncEvent, 'type' | 'messages' | 'branchEntryIds'> {
  type: 'transcript_sync';
  cursor: number;
  replayId: string;
  leafId: string | null;
  window?: TranscriptWindow;
}

export interface OpenSessionCommand extends CommandBase {
  /** Presence selects windowed delivery. An empty object attaches without history. */
  transcript?: TranscriptAttachment;
  type: 'open_session';
  /** External harness to use at creation. Omit for the configured default. */
  harnessId?: string;
  /** Initial model provider when creating a new conversation. */
  provider?: string;
  /** Initial model ID when creating a new conversation. */
  modelId?: string;
  /**
   * Workspace to open the session in. Required when creating a new session;
   * optional when `sessionId` names an existing one — the server then resolves
   * the workspace by searching its known workspaces for the session record.
   */
  workspacePath?: string;
  sessionId?: string;
  /** Last cursor seen by the client; when present the server may attempt incremental replay. */
  lastCursor?: number;
  /** Identity of the replay buffer that issued lastCursor. */
  lastReplayId?: string;
}

/** Rejection reasons for `open_session` on an existing session. Consumers must
 *  treat `session_not_found` as definitive: the session is neither live on the
 *  server nor persisted on disk (for example a new session never persisted
 *  before an idle reap), so no retry can succeed. */
export type OpenSessionErrorCode = 'session_archived' | 'session_not_found';

export type RestoreMode = 'transcript_sync' | 'incremental_replay' | 'full_resync_no_cursor' | 'full_resync_cursor_stale' | 'disk_full_resync';

export interface OpenSessionResponseData {
  sessionId: ConversationId;
  workspacePath?: string;
  restoreMode?: RestoreMode;
  /** Initial supplemental session state, included to avoid extra reads. */
  meta?: ConversationMeta;
  commands?: Array<CommandInfo>;
  /** New-session transcript snapshot; existing-session snapshots use the event stream. */
  initialSnapshot?: FullResyncEvent;
  /** The session's workspace row. New sessions also receive it in the
   *  session_opened event; existing-session restores (live reclaim, disk
   *  reopen) emit no session_opened, so this is the only wire moment their
   *  client gets the workspace facts (nature, shortcutCount) from. */
  workspace?: WorkspaceInfo;
}

/** Client → server. WAS socket-scoped observer detach; NOW user-level unlink:
 *  the requesting user's link to the session drops everywhere. The user's other
 *  connections detach from the session; other users' links are untouched. */
export interface DetachSessionCommand extends CommandBase {
  type: 'detach_session';
  sessionId: string;
}

/** Request a guarded user-level detach, never runtime disposal. */
export interface ExpireDraftCommand extends CommandBase {
  type: 'expire_draft';
  sessionId: string;
}

export interface CloseSessionCommand extends CommandBase {
  type: 'close_session';
}

/** List every user profile on the server with its open-session count.
 *  Backs the settings pane's profile chips. resp: ListUsersResponseData */
export interface ListUsersCommand extends CommandBase {
  type: 'list_users';
}

/** Profile names with open-session counts, alphabetically. */
export interface UserSummary {
  name: string;
  sessionCount: number;
}

export interface ListUsersResponseData {
  users: Array<UserSummary>;
}

export interface ListSessionInviteesCommand extends CommandBase {
  type: 'list_session_invitees';
  sessionId: string;
}

export interface ListSessionInviteesResponseData {
  users: Array<string>;
}

export interface InviteToSessionCommand extends CommandBase {
  type: 'invite_to_session';
  sessionId: string;
  user: string;
}

/** Direct notification to the invited user's online clients with `sessionInvites=1`. */
export interface SessionInvitationEvent {
  type: 'session_invitation';
  sessionId: string;
  workspacePath: string;
  sessionName: string;
  fromUser: string;
}

export interface DeleteSessionCommand extends CommandBase {
  type: 'delete_session';
  workspacePath: string;
  sessionId: string;
}

export interface ArchiveSessionCommand extends CommandBase {
  type: 'archive_session';
  workspacePath: string;
  sessionIds: Array<string>;
  archived: boolean;
  abort?: true;
}

export interface TakeoverWorkspaceCommand extends CommandBase {
  type: 'takeover_workspace';
  workspacePath: string;
}

export interface ViewSessionCommand extends CommandBase {
  type: 'view_session';
  automatic?: boolean;
  sessionId: string;
  /** Workspace the client believes holds the session. Lets the server link a
   *  session the user's profile does not hold yet without scanning every
   *  workspace. Omitted, the server resolves it by search. */
  workspacePath?: string;
}

/** Replace the user's chip order with a whole ordered id list — the client
 *  owns the order, the server persists it. Whole-order writes do not commute,
 *  so the list is versioned: a write based on a superseded version is
 *  rejected and the actor is handed the current facts. */
export interface ReorderSessionsCommand extends CommandBase {
  type: 'reorder_sessions';
  /** Session ids in chip order. Ids outside the user's set are dropped, and
   *  set members missing from the list append in set order. */
  order: Array<string>;
  /** The `orderVersion` this order was computed against. */
  baseVersion: number;
}

export interface ReorderSessionsResponseData {
  accepted: boolean;
  orderVersion: number;
}

export interface GlobalSettingsFile {
  path: string;
  label: string;
  /** Present only for built-in settings files. */
  kind?: 'pimote' | 'pi' | 'instructions';
}

export interface GetGlobalSettingsCommand extends CommandBase {
  type: 'get_global_settings';
}

export interface GetGlobalSettingsResponseData {
  files: Array<GlobalSettingsFile>;
  /** Available models from the local Pi runtime's last snapshot (with optional harness metadata). */
  models?: Array<{ provider: string; id: string; name: string; harnessId?: string; harnessLabel?: string }>;
  /** Full harness descriptors including cached models and icons. */
  harnesses?: Array<SessionHarnessDescriptor>;
}

export interface GetIntegrationsCommand extends CommandBase {
  type: 'get_integrations';
}

export interface GetIntegrationsResponseData {
  browser: { status: 'available' | 'missing' | 'incompatible'; version?: string };
  /** Providers register per session. Without a bound session there is nothing to inspect. */
  subagents: 'available' | 'missing' | 'unknown';
}

/** Request the PWA-only theme catalog snapshot. */
export interface GetThemeCatalogCommand extends CommandBase {
  type: 'get_theme_catalog';
}

export type GetThemeCatalogResponseData = ThemeCatalogSnapshot;

export interface GetUiThemeCommand extends CommandBase {
  type: 'get_ui_theme';
}

export interface GetUiThemeResponseData {
  id: string;
  colorScheme: 'light' | 'dark';
  /** The calling profile's resolved UI tokens as sRGB #RRGGBBAA. */
  ui: Record<string, string>;
}

/** Persist the user's theme override, or null to follow the server default. */
export interface SetThemeCommand extends CommandBase {
  type: 'set_theme';
  themeId: string | null;
}

export interface ListInstructionVariantsCommand extends CommandBase {
  type: 'list_instruction_variants';
  workspacePath: string;
}

export interface ListInstructionVariantsResponseData {
  /** Sibling basenames only, excluding AGENTS.md itself. */
  names: Array<string>;
}

export interface FileGetCommand extends CommandBase {
  type: 'file_get';
  /** Absolute path, a `~`-prefixed path (the server expands a leading `~`/`~/` to its home directory), or a relative path (resolved against the server's working directory). */
  path: string;
}

export interface FileGetResponseData {
  /** Resolved absolute path (after `~` expansion). */
  path: string;
  exists: boolean;
  /** UTF-8 text; '' when exists === false. */
  content: string;
}

export interface FilePutCommand extends CommandBase {
  type: 'file_put';
  path: string;
  /** The file's complete new contents. Last-write-wins; no versioning. */
  content: string;
}

export interface FilePutResponseData {
  /** Resolved absolute path. */
  path: string;
}

export interface AcknowledgeNotificationCommand extends CommandBase {
  type: 'acknowledge_notification';
  sessionId: string;
  notificationId: number;
}

export interface RegisterPushCommand extends CommandBase {
  type: 'register_push';
  subscription: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
    /** Native clients can receive silent invalidations; browser Web Push requires visible alerts. */
    nativeSync?: boolean;
  };
}

export interface UnregisterPushCommand extends CommandBase {
  type: 'unregister_push';
  endpoint: string;
}

export interface KillConflictingProcessesCommand extends CommandBase {
  type: 'kill_conflicting_processes';
  sessionId: string;
  pids: Array<number>;
}

export interface KillConflictingSessionsCommand extends CommandBase {
  type: 'kill_conflicting_sessions';
  sessionIds: Array<string>;
}

/** Resolve the caller's private Voice Interpreter without opening it in the work queue. */
export interface OpenVoiceInterpreterCommand extends CommandBase {
  type: 'open_voice_interpreter';
  id: string;
}

export interface OpenVoiceInterpreterResponseData {
  sessionId: string;
}

/** Stop the private interpreter's work without ending the holder's call. */
export interface CallAbortCommand extends CommandBase {
  type: 'call_abort';
  id: string;
  sessionId: string;
}

/** Bind a voice call to a session. When the session is not live in server
 *  memory but a disk record exists, the server reopens it for the call: no
 *  observer attaches, no transcript syncs, and the call-holder reap guard
 *  holds the session only for the call's duration. Thin clients may
 *  therefore bind sessions they are not viewing. */
export interface CallBindCommand extends CommandBase {
  type: 'call_bind';
  id: string;
  sessionId: string;
  /** If true, displace an existing call owner on this session. */
  force?: boolean;
  /** Opt this call into hands-free Android Auto voice controls. */
  car?: boolean;
}

export interface CallEndCommand extends CommandBase {
  type: 'call_end';
  id: string;
  sessionId: string;
  /** Release only this client's matching call_bind id. Always acknowledged without a call_ended event. */
  bindId?: string;
}

/** Reason codes returned in PimoteResponse.error for a failed call_bind.
 *  `call_bind_failed_session_not_found` is definitive: no live slot exists
 *  and no unarchived session record was found — no retry can succeed, so
 *  clients should drop any local reference to the session. */
export type CallBindErrorCode = 'call_bind_failed_session_not_found' | 'call_bind_failed_owned' | 'call_bind_failed_internal' | 'call_bind_failed_unsupported_session';

/** Reason code returned when an extension attempts a UI bridge call during a voice call. */
export const UI_BRIDGE_DISABLED_IN_VOICE_MODE = 'ui_bridge_disabled_in_voice_mode';

//
// Interactive OAuth provider login (`/login` equivalent). These commands are
// global — login is not session-scoped, so they carry no `sessionId`. They do
// carry the usual `id` for request/response correlation.

/** A single OAuth provider's logged-in status, for the login picker. */
export interface LoginProviderInfo {
  id: string;
  name: string;
  loggedIn: boolean;
}

/** List OAuth providers and their logged-in status. resp: LoginListResponseData */
export interface LoginListCommand extends CommandBase {
  type: 'login_list';
}

/** Begin an interactive login flow for a provider. resp: LoginBeginResponseData */
export interface LoginBeginCommand extends CommandBase {
  type: 'login_begin';
  providerId: string;
}

/** Resolve a pending login prompt/select keyed by `requestId`. */
export interface LoginInputCommand extends CommandBase {
  type: 'login_input';
  requestId: string;
  value: string;
}

/** Abort the in-flight login flow (fires the AbortSignal, rejects pending input). */
export interface LoginCancelCommand extends CommandBase {
  type: 'login_cancel';
}

/** Log out from a provider (clears its stored credential). resp: LogoutResponseData */
export interface LogoutCommand extends CommandBase {
  type: 'logout';
  providerId: string;
}

export interface LoginListResponseData {
  providers: Array<LoginProviderInfo>;
}

export interface LoginBeginResponseData {
  ok: boolean;
  /** Present when ok === false because a login flow is already in progress. */
  reason?: 'busy';
}

export interface LogoutResponseData {
  ok: boolean;
}

export type ExtensionUiResponseValue = string | boolean | undefined;

export type QuestionVote = { optionIndex: number; annotation?: string } | { customAnswer: string };
export type QuestionControl = 'hold' | 'resume' | 'finish';

export interface QuestionState {
  voteCount: number;
  countdown?: ChatKickoff;
  ownVote?: QuestionVote;
}

export interface ExtensionUiResponseCommand extends CommandBase {
  type: 'extension_ui_response';
  requestId: string;
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
  vote?: QuestionVote;
  questionControl?: QuestionControl;
}

/** Commands addressed to a root session's borrowed child view. */
interface SubagentCommandBase extends CommandBase {
  sessionId: string;
  path: AgentPath;
  /** Opaque identity of the child incarnation captured by the view. */
  incarnation: string;
}

/** Watch one running step on this connection without opening a child conversation. */
export interface SubagentWatchStepCommand extends SubagentCommandBase {
  type: 'subagent_watch_step';
  expectedSessionId: string;
  watchId: string;
  enabled: boolean;
}

export interface SubagentOpenViewCommand extends CommandBase {
  type: 'subagent_open_view';
  sessionId: string;
  path: AgentPath;
  /** Last child cursor this client applied. Replay resumes after it, or a
   *  snapshot arrives when the cursor is stale. */
  viewCursor?: number;
  /** Identity of the child surface that issued viewCursor. */
  viewGeneration?: string;
}

export interface SubagentCloseViewCommand extends CommandBase {
  type: 'subagent_close_view';
  sessionId: string;
  path: AgentPath;
}

type SubagentSurfaceCommand<C extends { type: string }> = Omit<C, 'type' | 'sessionId'> &
  SubagentCommandBase & {
    type: `subagent_${C['type']}`;
    /** Native child session the view rendered. The server rejects the command when the runtime changed. */
    expectedSessionId: string;
  };

export type SubagentPromptCommand = SubagentSurfaceCommand<PromptCommand>;
export type SubagentSteerCommand = SubagentSurfaceCommand<SteerCommand>;
export type SubagentFollowUpCommand = SubagentSurfaceCommand<FollowUpCommand>;
export type SubagentBashCommand = SubagentSurfaceCommand<BashCommand>;
export type SubagentAbortBashCommand = SubagentSurfaceCommand<AbortBashCommand>;
export type SubagentSetModelCommand = SubagentSurfaceCommand<SetModelCommand>;
export type SubagentCycleModelCommand = SubagentSurfaceCommand<CycleModelCommand>;
export type SubagentGetAvailableModelsCommand = SubagentSurfaceCommand<GetAvailableModelsCommand>;
export type SubagentSetThinkingLevelCommand = SubagentSurfaceCommand<SetThinkingLevelCommand>;
export type SubagentCycleThinkingLevelCommand = SubagentSurfaceCommand<CycleThinkingLevelCommand>;
export type SubagentCompactCommand = SubagentSurfaceCommand<CompactCommand>;
export type SubagentSetAutoCompactionCommand = SubagentSurfaceCommand<SetAutoCompactionCommand>;
export type SubagentGetStateCommand = SubagentSurfaceCommand<GetStateCommand>;
export type SubagentGetMessagesCommand = SubagentSurfaceCommand<GetMessagesCommand>;
export type SubagentGetSessionStatsCommand = SubagentSurfaceCommand<GetSessionStatsCommand>;
export type SubagentGetSessionMetaCommand = SubagentSurfaceCommand<GetSessionMetaCommand>;
export type SubagentGetCommandsCommand = SubagentSurfaceCommand<GetCommandsCommand>;
export type SubagentCompleteArgsCommand = SubagentSurfaceCommand<CompleteArgsCommand>;
export type SubagentCompleteFileRefsCommand = SubagentSurfaceCommand<CompleteFileRefsCommand>;
export type SubagentGetTreeCommand = SubagentSurfaceCommand<GetTreeCommand>;
export type SubagentNavigateTreeCommand = SubagentSurfaceCommand<NavigateTreeCommand>;
export type SubagentSetTreeLabelCommand = SubagentSurfaceCommand<SetTreeLabelCommand>;
export type SubagentDequeueSteeringCommand = SubagentSurfaceCommand<DequeueSteeringCommand>;

export type SubagentAbortCommand = SubagentSurfaceCommand<AbortCommand>;

export interface SubagentStopCommand extends CommandBase {
  type: 'subagent_stop';
  sessionId: string;
  path: AgentPath;
  incarnation: string;
  expectedSessionId: string;
}

export interface SubagentTeardownCommand extends CommandBase {
  type: 'subagent_teardown';
  sessionId: string;
  path: AgentPath;
  /** Incarnation captured when the confirmation dialog opened. */
  incarnation: string;
  /** Present for a request originating from an attached child view. */
  attachmentGeneration?: string;
}

/** Set or clear the user hold on one child. A held child's settlements reach no one until release. */
export interface SubagentSetHoldCommand extends CommandBase {
  type: 'subagent_set_hold';
  sessionId: string;
  path: AgentPath;
  incarnation: string;
  held: boolean;
}

/** Restore a saved child session under a root-relative parent path. */
export interface SubagentResurrectCommand extends CommandBase {
  type: 'subagent_resurrect';
  sessionId: string;
  savedSessionId: string;
  parentPath: AgentPath;
  localId: string;
  task: string;
  /** Legacy providers only. Board membership follows the hierarchy. */
  channels?: ReadonlyArray<string>;
  model?: string;
}

export interface SubagentBoardReadCommand extends CommandBase {
  type: 'subagent_board_read';
  sessionId: string;
  boardId: string;
  /** Exclusive board sequence. Omit for the most recent page. */
  before?: number;
  limit?: number;
}

export const SUBAGENT_BOARD_MESSAGE_LIMIT = 8000;

export interface SubagentBoardPostCommand extends CommandBase {
  type: 'subagent_board_post';
  sessionId: string;
  boardId: string;
  message: string;
}

export type SubagentBoardReadResponseData = { posts: ReadonlyArray<SubagentBoardPost> };
export type SubagentBoardPostResponseData = { post: SubagentBoardPost };

/** Response data returned by a successful subagent_resurrect command. */
export type SubagentResurrectResponseData = SubagentResurrectResult;

/** Response data returned by a guarded subagent_teardown command. */
export type SubagentTeardownResponseData = SubagentTeardownResult;

// Global durable Apps

export interface AppInfo {
  slug: string;
  title: string;
  description?: string;
  /** Optional icon source URL. The server proxies it at /app-icons/{slug} so the browser loads it same-origin. */
  icon?: string;
  target: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  createdBySessionId?: string;
  workspacePath?: string;
}

export interface AppsSyncState {
  status: 'synced' | 'error';
  lastSyncedAt?: string;
  error?: string;
}

export interface ListAppsCommand extends CommandBase {
  type: 'list_apps';
}

export interface ListAppsResponseData {
  apps: Array<AppInfo>;
  sync: AppsSyncState;
}

export interface RegisterAppCommand extends CommandBase {
  type: 'register_app';
  slug: string;
  title: string;
  target: string;
  description?: string;
  icon?: string;
  overwrite?: boolean;
}

export interface RegisterAppResponseData {
  app: AppInfo;
  sync: AppsSyncState;
}

export interface UpdateAppCommand extends CommandBase {
  type: 'update_app';
  slug: string;
  title?: string;
  description?: string;
  icon?: string;
  target?: string;
}

export interface UpdateAppResponseData {
  app: AppInfo;
  sync: AppsSyncState;
}

export interface RemoveAppCommand extends CommandBase {
  type: 'remove_app';
  slug: string;
}

export interface RemoveAppResponseData {
  removed: boolean;
  sync: AppsSyncState;
}

export interface ResyncAppsCommand extends CommandBase {
  type: 'resync_apps';
}

export interface ResyncAppsResponseData {
  sync: AppsSyncState;
}

export interface AppsChangedEvent {
  type: 'apps_changed';
  apps: Array<AppInfo>;
  sync: AppsSyncState;
}

export interface SessionRecapAnchor {
  anchorId: string | null;
  eligible: boolean;
}

export interface SessionRecapResult {
  text: string;
  sources: Array<{ entryId: string; label: string }>;
  throughId: string | null;
}

export type RecapCommand =
  (CommandBase & { type: 'get_recap_anchor' }) | (CommandBase & { type: 'request_recap'; anchorId: string | null }) | (CommandBase & { type: 'mark_caught_up'; throughId: string });

export type PimoteSessionSurfaceCommand =
  | RecapCommand
  | PromptCommand
  | SteerCommand
  | FollowUpCommand
  | ChatCommand
  | AbortCommand
  | BashCommand
  | AbortBashCommand
  | SetModelCommand
  | CycleModelCommand
  | GetAvailableModelsCommand
  | SetThinkingLevelCommand
  | CycleThinkingLevelCommand
  | CompactCommand
  | SetAutoCompactionCommand
  | GetStateCommand
  | GetMessagesCommand
  | GetSessionStatsCommand
  | GetSessionMetaCommand
  | GetCommandsCommand
  | CompleteArgsCommand
  | CompleteFileRefsCommand
  | SetSessionNameCommand
  | DequeueSteeringCommand
  | GetTreeCommand
  | NavigateTreeCommand
  | SetTreeLabelCommand;

type PrefixedSubagentSurfaceCommand<C> = C extends { type: string } ? SubagentSurfaceCommand<C> : never;

export type PimoteSubagentSurfaceRelayCommand = PrefixedSubagentSurfaceCommand<
  Exclude<PimoteSessionSurfaceCommand, SetSessionNameCommand | ChatCommand> | SubmitChatMessageCommand
>;

export type PimoteCommand =
  | (CommandBase & { type: 'conversation_directory'; conversationId?: string })
  | (CommandBase & { type: 'save_team' } & SaveTeamInput)
  | (CommandBase & { type: 'save_agent_affinity'; agentId: string; workspaces: Array<string> })
  | (CommandBase & { type: 'get_transcript_window'; sessionId: string; query: TranscriptQuery })
  | (CommandBase & { type: 'get_entry_content'; sessionId: string; entryIds: Array<string>; leafId?: string })
  | (CommandBase & { type: 'get_session_browsers'; sessionId: string })
  | (CommandBase & { type: 'get_rotation' })
  | (CommandBase & { type: 'rotation_action'; action: RotationAction })
  | PimoteSessionSurfaceCommand
  | ClientLogCommand
  | GetChangeHistoryPreviewCommand
  | ListChangeHistoriesCommand
  | GetChangeHistoryCommand
  | CompareChangeHistoryCommand
  | GetChangePatchCommand
  | CheckChangeQuotesCommand
  | GetChangeTranscriptCommand
  | NewSessionCommand
  | ForkCommand
  | ForkConversationCommand
  | SwitchHarnessCommand
  | HandoffCommand
  | CreateWorkspaceCommand
  | TaskWorkspaceCommand
  | ListWorkspaceParentsCommand
  | ListWorkspacesCommand
  | SearchLauncherCommand
  | ListReposCommand
  | UpdateWorkspaceCommand
  | CreateAgentWorkspaceCommand
  | CreateHubCommand
  | AddHubMemberCommand
  | RemoveHubMemberCommand
  | DisbandHubCommand
  | RenameSessionCommand
  | ListSessionsCommand
  | OpenSessionCommand
  | DetachSessionCommand
  | ExpireDraftCommand
  | CloseSessionCommand
  | ListUsersCommand
  | ListSessionInviteesCommand
  | InviteToSessionCommand
  | DeleteSessionCommand
  | ArchiveSessionCommand
  | TakeoverWorkspaceCommand
  | ViewSessionCommand
  | ReorderSessionsCommand
  | GetGlobalSettingsCommand
  | GetIntegrationsCommand
  | GetThemeCatalogCommand
  | GetUiThemeCommand
  | SetThemeCommand
  | ListAppsCommand
  | RegisterAppCommand
  | UpdateAppCommand
  | RemoveAppCommand
  | ResyncAppsCommand
  | ListInstructionVariantsCommand
  | FileGetCommand
  | FilePutCommand
  | AcknowledgeNotificationCommand
  | RegisterPushCommand
  | UnregisterPushCommand
  | KillConflictingProcessesCommand
  | KillConflictingSessionsCommand
  | ExtensionUiResponseCommand
  | OpenVoiceInterpreterCommand
  | CallAbortCommand
  | CallBindCommand
  | CallEndCommand
  | LoginListCommand
  | LoginBeginCommand
  | LoginInputCommand
  | LoginCancelCommand
  | LogoutCommand
  | SubagentWatchStepCommand
  | SubagentOpenViewCommand
  | SubagentCloseViewCommand
  | SubagentStopCommand
  | SubagentTeardownCommand
  | SubagentSetHoldCommand
  | SubagentResurrectCommand
  | SubagentBoardReadCommand
  | SubagentBoardPostCommand
  | PimoteSubagentSurfaceRelayCommand;

/** All root-scoped subagent commands. */
export type SubagentCommand = Extract<PimoteCommand, { type: `subagent_${string}` }>;

interface SessionEventBase {
  /** Which session produced this event */
  sessionId: string;
  /** Monotonically increasing cursor for reconnect replay */
  cursor: number;
  /** ISO 8601 server-side timestamp */
  timestamp?: string;
}

/** Base for live-only events that never enter the replay cursor stream. */
interface EphemeralSessionEventBase {
  /** Which session produced this event */
  sessionId: string;
  /** ISO 8601 server-side timestamp */
  timestamp?: string;
}

export interface AgentStartEvent extends SessionEventBase {
  type: 'agent_start';
}

export interface AgentEndEvent extends SessionEventBase {
  leafId?: string | null;
  type: 'agent_end';
  error?: string;
  /** True when this `agent_end` is followed by an automated retry (the SDK
   *  detected a retryable error and will re-run the prompt). When set, this
   *  is NOT a real end — a fresh `agent_start` will follow after backoff, so
   *  consumers must not treat it as the run finishing (no idle transition,
   *  no "needs attention", no completion notification). */
  willRetry?: boolean;
  /** Entry IDs for all messages, zipped 1:1 with the session message list.
   *  Sent so the client can target messages received via streaming events
   *  (which don't carry entry IDs individually). */
  messageEntryIds?: Array<string>;
}

/** The session has fully settled — no active agent run, retry, auto-compaction,
 *  or queued continuation. This is the authoritative idle boundary, raised after
 *  the terminal `agent_end` and after any awaited `agent_end` listeners settle.
 *  Unlike `agent_end` (a per-attempt content boundary that can be followed by a
 *  queued continuation or compaction), this fires only when the session is
 *  genuinely quiescent. Drives the idle UI transition + completion notification. */
export interface AgentSettledEvent extends SessionEventBase {
  type: 'agent_settled';
  /** True when the run ended via user abort rather than completing.
   *  Absent on events from older servers. */
  aborted?: boolean;
  /** Session metadata after this completed turn, avoiding a follow-up request. */
  meta?: ConversationMeta;
}

/** Authoritative pending input snapshot, including explicit abort queue removal. */
export interface QueueUpdateEvent extends SessionEventBase {
  type: 'queue_update';
  steering: Array<string>;
  followUp: Array<string>;
}

export interface SessionChatEvent extends SessionEventBase {
  type: 'session_chat';
  chat: SessionChatSnapshot;
}

export interface TurnStartEvent extends SessionEventBase {
  type: 'turn_start';
}

export interface TurnEndEvent extends SessionEventBase {
  type: 'turn_end';
  /** Session metadata persisted for this turn, avoiding a follow-up request. */
  meta?: ConversationMeta;
}

/** Authoritative session metadata updated independently of turn boundaries. */
export interface SessionMetaUpdatedEvent extends SessionEventBase {
  type: 'session_meta_updated';
  meta: ConversationMeta;
}

export interface SessionPromptCommandsEvent extends SessionEventBase {
  type: 'session_prompt_commands';
  features: ReadonlyArray<ConversationFeature>;
  promptCommands: ReadonlyArray<PromptCommandInfo>;
}

export interface SessionContextUsageEvent extends SessionEventBase {
  type: 'session_context_usage';
  features: ReadonlyArray<ConversationFeature>;
  contextUsage: NonNullable<ConversationMeta['contextUsage']>;
}

export interface MessageStartEvent extends SessionEventBase {
  type: 'message_start';
  role: string;
  /** Cumulative usage snapshot for the in-flight assistant message, when available. */
  usage?: PimoteUsage;
  /** Extension-defined type, present when role is `custom`. */
  customType?: string;
  /** Display flag of the started message. Clients hide `false` placeholder rows. */
  display?: boolean;
  /** Present on the user message that a `started` prompt echoes. */
  clientMessageId?: string;
}

export interface MessageUpdateEvent extends SessionEventBase {
  type: 'message_update';
  contentIndex: number;
  subtype: 'start' | 'delta' | 'end';
  content: { type: 'text' | 'thinking' | 'tool_call'; text: string };
  /** Cumulative usage snapshot for the in-flight assistant message, when available. */
  usage?: PimoteUsage;
  /** Present only on tool_call start */
  toolCallId?: string;
  /** Present only on tool_call start */
  toolName?: string;
}

/**
 * Shape shared by both streaming (in-progress) and finalized messages.
 * The streaming message uses this during accumulation; on message_end
 * the finalized PimoteAgentMessage replaces it.
 */
export interface StreamingMessage {
  role: string;
  content: Array<PimoteMessageContent>;
  /** Latest cumulative provider usage snapshot for the in-flight message. */
  usage?: PimoteUsage;
  customType?: string;
  /** Structured metadata carried by a live custom-message projection. */
  details?: unknown;
  /** Cards for a custom row, in order. */
  presentations?: ReadonlyArray<PimoteSubagentPresentation>;
  /** Display flag of the in-flight message. Clients hide `false` rows. */
  display?: boolean;
}

export interface MessageEndEvent extends SessionEventBase {
  entry?: Omit<TranscriptEntry, 'message'>;
  type: 'message_end';
  message: PimoteAgentMessage;
  /** On a toolResult row of a presented call: the call's final card. `null` removes the card. */
  toolCallPresentation?: PimoteSubagentPresentation | null;
  /** Present on the user message that a `started` prompt echoes. */
  clientMessageId?: string;
}

/**
 * A persisted custom entry (pi.appendEntry) whose customType has a registered
 * entry renderer, surfaced as a display-only custom message. Mirrors the TUI's
 * visibility rule: entries without a renderer are state markers and stay
 * invisible. The message carries fromEntry: true and never re-enters LLM context.
 */
export interface CustomEntryEvent extends SessionEventBase {
  entry?: Omit<TranscriptEntry, 'message'>;
  type: 'custom_entry';
  message: PimoteAgentMessage;
}

export interface ToolExecutionStartEvent extends SessionEventBase {
  type: 'tool_execution_start';
  toolName: string;
  toolCallId: string;
  args: unknown;
}

export interface ToolExecutionUpdateEvent extends SessionEventBase {
  type: 'tool_execution_update';
  toolCallId: string;
  content: string;
  /** Cumulative tool output replaces the prior snapshot; string deltas append. */
  replace?: boolean;
}

export interface ToolExecutionEndEvent extends SessionEventBase {
  type: 'tool_execution_end';
  toolCallId: string;
  result: unknown;
  isError?: boolean;
  /** Monotonic-clock execution time of the call in milliseconds, excluding
   *  hooks. Absent when the tool did not run. */
  durationMs?: number;
}

/** One call displayed under a codemode script, in call start order. */
export interface PimoteCodemodeCall {
  id: string;
  name: string;
  argsPreview: string;
  status: 'running' | 'ok' | 'error' | 'cancelled';
  durationMs?: number;
  /** Available only from the live runtime. Absent for summaries that cannot expand. */
  details?: {
    args: unknown;
    result?: unknown;
    data?: unknown;
    images?: Array<PimoteImageContent>;
    presentation?: PimoteSubagentPresentation;
  };
}

export interface PimoteCodemodeExecution {
  toolCallId: string;
  calls: Array<PimoteCodemodeCall>;
}

/** Replace or append one row under the parent script. */
export interface CodemodeCallUpdateEvent extends SessionEventBase {
  type: 'codemode_call_update';
  parentToolCallId: string;
  call: PimoteCodemodeCall;
}

/** Live output chunk emitted while a native user bash command is running. */
export interface BashExecutionUpdateEvent extends EphemeralSessionEventBase {
  type: 'bash_execution_update';
  /** The originating bash command ID when the SDK supplied one. */
  id?: string;
  delta: string;
}

/** One edit to a presentation. `path` addresses a value inside the presentation. */
export type PresentationPatchOp = { op: 'set'; path: ReadonlyArray<string | number>; value: unknown } | { op: 'append'; path: ReadonlyArray<string | number>; text: string };

/**
 * Live-only update to the card of one tool call. The first update after a
 * call starts carries the full `presentation`. Later updates carry `ops`
 * against the last value sent. Snapshots carry full presentations instead.
 */
export interface PresentationUpdateEvent extends EphemeralSessionEventBase {
  type: 'presentation_update';
  /** The following persisted tool result also carries this presentation. */
  final?: boolean;
  toolCallId: string;
  presentation?: PimoteSubagentPresentation;
  ops?: ReadonlyArray<PresentationPatchOp>;
}

export interface AutoCompactionStartEvent extends SessionEventBase {
  type: 'auto_compaction_start';
  reason: 'manual' | 'threshold' | 'overflow';
}

export interface AutoCompactionEndEvent extends SessionEventBase {
  type: 'auto_compaction_end';
  result: unknown;
  aborted: boolean;
  willRetry: boolean;
  errorMessage?: string;
  /** Session metadata after compaction, avoiding a follow-up request. */
  meta?: ConversationMeta;
}

export interface AutoRetryStartEvent extends SessionEventBase {
  type: 'auto_retry_start';
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  errorMessage: string;
}

export interface AutoRetryEndEvent extends SessionEventBase {
  type: 'auto_retry_end';
  success: boolean;
  attempt: number;
  finalError?: string;
}

export interface ExtensionErrorEvent extends SessionEventBase {
  type: 'extension_error';
  error: string;
  extensionName?: string;
}

export interface TreeNavigationStartEvent extends SessionEventBase {
  type: 'tree_navigation_start';
  targetId: string;
  summarizing: boolean;
}

export interface TreeNavigationEndEvent extends SessionEventBase {
  type: 'tree_navigation_end';
}

/** All session-scoped events (mirror of pi SDK's AgentSessionEvent) */
export type PimoteSessionEvent =
  | AgentStartEvent
  | AgentEndEvent
  | AgentSettledEvent
  | QueueUpdateEvent
  | SessionChatEvent
  | TurnStartEvent
  | TurnEndEvent
  | SessionMetaUpdatedEvent
  | SessionContextUsageEvent
  | SessionPromptCommandsEvent
  | MessageStartEvent
  | MessageUpdateEvent
  | MessageEndEvent
  | CustomEntryEvent
  | ToolExecutionStartEvent
  | ToolExecutionUpdateEvent
  | ToolExecutionEndEvent
  | CodemodeCallUpdateEvent
  | BashExecutionUpdateEvent
  | PresentationUpdateEvent
  | AutoCompactionStartEvent
  | AutoCompactionEndEvent
  | AutoRetryStartEvent
  | AutoRetryEndEvent
  | ExtensionErrorEvent
  | TreeNavigationStartEvent
  | TreeNavigationEndEvent
  | SubagentTopologyEvent
  | SubagentBoardPostEvent;

/** Sent to each other sender when an abort clears the shared queue. The client restores these texts as drafts. */
export interface QueuedDraftsRestoredEvent extends AbortResponseData {
  type: 'queued_drafts_restored';
  sessionId: string;
}

export interface SessionConflictEvent {
  type: 'session_conflict';
  sessionId: string;
  processes: Array<{ pid: number; command: string }>;
}

export interface ExtensionUiResolvedEvent {
  type: 'extension_ui_resolved';
  sessionId: string;
  requestId: string;
}

export interface ExtensionUiRequestEvent {
  type: 'extension_ui_request';
  sessionId: string;
  requestId: string;
  method: string;
  /** A select request accepts a custom answer or a note on a choice. */
  allowCustomAnswer?: boolean;
  /** Pending vote state for a select that opts in to shared questions. */
  question?: QuestionState;
  /** Method-specific fields from Pi's extension UI contract. */
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Preserve Pi's method-specific payloads without duplicating its schema.
  [key: string]: unknown;
}

/** Broadcast when a live session becomes available to clients. This covers
 * new UI or manager creation, manager resume, and takeover. */
export interface SessionOpenedEvent {
  type: 'session_opened';
  sessionId: string;
  harnessId?: string;
  harnessLabel?: string;
  features?: ReadonlyArray<ConversationFeature>;
  workspace: WorkspaceInfo;
}

export interface SessionClosedEvent {
  type: 'session_closed';
  sessionId: string;
  reason?: 'archived' | 'killed' | 'replaced';
}

export interface SessionDeletedEvent {
  type: 'session_deleted';
  sessionId: string;
  workspacePath: string;
}

export interface SessionRenamedEvent {
  type: 'session_renamed';
  sessionId: string;
  workspacePath: string;
  name: string;
}

export interface SessionArchivedEvent {
  type: 'session_archived';
  sessionId: string;
  workspacePath: string;
  archived: boolean;
}

export interface SessionReplacedEvent {
  type: 'session_replaced';
  oldSessionId: string;
  newSessionId: string;
  workspace: WorkspaceInfo;
  /** Supplemental state piggybacked with the replacement snapshot. */
  meta?: ConversationMeta;
  commands?: Array<CommandInfo>;
}

export interface SessionStateChangedEvent {
  type: 'session_state_changed';
  sessionId: string;
  harnessId?: string;
  harnessLabel?: string;
  features?: ReadonlyArray<ConversationFeature>;
  workspacePath: string;
  liveStatus: 'working' | 'idle' | null;
  connectedClientId: string | null;
  workspaceActiveSessionCount: number;
  workspaceActiveStatus: 'working' | 'idle' | 'attention' | null;
  /** Current git branch for the session workspace (null when unavailable). */
  gitBranch?: string | null;
  gitScope?: GitScope;
  /** Session display name (from setSessionName). */
  sessionName?: string;
  /** First user message text, for sidebar display. */
  firstMessage?: string;
  /** Total message count. */
  messageCount?: number;
}

/** Session settings changed without replacing transcript or observer-local state. */
export interface SessionSettingsChangedEvent {
  type: 'session_settings_changed';
  sessionId: string;
  features?: ReadonlyArray<ConversationFeature>;
  model: ConversationState['model'];
  thinkingLevel: string;
  availableThinkingLevels: Array<string>;
  autoCompactionEnabled: boolean;
}

/** Slash-command sources changed after a session resource reload. */
export interface SessionCommandsChangedEvent {
  type: 'session_commands_changed';
  sessionId: string;
  commands: Array<CommandInfo>;
}

export interface ConnectionRestoredEvent {
  type: 'connection_restored';
  sessionId: string;
  cursor?: number;
  replayId?: string;
  state?: ConversationState;
}

/** Broadcast after a workspace registry/discovery mutation — a delta over the
 *  windowed listing (created/updated rows, removed paths), never the full list. */
export interface WorkspacesChangedEvent {
  type: 'workspaces_changed';
  /** Created/updated rows, fully populated + session-count enrichment. */
  changed: Array<WorkspaceInfo>;
  removedPaths: Array<string>;
  /** Refresh the Manager destinations via list_workspaces. */
  remoteManagersChanged?: boolean;
  /** Monotonic epoch, bumped on every emission. */
  epoch: number;
}

/** Broadcast when the PWA theme catalog revision changes. */
export interface ThemeCatalogChangedEvent {
  type: 'theme_catalog_changed';
  revision: number;
}

export interface PendingNotification {
  sessionId: string;
  notificationId: number;
  reason: 'idle' | 'interaction' | 'download';
  itemId?: string;
}

/** Complete for this user through version. Pushes with a higher id can arrive
 *  ahead of their snapshot and must not be dismissed by this one. */
export interface NotificationStateEvent {
  type: 'notification_state';
  user: string;
  version: number;
  pending: Array<PendingNotification>;
}

/** One child view a user holds open. `path` is root-relative. */
export interface UserOpenViewRef {
  /** Child session id — the session the view renders. */
  sessionId: string;
  /** Root session that owns the borrowed runtime. */
  rootSessionId: string;
  path: AgentPath;
  /** Workspace of the root, used to route without a workspace scan. */
  workspacePath: string;
}

/** Server → client. Sent in the connect burst and after any change to this
 *  user's profile. Recipients replace their local view with `sessions`. */
export interface UserSessionsChangedEvent {
  type: 'user_sessions_changed';
  automatic?: boolean;
  /** The user's full open-session set — server truth, not a delta. */
  sessions: Array<{ sessionId: string; workspacePath: string }>;
  /** The user's open child views. Addressed by root and path, never chips. */
  views: Array<UserOpenViewRef>;
  /** Every open session id in chip order — always the same members as
   *  `sessions`. */
  order: Array<string>;
  /** The user's selected session: shared across their connections, so every
   *  one of them highlights it and navigates to it. Null when nothing is
   *  selected, and never an id outside `sessions`. */
  selectedSessionId: string | null;
  /** Epoch of `order`, bumped on every accepted reorder. Clients send it back
   *  as `baseVersion` so a whole-order write computed against a superseded
   *  order is refused instead of silently clobbering it. */
  orderVersion: number;
  /** The saved theme override, or null when this user follows the server default.
   *  Optional for additive compatibility with older servers. */
  selectedThemeId?: string | null;
  /** True when this user has no server profile yet (never linked).
   *  Gates migration: only a fresh profile adopts a connection's
   *  pre-existing local set. */
  fresh: boolean;
}

export interface SessionRestoreEvent {
  type: 'session_restore';
  sessionId: string;
  mode: RestoreMode;
  status: 'started' | 'completed';
}

export interface BufferedEventsEvent {
  type: 'buffered_events';
  sessionId: string;
  events: Array<PimoteSessionEvent>;
}

/** Live transport envelope for several adjacent streaming events. */
export interface EventBatchEvent {
  type: 'event_batch';
  events: Array<PimoteEvent>;
}

export interface FullResyncEvent {
  hasOlder?: boolean;
  type: 'full_resync';
  sessionId: string;
  cursor?: number;
  replayId?: string;
  /** Compaction changes the transcript without replacing the running session. */
  reason?: 'compaction';
  pendingSteeringMessages?: ReadonlyArray<string>;
  chat?: SessionChatSnapshot;
  state: ConversationState;
  messages: Array<PimoteAgentMessage>;
  /** Current native branch, including hidden and metadata-only entries. */
  branchEntryIds?: ReadonlyArray<string>;
  /** The message pi is streaming at snapshot time, as far as it has streamed.
   *  Later message_update deltas extend its last block. */
  streamingMessage?: StreamingMessage;
  /** Tool calls executing at snapshot time; their updates and ends follow live. */
  runningToolCallIds?: Array<string>;
  /** Calls captured by this live runtime, not read from the session file. */
  codemodeExecutions?: Array<PimoteCodemodeExecution>;
}

/** Start of a chunked full transcript resync. Clients emit one ordinary
 *  `full_resync` only after all chunks arrive. */
export interface FullResyncStartEvent {
  hasOlder?: boolean;
  type: 'full_resync_start';
  sessionId: string;
  cursor?: number;
  replayId?: string;
  snapshotId: string;
  totalMessages: number;
  totalBranchEntryIds?: number;
  hasStreamingMessage?: boolean;
  hasRunningToolCallIds?: boolean;
  hasCodemodeExecutions?: boolean;
  hasChat?: boolean;
  reason?: FullResyncEvent['reason'];
  pendingSteeringMessages?: ReadonlyArray<string>;
  chat?: SessionChatSnapshot;
  state: ConversationState;
  branchEntryIds?: ReadonlyArray<string>;
  streamingMessage?: StreamingMessage;
  runningToolCallIds?: Array<string>;
  codemodeExecutions?: Array<PimoteCodemodeExecution>;
}

/** Ordered transcript page for an in-progress full resync. */
export interface FullResyncChunkEvent {
  type: 'full_resync_chunk';
  sessionId: string;
  snapshotId: string;
  offset: number;
  messages: Array<PimoteAgentMessage>;
}

/** Ordered native branch-id page for an in-progress full resync. */
export interface FullResyncBranchChunkEvent {
  type: 'full_resync_branch_chunk';
  sessionId: string;
  snapshotId: string;
  offset: number;
  ids: Array<string>;
}

/** UTF-8-safe fragment of the serialized root message array. */
export interface FullResyncJsonChunkEvent {
  type: 'full_resync_json_chunk';
  sessionId: string;
  snapshotId: string;
  offset: number;
  data: string;
  final: boolean;
}

/** UTF-8-safe fragment of a large resync field. */
export interface FullResyncDataChunkEvent {
  type: 'full_resync_data_chunk';
  sessionId: string;
  snapshotId: string;
  field: 'streamingMessage' | 'runningToolCallIds' | 'codemodeExecutions' | 'chat';
  offset: number;
  data: string;
  final: boolean;
}

/** Transcript, settings, recovery, and resync frames for one session surface. */
export type PimoteSurfaceEvent =
  | TranscriptSyncEvent
  | PimoteSessionEvent
  | BufferedEventsEvent
  | ConnectionRestoredEvent
  | SessionSettingsChangedEvent
  | SessionStateChangedEvent
  | QueuedDraftsRestoredEvent
  | SessionRestoreEvent
  | FullResyncEvent
  | FullResyncStartEvent
  | FullResyncChunkEvent
  | FullResyncBranchChunkEvent
  | FullResyncJsonChunkEvent
  | FullResyncDataChunkEvent;

/** Root-scoped board directory, refreshed on attach or membership changes. History is fetched separately. */
export interface SubagentBoardsEvent {
  type: 'subagent_boards';
  sessionId: string;
  boards: ReadonlyArray<SubagentBoard>;
}

/** A live or replayed board post. Its sequence is local to the board, not the root replay cursor. */
export interface SubagentBoardPostEvent extends SessionEventBase {
  type: 'subagent_board_post';
  post: SubagentBoardPost;
}

/** A live preview without replay cursors or child-view state. */
export interface SubagentStepEvent {
  type: 'subagent_step';
  sessionId: string;
  watchId: string;
  step: {
    block: PimoteMessageContent;
    recentCost?: RecentTurnCost;
    preceding?: ReadonlyArray<PimoteMessageContent>;
    status?: 'running' | 'completed';
    output?: string;
    failed?: boolean;
  } | null;
}

/** Root-scoped hierarchy snapshot. Topology events at or below its `sequence` are already included. */
export type SubagentSnapshotEvent = { type: 'subagent_snapshot'; sessionId: string } & SubagentTopologySnapshot;

/**
 * Error codes of a failed subagent_open_view. `subagent_view_unavailable` is
 * final: the ready provider has no child at the path. `subagent_view_retry`
 * means the host is starting, replacing, or restoring; the client keeps the
 * view and opens it again later.
 */
export type SubagentOpenViewErrorCode = 'subagent_view_unavailable' | 'subagent_view_retry';

/** Response payload returned by subagent_open_view. The transcript payload
 *  travels as `subagent_view_snapshot` or `subagent_view_event` frames ahead
 *  of this response, so the response says which kind arrived. */
export interface SubagentOpenViewResponseData {
  path: AgentPath;
  incarnation: string;
  /** Child cursor after the attach. */
  viewCursor: SubagentViewCursor;
  /** `events` when the supplied cursor replayed, `snapshot` otherwise. */
  mode: 'events' | 'snapshot';
  meta?: ConversationMeta;
  commands?: Array<CommandInfo>;
}

/** Full child transcript and state at an independent view cursor. */
export interface SubagentViewSnapshot extends Omit<FullResyncEvent, 'type' | 'sessionId'> {
  type: 'subagent_view_snapshot';
  sessionId: string;
  childSessionId: string;
  path: AgentPath;
  incarnation: string;
  viewCursor: SubagentViewCursor;
  /** Identifies the server-owned child surface that produced this snapshot. */
  viewGeneration?: string;
}

/** Identifies the child surface used by a view before its state arrives. */
export interface SubagentViewGenerationEvent {
  type: 'subagent_view_generation';
  sessionId: string;
  childSessionId: string;
  path: AgentPath;
  incarnation: string;
  viewGeneration: string;
}

/** Native Pi event on a child-view cursor. */
export interface SubagentViewEvent {
  type: 'subagent_view_event';
  sessionId: string;
  childSessionId: string;
  path: AgentPath;
  incarnation: string;
  viewCursor: SubagentViewCursor;
  viewGeneration?: string;
  event: PimoteSurfaceEvent;
}

/** A child view closed because its runtime was replaced, became unavailable,
 *  or was torn down. The last observer leaving closes the view silently. */
export interface SubagentViewClosedEvent {
  type: 'subagent_view_closed';
  sessionId: string;
  path: AgentPath;
  incarnation: string;
  reason: 'replaced' | 'unavailable' | 'teardown';
}

/** Provider topology change in the parent replay stream. `sequence` is the provider's; `cursor` is the root surface's. */
export type SubagentTopologyEvent = SessionEventBase & { type: 'subagent_event' } & SdkSubagentTopologyEvent;

export interface PanelUpdateEvent {
  type: 'panel_update';
  sessionId: string;
  cards: Array<Card>;
}

export type DownloadUpdateCause = 'offered' | 'restored' | 'consumed' | 'revoked';

/** A pending, user-approved file download offered by the agent. */
export interface DownloadItem {
  /** Server-generated opaque, single-use registration identifier. */
  id: string;
  /** Filename derived from the validated source path. */
  filename: string;
  /** File size captured when the registration was offered. */
  sizeBytes: number;
  /** Same-origin, single-use attachment route. */
  href: string;
}

/** An offered snapshot identifies the exact newly offered item without relying on list order. */
export interface DownloadOfferedUpdateEvent {
  type: 'download_update';
  sessionId: string;
  cause: 'offered';
  offeredDownloadId: string;
  downloads: Array<DownloadItem>;
}

/** A silent full replacement snapshot after restore, consumption, or revocation. */
export interface DownloadSnapshotUpdateEvent {
  type: 'download_update';
  sessionId: string;
  cause: Exclude<DownloadUpdateCause, 'offered'>;
  downloads: Array<DownloadItem>;
}

/** Full replacement snapshot of a session's pending file downloads. */
export type DownloadUpdateEvent = DownloadOfferedUpdateEvent | DownloadSnapshotUpdateEvent;

/**
 * Server-initiated client navigation request. Emitted by extensions that
 * register a new same-origin surface (e.g. `pimote_static_host`). The client
 * opens static reports in a new tab on desktop and in the current tab on
 * mobile. The client decides whether to act — the static-host extension emits
 * this only when the session is the one that issued the tool call, but clients
 * should still ignore the event when the targeted `sessionId` is not the
 * currently viewed session to avoid yanking users browsing elsewhere.
 */
export interface NavigateEvent {
  type: 'pimote_navigate';
  sessionId: string;
  /** Same-origin URL to navigate to. */
  url: string;
}

/**
 * Success response to a CallBindCommand. Carries the per-call WebRTC
 * signalling endpoint the client should connect to. The PWA obtains
 * Cloudflare Realtime TURN credentials directly from speechmux in its
 * `/signal` `session` response; pimote no longer mints or proxies either
 * the per-call auth token (Cloudflare Access is the auth boundary on
 * `/signal`) or TURN creds.
 *
 * Failed binds return a standard PimoteResponse with `success: false` and an
 * error string that is one of CallBindErrorCode.
 */
export interface CallBindResponse {
  type: 'call_bind_response';
  /** Correlates with the originating CallBindCommand.id */
  id: string;
  sessionId: string;
  webrtcSignalUrl: string;
}

/** The peer connection to speechmux has been established. */
export interface CallReadyEvent {
  type: 'call_ready';
  sessionId: string;
}

export type CallEndReason = 'user_hangup' | 'displaced' | 'server_ended' | 'error';

export interface CallEndedEvent {
  type: 'call_ended';
  sessionId: string;
  reason: CallEndReason;
}

export type CallStatus = 'binding' | 'ringing' | 'connected' | 'ended';

export interface CallStatusEvent {
  type: 'call_status';
  sessionId: string;
  status: CallStatus;
}

/**
 * Custom entry customType appended by the voice extension when it observes a
 * speechmux rollback/abort frame. The payload records the user-heard watermark
 * so persisted scrollback carries evidence of the interrupt even though pi
 * itself leaves no assistant entry for an aborted turn.
 */
export const VOICE_INTERRUPT_CUSTOM_TYPE = 'pimote:voice:interrupt';

export interface VoiceInterruptEntryData {
  /** Characters the user actually heard before the cutoff. Empty for pure abort. */
  heard_text: string;
  kind: 'abort' | 'rollback';
}

/**
 * A single step in an interactive login flow, server → client. Rendered
 * generically by the login modal. `prompt`/`select` steps carry a `requestId`
 * the client echoes back via `login_input` to resolve the pending input. The
 * `done` step is terminal. Login is global (not session-scoped), so this event
 * carries no `sessionId`.
 */
export type LoginStep =
  | { kind: 'auth'; url: string; instructions?: string }
  | { kind: 'device_code'; userCode: string; verificationUri: string; expiresInSeconds?: number }
  | { kind: 'prompt'; requestId: string; message: string; placeholder?: string; allowEmpty?: boolean }
  | { kind: 'select'; requestId: string; message: string; options: Array<{ id: string; label: string }> }
  | { kind: 'progress'; message: string }
  | { kind: 'info'; message: string; links?: Array<{ url: string; label?: string }> }
  | { kind: 'done'; success: boolean; providerName: string; error?: string };

export interface LoginStepEvent {
  type: 'login_step';
  step: LoginStep;
}

/**
 * Advertised once when a client WebSocket connection opens (every connection,
 * including reconnects, gets a fresh copy). Features the server has not
 * enabled carry `false` so clients can hide the related UI affordances.
 */
export interface ServerCapabilitiesEvent {
  type: 'server_capabilities';
  /** Local origin for qualifying legacy session IDs. */
  serverId?: string;
  /** Voice calling is configured (speechmux signalling + LLM WS URLs). */
  voice: boolean;
  /** Durable Apps gateway is configured (publicUrlTemplate + caddyAdminUrl). */
  apps?: boolean;
  /** Harnesses available for session creation, including the native default. */
  harnesses?: Array<SessionHarnessDescriptor>;
  /** Always empty. Required by cached prerelease browser clients. */
  tagSnippets: Array<string>;
}

export interface UpdateStatus {
  currentVersion: string;
  latestVersion: string;
  releaseUrl: string;
}

export interface UpdateAvailableEvent extends UpdateStatus {
  type: 'update_available';
}

export interface VersionMismatchEvent {
  type: 'version_mismatch';
  serverVersion: string;
}

export type PimoteEvent =
  | { type: 'conversations_changed' }
  | TranscriptSyncEvent
  | RotationEvent
  | PimoteSessionEvent
  | EventBatchEvent
  | ExtensionUiRequestEvent
  | ExtensionUiResolvedEvent
  | SessionConflictEvent
  | QueuedDraftsRestoredEvent
  | SessionOpenedEvent
  | SessionClosedEvent
  | SessionDeletedEvent
  | SessionRenamedEvent
  | SessionArchivedEvent
  | SessionReplacedEvent
  | SessionStateChangedEvent
  | SessionSettingsChangedEvent
  | SessionCommandsChangedEvent
  | ConnectionRestoredEvent
  | WorkspacesChangedEvent
  | ThemeCatalogChangedEvent
  | AppsChangedEvent
  | ChangeHistoryChangedEvent
  | NotificationStateEvent
  | UserSessionsChangedEvent
  | SessionInvitationEvent
  | SessionRestoreEvent
  | BufferedEventsEvent
  | FullResyncEvent
  | FullResyncStartEvent
  | FullResyncChunkEvent
  | FullResyncBranchChunkEvent
  | FullResyncJsonChunkEvent
  | FullResyncDataChunkEvent
  | SubagentStepEvent
  | SubagentSnapshotEvent
  | SubagentBoardsEvent
  | SubagentViewSnapshot
  | SubagentViewGenerationEvent
  | SubagentViewEvent
  | SubagentViewClosedEvent
  | PanelUpdateEvent
  | DownloadUpdateEvent
  | NavigateEvent
  | CallBindResponse
  | CallReadyEvent
  | CallEndedEvent
  | CallStatusEvent
  | LoginStepEvent
  | VersionMismatchEvent
  | ServerCapabilitiesEvent
  | UpdateAvailableEvent;

export interface PimoteResponse<T = unknown> {
  /** Matches the `id` from the originating PimoteCommand */
  id: string;
  success: boolean;
  data?: T;
  error?: string;
}

export type PimoteServerMessage = PimoteEvent | PimoteResponse;

export type PimoteClientMessage = PimoteCommand;
