import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { ToolRegistry } from './registry.js';
import { realpath } from 'node:fs/promises';
import type { Static } from '@earendil-works/pi-schema';
import { sep } from 'node:path';
import { arr, bool, int, nullable, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { NATIVE_HARNESS_ID } from '../conversation-features.js';
import { toolObject } from '../tool-parameters.js';
import { startQueueConversation } from '../federation/queue-workspaces.js';
import { localConversationId, originOf, qualifyId } from '../federation/identity.js';
import { enrichActiveConversationCounts, isValidWorkspaceName } from '../workspace-registry.js';
import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { JsonToolResult } from '../tool-result.js';
import { omitBlank } from './arguments.js';
import { rowResult } from './row-result.js';
import type { WorkspaceInfo } from '../../../shared/dist/index.js';
import { seedAgentWorkspace } from './seed.js';
import type { ManagerToolContext } from './types.js';
import { registerManagerSetTheme, registerManagerThemeDemo } from './theme-tools.js';
import { enableToolSearch } from './tool-search.js';
import { registerManagerTaskTools } from './task-tools.js';
import { registerTaskLifecycle } from './task-lifecycle.js';
import { registerDirectoryTools } from './directory-tools.js';
import { registerSettingsTools } from './settings-tools.js';
import { registerCompletionTools } from './completion-tools.js';
import { archiveFromQueue, registerRotationTools, registerSubscriptionTools } from './rotation-tools.js';

/** Excerpt length for firstMessage in list rows. */
const FIRST_MESSAGE_EXCERPT_LENGTH = 200;

/** One-line structural hint, embedded at the error sites where the workspace
 *  model's leaf rule decides between a retry and a different shape. */
const NESTING_HINT =
  'Included workspaces (code or Agent) are leaves — nested directories inside them stay undiscovered. ' +
  'Hub members join by canonical path (kind "hub") as symlinks, never nested inline.';

/** Collapse whitespace and truncate to `maxLength` with an ellipsis. */
function excerpt(text: string, maxLength = FIRST_MESSAGE_EXCERPT_LENGTH): string {
  const normalized = text.replaceAll(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  const prefix = normalized.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, '');
  return `${prefix}…`;
}

/** Human-readable message for a caught failure. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether a creation failure is a name collision (existing destination). */
function isCollision(error: unknown): boolean {
  if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'EEXIST') {
    return true;
  }
  return error instanceof Error && error.message.includes('already exists');
}

/** Live status of one open conversation, mirrored from ManagedConversationSummary. */
const CONVERSATION_STATUS = oneOf(['working', 'idle']);

/** Output schemas: the machine-readable contract for each tool's
 *  structuredContent. */
const RepoInfoSchema = obj({
  path: str(),
  name: str(),
  branch: nullable(str()),
  dirty: bool(),
  ahead: int(),
  behind: int(),
  worktreePath: opt(
    str({ description: 'Present for worktree hub members: the nested checkout inside the hub whose git facts these are. The canonical path stays the source repo.' }),
  ),
  lastActivity: opt(int()),
  missing: opt(bool()),
  tags: opt(arr(str())),
});

const AgentInfoSchema = obj({
  name: opt(str()),
  description: opt(str()),
});

/** Structured output for `pimote_find_workspaces`: the complete `WorkspaceInfo`
 *  row. The defaulted fields (favorite/archived/missing false, tags empty,
 *  counts zero) are required. Repo facts and
 *  hub member inventory stay explicit so the single list tool answers both. */
const WorkspaceMemberInfoSchema = obj({
  path: str({ description: 'Canonical source/member identity used by add and remove commands; the symlink target or worktree source checkout.' }),
  name: str({ description: 'Hub-side member basename.' }),
  nature: oneOf(['code', 'agent']),
  representation: oneOf(['symlink', 'worktree'], { description: 'How this member is materialized inside the hub.' }),
  worktreePath: opt(str({ description: 'Present for code worktree members: the checkout inside the hub.' })),
});

const WorkspaceInfoSchema = obj({
  folderPath: opt(arr(str())),
  path: str({ description: 'Canonical path — the workspace identity and curation key.' }),
  name: str({ description: 'Workspace basename; Agents carry the basename here, not their display name.' }),
  nature: oneOf(['code', 'agent']),
  agent: opt(AgentInfoSchema),
  shortcutCount: int({ description: 'Immediate shortcut occurrences. Hub identity is reported by `hub`.' }),
  hub: opt(
    obj({
      representation: oneOf(['symlink', 'worktree'], {
        description: 'How the hub materializes its code members. Present for every discovered or promised hub.',
      }),
    }),
  ),
  favorite: bool(),
  archived: bool(),
  tags: arr(str()),
  missing: bool({ description: 'Source-listed repo/hub absent on disk.' }),
  repos: opt(arr(RepoInfoSchema, { description: 'Hub-member git facts, derived from member symlinks or a source promise.' })),
  members: opt(arr(WorkspaceMemberInfoSchema, { description: 'Hub membership from the on-disk shape: symlink members plus Git-verified nested worktree members.' })),
  repo: opt(RepoInfoSchema),
  lastActivity: opt(int()),
  userTags: opt(arr(str())),
  taskCount: opt(int()),
  archivedTaskCount: opt(int()),
  matchedConversationIds: opt(arr(str())),
  openConversationCount: opt(int()),
  openUsers: opt(arr(str())),
  activeConversationCount: int(),
  externalProcessCount: int(),
});

/** Pure row shaping at the tool boundary: the `WorkspaceInfo` row with every
 *  defaulted field made concrete, so each emitted row satisfies the output
 *  schema even when a source row omits a defaulted field. */
function applyWorkspaceDefaults(workspace: WorkspaceInfo): WorkspaceInfo {
  return {
    ...workspace,
    shortcutCount: workspace.shortcutCount ?? 0,
    favorite: workspace.favorite ?? false,
    archived: workspace.archived ?? false,
    tags: workspace.tags ?? [],
    missing: workspace.missing ?? false,
    activeConversationCount: workspace.activeConversationCount ?? 0,
    externalProcessCount: workspace.externalProcessCount ?? 0,
  };
}

/** One conversation row of `pimote_find_conversations`: a disk record with live state
 *  patched on when the conversation is open. */
const ConversationRowSchema = obj({
  id: str(),
  harnessId: opt(str({ description: 'Harness identifier for a Conversation on an external harness.' })),
  harnessLabel: opt(str({ description: 'Display name of the external harness.' })),
  name: opt(str()),
  firstMessage: str({
    maxLength: FIRST_MESSAGE_EXCERPT_LENGTH + 1,
    description: `Whitespace-collapsed first-message excerpt, at most ${FIRST_MESSAGE_EXCERPT_LENGTH} characters plus an ellipsis when shortened.`,
  }),
  modified: str(),
  workspacePath: str(),
  open: bool(),
  status: opt(CONVERSATION_STATUS),
  needsAttention: opt(bool({ description: 'Present when open: the Conversation settled and was not subsequently viewed. Not a pending-decision indicator.' })),
  archived: bool(),
  messageCount: int(),
});

type ConversationRow = Static<typeof ConversationRowSchema>;

/** Spill pointer on a list-tool payload: all matching rows
 *  live in a JSONL file the agent searches with jq/grep (see spill.ts). */
const SpillInfoSchema = obj({
  file: str({ description: 'Absolute path of the spill file holding all rows (one JSON object per line).' }),
  rows: int({ description: 'Number of rows in the spill file.' }),
  bytes: int({ minimum: 0, description: 'UTF-8 byte size of the spill file.' }),
  hint: str({ description: 'How to search the spill file with jq/grep.' }),
});

const ConversationArchiveOutcomeSchema = obj({
  conversationId: str(),
  outcome: oneOf(['archived', 'pending', 'open_slot_evicted', 'not_found', 'error']),
  archiveId: opt(str()),
  error: opt(str()),
});

const ConversationResumeOutcomeSchema = obj({
  conversationId: str(),
  workspacePath: opt(str()),
  outcome: oneOf(['resumed', 'already_open', 'not_found']),
});

/** Structured output for the workspace/hub mutations that resolve to a path. */
const WorkspacePathResultSchema = obj({
  workspacePath: str({ description: 'Canonical path of the affected workspace.' }),
});

/** One per-member outcome of `pimote_update_hub_members`. */
const MemberOutcomeSchema = obj({
  memberPath: str(),
  action: oneOf(['add', 'remove']),
  outcome: oneOf(['added', 'removed', 'error']),
  error: opt(str({ description: 'Registry message, present only on outcome "error".' })),
});

type MemberOutcome = Static<typeof MemberOutcomeSchema>;

/** Canonical containment: `path` is `root` itself or a true descendant. A
 *  sibling sharing only the root's string prefix is outside. */
function isCanonicalWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** Resolve parentPath and the configured roots to their canonical forms.
 *  Returns the canonical parent, or a string error when resolution fails or
 *  the parent sits outside every scan root (symlink escapes included). */
async function resolveParentInRoot(parentPath: string, roots: ReadonlyArray<string>): Promise<{ parentPath: string } | { error: string }> {
  let canonicalParent: string;
  let canonicalRoots: Array<string>;
  try {
    [canonicalParent, ...canonicalRoots] = await Promise.all([realpath(parentPath), ...roots.map((root) => realpath(root))]);
  } catch (error) {
    return { error: `cannot resolve paths: ${errorMessage(error)}` };
  }
  if (!canonicalRoots.some((root) => isCanonicalWithin(canonicalParent, root))) {
    return { error: `parentPath is not under any scan root: ${parentPath}` };
  }
  return { parentPath: canonicalParent };
}

/** Workspace-text match: Agent display name, name, path, tags. Conversation content
 *  never matches here — `pimote_find_conversations` owns it (revising the DR-074
 *  two-tier fold). */
function filterByQuery(rows: Array<WorkspaceInfo>, query: string): Array<WorkspaceInfo> {
  return rows.filter((row) => [row.agent?.name ?? row.name, row.name, row.path, ...row.tags].some((text) => text.toLowerCase().includes(query)));
}

async function listWorkspaceRows(context: ManagerToolContext, signal?: AbortSignal): Promise<Array<WorkspaceInfo>> {
  return (await context.workspaces.listLazy?.(signal)) ?? context.workspaces.list(signal);
}

const FindConversationsParametersSchema = toolObject({
  query: opt(str({ description: 'Case-insensitive substring of Conversation name or first message, default no text filter, with blank equivalent to omission.' })),
  workspacePath: opt(str({ description: 'Exact primary or task workspace path, default all known workspaces including archived tasks.' })),
  open: opt(bool({ description: 'true keeps only Conversations held by live slots, false applies no open-state filter, default false.' })),
  includeArchived: opt(bool({ description: 'Include archived Conversations, default false.' })),
});

function orchestrationExtension(context: ManagerToolContext) {
  const boundUsername = context.queue?.requester;
  const { serverId = '' } = context;
  return (pi: ToolRegistry) => {
    pi.registerTool({
      name: 'pimote_find_workspaces',
      label: 'Find workspaces',
      exposure: 'direct',
      promptSnippet: 'Locate workspaces and hub members by their identity or curation.',
      promptGuidelines: ['When the target is known, narrow pimote_find_workspaces or pimote_find_conversations instead of requesting broad listings.'],
      description:
        'Returns workspaces with known identities, curation, git facts, hub membership, and live Conversation counts. ' +
        'Large results include a prefix and a spill path to all JSONL rows or a warning if saving failed; scripts receive all rows.',
      parameters: toolObject({
        query: opt(str({ description: 'Case-insensitive substring of workspace name, path, tags, or Agent name, default no text filter, with blank equivalent to omission.' })),
        nature: opt(oneOf(['code', 'agent'], { description: 'Filter by code or agent, default both.' })),
        hub: opt(bool({ description: 'true selects hubs, false excludes hubs, omission includes both.' })),
        includeArchived: opt(bool({ description: 'Include archived workspaces, default false.' })),
      }),
      annotations: { readOnlyHint: true },
      prepareArguments: omitBlank('nature', 'query'),
      outputSchema: obj({
        workspaces: arr(WorkspaceInfoSchema),
        spill: opt(SpillInfoSchema),
        warning: opt(str({ description: 'Model-facing warning when overflow could not be saved.' })),
      }),
      execute: async (_callId, params, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        let workspaces: Array<WorkspaceInfo>;
        try {
          workspaces = await listWorkspaceRows(context, signal);
        } catch (error) {
          // An abort propagates as a throw: pi records cancellation, not a
          // tool failure the model would answer.
          if (error instanceof Error && error.name === 'AbortError') {
            throw error;
          }
          return errorToolResult(`failed to list workspaces: ${errorMessage(error)}`);
        }
        enrichActiveConversationCounts(workspaces, context.conversations.getAllConversations());
        let rows = (context.taskWorkspaces?.decorate(workspaces) ?? workspaces).map(applyWorkspaceDefaults);
        if (params.nature !== undefined) {
          rows = rows.filter((row) => row.nature === params.nature);
        }
        if (params.hub !== undefined) {
          rows = rows.filter((row) => (row.hub !== undefined) === params.hub);
        }
        if (!params.includeArchived) {
          rows = rows.filter((row) => !row.archived);
        }
        const query = params.query?.trim().toLowerCase() || undefined;
        if (query !== undefined) {
          rows = filterByQuery(rows, query);
        }
        void Promise.resolve(context.workspaces.requestStatusRefresh?.(rows)).catch(() => {});
        const results = rows.map((row) => (row.matchedConversationIds ? { ...row, matchedConversationIds: row.matchedConversationIds.map((id) => qualifyId(serverId, id)) } : row));
        return rowResult('pimote_find_workspaces', 'workspaces', results, signal);
      },
    });

    pi.registerTool({
      name: 'pimote_find_conversations',
      label: 'Find Conversations',
      exposure: 'direct',
      promptSnippet: 'Search saved Conversations and check their runtime activity.',
      promptGuidelines: ['For first messages or Conversation activity, use pimote_find_conversations instead of pimote_find_workspaces.'],
      description:
        'Returns Conversations from known workspaces, combining saved history and live state, sorted newest first. Includes the harness catalog when an external choice is available. ' +
        'Large results include a prefix and a spill path to all JSONL rows or a warning if saving failed; scripts receive all rows.',
      parameters: FindConversationsParametersSchema,
      prepareArguments: omitBlank('workspacePath', 'query'),
      annotations: { readOnlyHint: true },
      outputSchema: obj({
        conversations: arr(ConversationRowSchema),
        harnesses: opt(arr(obj({ id: str(), label: str(), default: opt(bool()) }))),
        spill: opt(SpillInfoSchema),
        warning: opt(str({ description: 'Model-facing warning when overflow could not be saved.' })),
      }),
      execute: async (_callId, params, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        const query = params.query?.trim().toLowerCase() || undefined;
        let workspaces: Array<WorkspaceInfo>;
        try {
          workspaces = await listWorkspaceRows(context, signal);
        } catch (error) {
          // An abort propagates as a throw: pi records cancellation, not a
          // tool failure the model would answer.
          if (error instanceof Error && error.name === 'AbortError') {
            throw error;
          }
          return errorToolResult(`failed to list conversations: ${errorMessage(error)}`);
        }
        const known = new Set([...workspaces.map((workspace) => workspace.path), ...(context.taskWorkspaces?.paths() ?? [])]);
        let workspacePaths: Array<string>;
        if (params.workspacePath !== undefined) {
          if (!known.has(params.workspacePath)) {
            return errorToolResult(`unknown workspace: ${params.workspacePath} — use pimote_find_workspaces to see known workspaces`);
          }
          workspacePaths = [params.workspacePath];
        } else {
          workspacePaths = [...known];
        }

        const openById = new Map(context.conversations.getAllConversations().map((conversation) => [conversation.conversationId, conversation]));

        const rows: Array<ConversationRow> = [];
        const recordsByWorkspace = await Promise.all(
          workspacePaths.map(async (workspacePath) => ({ workspacePath, records: await context.conversations.listDiskConversations(workspacePath, signal) })),
        );
        // The per-workspace port races its shared fills (DR-072); this boundary
        // check guarantees the tool rejects on abort even when a port
        // implementation completed its work anyway.
        signal?.throwIfAborted();
        for (const { workspacePath, records } of recordsByWorkspace) {
          for (const record of records) {
            if (!params.includeArchived && record.archived) {
              continue;
            }
            const openConversation = openById.get(record.id);
            if (params.open === true && openConversation === undefined) {
              continue;
            }
            if (query !== undefined) {
              const haystack = `${record.name ?? ''}\n${record.firstMessage}`.toLowerCase();
              if (!haystack.includes(query)) {
                continue;
              }
            }
            const row: ConversationRow = {
              id: qualifyId(serverId, record.id),
              harnessId: record.harnessId,
              harnessLabel: record.harnessLabel,
              name: record.name,
              firstMessage: excerpt(record.firstMessage),
              modified: record.modified,
              workspacePath,
              open: openConversation !== undefined,
              archived: record.archived,
              messageCount: record.messageCount,
            };
            if (openConversation) {
              row.status = openConversation.status;
              row.needsAttention = openConversation.needsAttention;
            }
            rows.push(row);
          }
        }

        // Newest first; ISO 8601 timestamps compare chronologically as strings.
        rows.sort((a, b) => (a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : 0));
        const catalog = context.conversations.listHarnesses?.();
        const harnesses = catalog?.some(({ id }) => id !== NATIVE_HARNESS_ID) ? catalog.map(({ id, label, default: isDefault }) => ({ id, label, default: isDefault })) : undefined;
        return rowResult('pimote_find_conversations', 'conversations', rows, signal, { harnesses });
      },
    });

    pi.registerTool({
      name: 'pimote_start_conversation',
      label: 'Start Conversation',
      exposure: 'direct',
      executionMode: 'sequential',
      annotations: { destructiveHint: false },
      promptSnippet: 'Start a Conversation or reach an Agent in its pinned chat.',
      promptGuidelines: ['If the user names a harness, use pimote_find_conversations to check available choices before pimote_start_conversation.'],
      description:
        'Opens the pinned chat for an Agent or creates a Conversation in a workspace or active task, returning conversationId, workspacePath, and firstMessageSent. ' +
        'firstMessageSent confirms a nonblank message dispatch was requested, not that the background run completed.',
      parameters: toolObject({
        workspacePath: str({
          minLength: 1,
          description:
            boundUsername === undefined ? 'Absolute canonical primary path or active task path.' : 'Primary or active task path. Use the full queue path for remote work.',
        }),
        firstMessage: opt(str({ description: 'Initial user message dispatched in the background, omitted or blank for no dispatch.' })),
        harnessId: opt(str({ description: 'Registered harness identifier. Omit or leave blank to use the Pimote default model and effort.' })),
      }),
      outputSchema: obj({
        conversationId: str(),
        workspacePath: str(),
        firstMessageSent: bool(),
      }),
      execute: async (_callId, params, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        const firstMessage = params.firstMessage?.trim() || undefined;
        const harnessId = params.harnessId?.trim() || undefined;
        if (boundUsername !== undefined && originOf(params.workspacePath)) {
          const conversationId = await startQueueConversation(context.queue?.peers, params.workspacePath, firstMessage, harnessId);
          return jsonToolResult({ conversationId, workspacePath: params.workspacePath, firstMessageSent: firstMessage !== undefined });
        }
        if (params.workspacePath === context.config.managerRoot) {
          return errorToolResult('The Manager cannot start a Conversation with itself.');
        }
        const workspaces = await listWorkspaceRows(context, signal);
        signal?.throwIfAborted();
        const primary = context.taskWorkspaces?.primaryFor(params.workspacePath);
        if (!workspaces.some((workspace) => workspace.path === (primary ?? params.workspacePath))) {
          return errorToolResult(`unknown workspace: ${params.workspacePath} — use pimote_find_workspaces to see known workspaces`);
        }
        const conversationId = harnessId
          ? await context.conversations.openConversation(params.workspacePath, firstMessage, harnessId)
          : await context.conversations.openConversation(params.workspacePath, firstMessage);
        return jsonToolResult({ conversationId: qualifyId(serverId, conversationId), workspacePath: params.workspacePath, firstMessageSent: firstMessage !== undefined });
      },
    });

    pi.registerTool({
      name: 'pimote_resume_conversation',
      label: 'Resume Conversation',
      exposure: 'direct',
      executionMode: 'sequential',
      annotations: { destructiveHint: false },
      promptSnippet: 'Reopen a saved Conversation while preserving its history and identity.',
      promptGuidelines: ['For an existing Conversation, use pimote_resume_conversation instead of pimote_start_conversation.'],
      description:
        'Reopens the original saved Conversation and clears its archive flag when needed. ' +
        'Returns conversationId, workspacePath when found, and outcome: resumed, already_open, or not_found, without creating a replacement.',
      parameters: toolObject({
        conversationId: str({ minLength: 1, description: 'Existing Conversation identifier to resume.' }),
      }),
      outputSchema: ConversationResumeOutcomeSchema,
      execute: async (_callId, params, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        let conversationId: string;
        try {
          conversationId = localConversationId(serverId, params.conversationId);
        } catch (error) {
          return errorToolResult(errorMessage(error));
        }
        const result = await context.conversations.resumeConversation(conversationId);
        return jsonToolResult({ ...result, conversationId: qualifyId(serverId, result.conversationId) });
      },
    });

    const archiveFields = { conversationIds: arr(str({ minLength: 1 }), { minItems: 1, description: 'One or more Conversation identifiers to archive.' }) };
    pi.registerTool({
      name: 'pimote_archive_conversations',
      label: 'Archive Conversations',
      exposure: 'direct',
      executionMode: 'sequential',
      annotations: { destructiveHint: false },
      promptSnippet: 'Hide unwanted Conversations without deleting their saved history.',
      description:
        (boundUsername === undefined
          ? 'Archives idle Conversations for everyone without retiring task checkouts. With username, only Conversations in that user’s queue qualify and other connected participants get the shared countdown; without it, connected participants block archiving. '
          : 'Archives idle Conversations for everyone without retiring task checkouts. While monitoring, only Conversations in the requester’s queue qualify and other connected participants get the shared countdown. Otherwise saved Conversations can be archived, but connected participants block archiving. ') +
        'Returns results with conversationId and outcome (archived, pending with archiveId, open_slot_evicted, not_found, or error with a reason).',
      parameters:
        boundUsername === undefined
          ? toolObject({
              ...archiveFields,
              username: opt(str({ minLength: 1, description: 'Username initiating a queue archive; omit for saved records outside a user queue.' })),
            })
          : toolObject(archiveFields),
      outputSchema: obj({
        results: arr(ConversationArchiveOutcomeSchema),
      }),
      execute: async (_callId, params, signal) => {
        signal?.throwIfAborted();
        if (params.conversationIds.length === 0) {
          return errorToolResult('conversationIds is required — pass one or more conversation identifiers to archive');
        }
        if (context.queue?.monitoring?.() || ('username' in params && params.username !== undefined)) {
          const { queue } = context;
          if (!queue) {
            return errorToolResult('Conversation rotation is unavailable.');
          }
          return archiveFromQueue(queue, serverId, params, signal, boundUsername);
        }
        let ids: Array<string>;
        try {
          ids = params.conversationIds.map((id) => localConversationId(serverId, id));
        } catch (error) {
          return errorToolResult(errorMessage(error));
        }
        const outcomes = await context.conversations.archiveConversations(ids);
        const results = outcomes.map((row) => ({ ...row, conversationId: qualifyId(serverId, row.conversationId) }));
        const response = await rowResult('pimote_archive_conversations', 'results', results);
        return results.some((row) => row.outcome === 'error') ? { ...response, isError: true } : response;
      },
    });

    if (context.taskWorkspaces) {
      registerManagerTaskTools(pi, context.taskWorkspaces, context.conversations, context.taskIndex, serverId, boundUsername === undefined ? undefined : context.queue);
    }
    registerRotationTools(pi, context);
    registerCompletionTools(pi, context);
  };
}

export function createManagerExtension(context: ManagerToolContext): ExtensionFactory {
  return managerExtension(context, 'root');
}

export function createManagerChildExtension(context: ManagerToolContext): ExtensionFactory {
  return managerExtension(context, 'child');
}

function managerExtension(context: ManagerToolContext, scope: 'root' | 'child'): ExtensionFactory {
  return (pi) => {
    registerManagerTools(context, scope)(pi);
    if (scope === 'root' && context.queue) {
      registerSubscriptionTools(pi, context.queue);
    }
    enableToolSearch(pi);
  };
}

export function registerManagerTools(context: ManagerToolContext, scope: 'root' | 'child') {
  return (pi: ToolRegistry) => {
    orchestrationExtension(context)(pi);

    pi.registerTool({
      name: 'pimote_touch_workspace',
      label: 'Touch workspace',
      exposure: 'direct',
      executionMode: 'sequential',
      promptSnippet: 'Run workspace open hooks for a virtual workspace without starting a Conversation.',
      description:
        'Creates a missing promised hub, then awaits workspace sources’ onWorkspaceOpen hooks for the primary workspace, even if it already exists. ' +
        'Returns workspacePath when the hooks finish, even if the directory remains absent.',
      parameters: toolObject({
        workspacePath: str({ minLength: 1, description: 'Canonical primary path from pimote_find_workspaces, not a task or folder.' }),
      }),
      outputSchema: WorkspacePathResultSchema,
      execute: async (_callId, { workspacePath }, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        const workspaces = await listWorkspaceRows(context, signal);
        signal?.throwIfAborted();
        if (!workspaces.some((workspace) => workspace.path === workspacePath) || context.taskWorkspaces?.paths().includes(workspacePath)) {
          return errorToolResult(`unknown primary workspace: ${workspacePath} — use pimote_find_workspaces to see known workspaces`);
        }
        try {
          await context.repos.runOpenHooks(workspacePath);
        } catch (error) {
          return errorToolResult(`failed to touch workspace: ${errorMessage(error)}`);
        }
        return jsonToolResult({ workspacePath });
      },
    });

    pi.registerTool({
      name: 'pimote_create_workspace',
      label: 'Create workspace',
      exposure: 'direct',
      executionMode: 'sequential',
      annotations: { destructiveHint: false },
      promptSnippet: 'Create a primary repository, Agent, or hub.',
      promptGuidelines: ['Before creating a hub with pimote_create_workspace, find its members with pimote_find_workspaces.'],
      description:
        'Creates the selected workspace kind, returning canonical workspacePath, invalidating discovery, and broadcasting the change. ' +
        'It initializes Git and seeds SOUL.md for Agents or AGENTS.md for code. ' +
        'Hubs link to their members with symlinks, so edits change the original workspaces.',
      parameters: toolObject({
        kind: oneOf(['repository', 'agent', 'hub'], { description: 'Workspace shape to create.' }),
        name: str({ minLength: 1, description: 'New workspace basename: one nonempty segment other than "." or "..", with no existing destination.' }),
        parentPath: str({
          minLength: 1,
          description: 'Absolute path of an existing scan root or navigation folder within one, outside included workspaces and their descendants.',
        }),
        memberPaths: opt(
          arr(str(), {
            description: 'Canonical paths of known members for hubs only, required and nonempty, with unique basenames and no containment with the hub.',
          }),
        ),
        description: opt(str({ description: 'Nonblank display description required for Agents.' })),
        prompt: opt(
          str({
            description: 'Agent instructions written verbatim to SOUL.md, empty by default.',
          }),
        ),
        body: opt(str({ description: 'Code-only AGENTS.md text, default empty, with a stub written even when omitted or blank.' })),
      }),
      outputSchema: WorkspacePathResultSchema,
      execute: async (_callId, params, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        const { kind } = params;
        if (!isValidWorkspaceName(params.name)) {
          return errorToolResult(`invalid name ${JSON.stringify(params.name)} — use one nonempty basename segment (not "." or "..")`);
        }
        const { description = '', memberPaths = [] } = params;
        if (kind === 'agent' && !description.trim()) {
          return errorToolResult('description is required for kind "agent"');
        }
        if (kind !== 'hub' && memberPaths.length) {
          return errorToolResult('Only hubs accept memberPaths');
        }
        if (kind === 'hub' && (description.trim() || params.prompt?.trim())) {
          return errorToolResult('Only Agents accept description and prompt');
        }
        if (kind === 'hub' && !memberPaths.length) {
          return errorToolResult(`memberPaths is required for kind ${JSON.stringify(kind)} — pass the canonical paths of discovered member workspaces`);
        }
        const parent = await resolveParentInRoot(params.parentPath, context.config.roots);
        signal?.throwIfAborted();
        if ('error' in parent) {
          return errorToolResult(parent.error);
        }

        if (kind === 'repository') {
          let created: { workspacePath: string };
          try {
            const createRequest: Parameters<typeof context.creators.create>[0] = { root: parent.parentPath, name: params.name };
            if (params.body !== undefined) {
              createRequest.body = params.body;
            }
            created = await context.creators.create(createRequest);
          } catch (error) {
            return errorToolResult(`failed to create repository: ${errorMessage(error)}${isCollision(error) ? ` — ${NESTING_HINT}` : ''}`);
          }
          context.repos.invalidateListing();
          context.notifyWorkspacesChanged([created.workspacePath]);
          return jsonToolResult({ workspacePath: created.workspacePath });
        }

        if (kind === 'agent') {
          let workspacePath: string;
          try {
            workspacePath = await seedAgentWorkspace(parent.parentPath, params.name, description, params.prompt ?? '');
          } catch (error) {
            return errorToolResult(`failed to create Agent: ${errorMessage(error)}${isCollision(error) ? ` — pick another name or remove it first. ${NESTING_HINT}` : ''}`);
          }
          // Publish only after successful materialization: discovery
          // invalidation plus the workspaces_changed broadcast reflect the new
          // Agent together. Failed creations do neither.
          context.repos.invalidateListing();
          context.notifyWorkspacesChanged([workspacePath]);
          return jsonToolResult({ workspacePath });
        }

        // The registry materializes the hub, broadcasts its own
        // delta, and rolls back partial builds. Listing invalidation mirrors
        // the ws-handler create_hub command twin.
        if (kind !== 'hub') {
          return errorToolResult(`unknown kind ${JSON.stringify(kind)} — use "repository", "agent", or "hub"`);
        }
        try {
          const createRequest: Parameters<typeof context.workspaces.createHub>[0] = {
            name: params.name,
            root: parent.parentPath,
            memberPaths,
          };
          if (params.body !== undefined) {
            createRequest.body = params.body;
          }
          const created = await context.workspaces.createHub(createRequest);
          return jsonToolResult({ workspacePath: created.path });
        } catch (error) {
          return errorToolResult(
            `failed to create hub: ${errorMessage(error)} — members must be discovered workspaces (see pimote_find_workspaces), ` +
              `must not contain or live inside the hub, and must have unique basenames. ${NESTING_HINT}`,
          );
        }
      },
    });

    pi.registerTool({
      name: 'pimote_update_workspace',
      label: 'Update workspace',
      exposure: 'direct',
      executionMode: 'sequential',
      annotations: { destructiveHint: false },
      promptSnippet: 'Change workspace favorites, archive state, or tags without moving workspaces.',
      description:
        'Persists workspace curation and broadcasts the change, returning workspacePath without moving or deleting the directory. ' +
        'Tag removals follow additions, and patches without flags or nonempty tag arrays return an error.',
      parameters: toolObject({
        workspacePath: str({ minLength: 1, description: 'Canonical path of the known workspace to curate.' }),
        favorite: opt(bool({ description: 'Favorite flag: true marks the workspace, false clears the flag, and omission preserves its current value.' })),
        archived: opt(bool({ description: 'Archive flag: true hides the workspace from default listings, false restores it, and omission preserves its current value.' })),
        addTags: opt(arr(str(), { description: 'User tags to add, trimmed with blanks ignored, default none, with an empty array leaving current tags unchanged.' })),
        removeTags: opt(
          arr(str(), {
            description: 'Exact user tags to remove, not source or inherited tags, default none, with an empty array leaving current tags unchanged.',
          }),
        ),
      }),
      outputSchema: WorkspacePathResultSchema,
      execute: async (_callId, params, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        const { workspacePath, favorite, archived, addTags, removeTags } = params;
        if (favorite === undefined && archived === undefined && !addTags?.length && !removeTags?.length) {
          return errorToolResult('nothing to update — pass at least one of favorite, archived, addTags, removeTags');
        }
        try {
          const patch: Parameters<typeof context.workspaces.update>[0] = { workspacePath };
          if (favorite !== undefined) {
            patch.favorite = favorite;
          }
          if (archived !== undefined) {
            patch.archived = archived;
          }
          if (addTags?.length) {
            patch.addTags = addTags;
          }
          if (removeTags?.length) {
            patch.removeTags = removeTags;
          }
          await context.workspaces.update(patch);
        } catch (error) {
          return errorToolResult(`failed to update workspace: ${errorMessage(error)} — use pimote_find_workspaces to see known workspaces`);
        }
        return jsonToolResult({ workspacePath });
      },
    });

    pi.registerTool({
      name: 'pimote_update_hub_members',
      label: 'Update hub members',
      exposure: 'direct',
      executionMode: 'sequential',
      annotations: { destructiveHint: true },
      promptSnippet: 'Change hub membership while keeping member workspaces in their homes.',
      promptGuidelines: ['Before changing membership with pimote_update_hub_members, inspect the hub with pimote_find_workspaces.'],
      description:
        "Removes members before adding members, updating hub symlinks or nested worktrees per the hub's representation, managed AGENTS.md lines, and the hub's existing .gitignore without changing member directories. " +
        'Returns independent results with memberPath, action, outcome (added, removed, or error), and error text when present, broadcasting each successful change. ' +
        'A batch with no additions or removals returns an error.',
      parameters: toolObject({
        hubPath: str({ minLength: 1, description: 'Canonical path of a known hub workspace.' }),
        add: opt(
          arr(str(), {
            description: 'Canonical paths of known workspaces to add, with no hub containment or basename collisions, default none, with empty arrays adding nothing.',
          }),
        ),
        remove: opt(arr(str(), { description: 'Canonical member paths to remove, including missing targets, default none, with an empty array removing nothing.' })),
      }),
      outputSchema: obj({ results: arr(MemberOutcomeSchema) }),
      execute: async (_callId, params, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        const additions = params.add ?? [];
        const removals = params.remove ?? [];
        if (additions.length === 0 && removals.length === 0) {
          return errorToolResult('nothing to update — pass add and/or remove with at least one member path');
        }
        const results: Array<MemberOutcome> = [];
        for (const memberPath of removals) {
          signal?.throwIfAborted();
          try {
            await context.workspaces.removeMember(params.hubPath, memberPath);
            results.push({ memberPath, action: 'remove', outcome: 'removed' });
          } catch (error) {
            results.push({ memberPath, action: 'remove', outcome: 'error', error: errorMessage(error) });
          }
        }
        for (const memberPath of additions) {
          signal?.throwIfAborted();
          try {
            await context.workspaces.addMember(params.hubPath, memberPath);
            results.push({ memberPath, action: 'add', outcome: 'added' });
          } catch (error) {
            results.push({ memberPath, action: 'add', outcome: 'error', error: errorMessage(error) });
          }
        }
        const response = await rowResult('pimote_update_hub_members', 'results', results);
        return results.some((row) => row.outcome === 'error') ? { ...response, isError: true } : response;
      },
    });

    pi.registerTool({
      name: 'pimote_disband_hub',
      label: 'Disband hub',
      exposure: 'direct',
      executionMode: 'sequential',
      annotations: { destructiveHint: true },
      promptSnippet: 'Delete a worktree hub once its checkouts pass the guard checks.',
      description:
        'Removes nested worktrees through Git and deletes the worktree hub directory, returning removedWorktreePaths. ' +
        'Rejects symlink hubs, active Conversations or external Pi processes, dirty checkouts, and detached commits unreachable from a branch.',
      parameters: toolObject({
        hubPath: str({ minLength: 1, description: 'Canonical path of a known worktree hub workspace.' }),
      }),
      outputSchema: obj({
        removedWorktreePaths: arr(str(), { description: 'Nested checkout paths removed through Git before the hub directory was deleted.' }),
      }),
      execute: async (_callId, params, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        try {
          const { removedWorktreePaths } = await context.workspaces.disbandHub(params.hubPath);
          return await rowResult('pimote_disband_hub', 'removedWorktreePaths', removedWorktreePaths);
        } catch (error) {
          return errorToolResult(`failed to disband hub: ${errorMessage(error)} — use pimote_find_workspaces to see known workspaces`);
        }
      },
    });

    if (context.taskWorkspaces) {
      registerTaskLifecycle(pi, context.taskWorkspaces);
    }
    registerManagerSetTheme(pi, context);
    if (scope === 'root') {
      registerManagerThemeDemo(pi, context);
      const { agents, queue } = context;
      if (agents && queue?.requester) {
        const requester = queue.requester;
        registerDirectoryTools(pi, agents, requester);
        registerSettingsTools(pi, agents, requester);
        pi.registerTool({
          name: 'pimote_delete_agent',
          label: 'Delete Agent',
          exposure: 'model-only',
          executionMode: 'sequential',
          annotations: { destructiveHint: true },
          promptSnippet: 'Remove an Agent and retain a private recovery copy.',
          promptGuidelines: ['Before pimote_delete_agent, confirm the exact home from pimote_find_agents with the user.'],
          description:
            'Moves the entire home including Git, history and memory out of discovery, revoking guest invitations and local extras approval. Returns agentId and recoveryPath. Rejects Manager, open or busy Agents, Team or hub members and homes outside scan roots.',
          parameters: toolObject({
            agentId: str({ minLength: 1, description: 'Local Agent ID.' }),
            confirmPath: str({ minLength: 1, description: 'Exact canonical workspacePath of the home approved for removal.' }),
          }),
          outputSchema: obj({ agentId: str(), recoveryPath: str() }),
          execute: async (_id, { agentId, confirmPath }, signal) => {
            signal?.throwIfAborted();
            try {
              if (!requester()?.trim()) {
                return errorToolResult('Expected a request from one Pimote user.');
              }
              const recoveryPath = await agents.deleteAgent(agentId, confirmPath, signal);
              return jsonToolResult({ agentId, recoveryPath });
            } catch (error) {
              signal?.throwIfAborted();
              return errorToolResult(errorMessage(error));
            }
          },
        });
      }
    }
  };
}
