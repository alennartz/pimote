import type { ExtensionFactory, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { realpath } from 'node:fs/promises';
import type { Static } from '@earendil-works/pi-schema';
import { sep } from 'node:path';
import { arr, bool, int, nullable, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { toolObject } from '../tool-parameters.js';
import { startQueueSession } from '../federation/queue-workspaces.js';
import { localSessionId, originOf, qualifyId } from '../federation/identity.js';
import { registerManagerDocs } from '../pimote-docs/index.js';
import { enrichActiveSessionCounts, isValidWorkspaceName } from '../workspace-registry.js';
import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { JsonToolResult } from '../tool-result.js';
import { omitBlank } from './arguments.js';
import { rowResult } from './row-result.js';
import type { WorkspaceInfo } from '../../../shared/dist/index.js';
import { MEMORY_MAINTENANCE_INSTRUCTION, seedPersonaWorkspace } from './seed.js';
import type { ManagerToolContext } from './types.js';
import { registerManagerSetTheme, registerManagerThemeDemo } from './theme-tools.js';
import { enableToolSearch } from './tool-search.js';
import { registerManagerTaskTools } from './task-tools.js';
import { registerTaskLifecycle } from './task-lifecycle.js';
import { registerCompletionTools } from './completion-tools.js';
import { archiveFromQueue, registerRotationTools, registerSubscriptionTools } from './rotation-tools.js';

/** Excerpt length for firstMessage in list rows. */
const FIRST_MESSAGE_EXCERPT_LENGTH = 200;

/** One-line structural hint, embedded at the error sites where the workspace
 *  model's leaf rule decides between a retry and a different shape. */
const NESTING_HINT =
  'Included workspaces (code or persona) are leaves — nested directories inside them stay undiscovered. ' +
  'Hub members join by canonical path (kind "hub"/"team") as symlinks or nested worktrees, never nested inline.';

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

/** Live status of one open session, mirrored from ManagedSessionSummary. */
const SESSION_STATUS = oneOf(['working', 'idle']);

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

/** Persona metadata on a persona's entry. `name` is optional: a
 *  nameless marker parses to `{}` (see parsePersonaFrontMatter), matching the
 *  `WorkspaceInfo['persona']` wire shape. */
const PersonaInfoSchema = obj({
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
  nature: oneOf(['code', 'persona']),
  representation: oneOf(['symlink', 'worktree'], { description: 'How this member is materialized inside the hub.' }),
  worktreePath: opt(str({ description: 'Present for code worktree members: the checkout inside the hub.' })),
});

const WorkspaceInfoSchema = obj({
  path: str({ description: 'Canonical path — the workspace identity and curation key.' }),
  name: str({ description: 'Workspace basename; personas carry the basename here, never the persona name.' }),
  nature: oneOf(['code', 'persona']),
  persona: opt(PersonaInfoSchema),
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
  matchedSessionIds: opt(arr(str())),
  openSessionCount: opt(int()),
  openUsers: opt(arr(str())),
  activeSessionCount: int(),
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
    activeSessionCount: workspace.activeSessionCount ?? 0,
    externalProcessCount: workspace.externalProcessCount ?? 0,
  };
}

/** One session row of `pimote_find_sessions`: a disk record with live state
 *  patched on when the session is open. */
const SessionRowSchema = obj({
  id: str(),
  name: opt(str()),
  firstMessage: str({
    maxLength: FIRST_MESSAGE_EXCERPT_LENGTH + 1,
    description: `Whitespace-collapsed first-message excerpt, at most ${FIRST_MESSAGE_EXCERPT_LENGTH} characters plus an ellipsis when shortened.`,
  }),
  modified: str(),
  workspacePath: str(),
  open: bool(),
  status: opt(SESSION_STATUS),
  needsAttention: opt(bool({ description: 'Present when open: the session settled and was not subsequently viewed. Not a pending-decision indicator.' })),
  archived: bool(),
  messageCount: int(),
});

type SessionRow = Static<typeof SessionRowSchema>;

/** Spill pointer on a list-tool payload: all matching rows
 *  live in a JSONL file the agent searches with jq/grep (see spill.ts). */
const SpillInfoSchema = obj({
  file: str({ description: 'Absolute path of the spill file holding all rows (one JSON object per line).' }),
  rows: int({ description: 'Number of rows in the spill file.' }),
  bytes: int({ minimum: 0, description: 'UTF-8 byte size of the spill file.' }),
  hint: str({ description: 'How to search the spill file with jq/grep.' }),
});

const SessionArchiveOutcomeSchema = obj({
  sessionId: str(),
  outcome: oneOf(['archived', 'pending', 'open_slot_evicted', 'not_found', 'error']),
  archiveId: opt(str()),
  error: opt(str()),
});

const SessionResumeOutcomeSchema = obj({
  sessionId: str(),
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

/** The fixed persona prompt template: the shipped persona prompt with the
 *  maintain-`memory.md` instruction, no tool listing. */
const PERSONA_PROMPT_TEMPLATE = `You are a persona agent. This workspace is your identity and home.

${MEMORY_MAINTENANCE_INSTRUCTION}`;

/** Compose the new persona's AGENTS.md body: the fixed template with the
 *  optional caller prompt folded in ahead of it. Pure: input in, text out.
 *  The front matter and the file writes belong to the seeding seam
 *  (`seedPersonaWorkspace`). */
function composePersonaBody(prompt?: string): string {
  const trimmed = prompt?.trim();
  return trimmed ? `${trimmed}\n\n${PERSONA_PROMPT_TEMPLATE}` : PERSONA_PROMPT_TEMPLATE;
}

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

/** Workspace-text match: persona display name, name, path, tags. Session content
 *  never matches here — `pimote_find_sessions` owns it (revising the DR-074
 *  two-tier fold). */
function filterByQuery(rows: Array<WorkspaceInfo>, query: string): Array<WorkspaceInfo> {
  return rows.filter((row) => [row.persona?.name ?? row.name, row.name, row.path, ...row.tags].some((text) => text.toLowerCase().includes(query)));
}

async function listWorkspaceRows(context: ManagerToolContext, signal?: AbortSignal): Promise<Array<WorkspaceInfo>> {
  return (await context.workspaces.listLazy?.(signal)) ?? context.workspaces.list(signal);
}

const FindSessionsParametersSchema = toolObject({
  query: opt(str({ description: 'Case-insensitive substring of session name or first message, default no text filter, with blank equivalent to omission.' })),
  workspacePath: opt(str({ description: 'Exact primary or task workspace path, default all known workspaces including archived tasks.' })),
  open: opt(bool({ description: 'true keeps only sessions held by live slots, false applies no open-state filter, default false.' })),
  includeArchived: opt(bool({ description: 'Include archived sessions, default false.' })),
});

export const interpreterToolNames = [
  'pimote_find_workspaces',
  'pimote_find_sessions',
  'pimote_start_session',
  'pimote_resume_session',
  'pimote_archive_sessions',
  'pimote_search_tasks',
  'pimote_find_tasks',
  'pimote_task_transcript',
  'pimote_task_choices',
  'pimote_create_task',
  'pimote_subscribe_work_queue',
  'pimote_read_session',
  'pimote_answer_question',
  'pimote_get_rotation',
  'pimote_close_sessions',
  'pimote_park_sessions',
  'pimote_unpark_sessions',
  'pimote_set_session_lock',
  'pimote_schedule_follow_up',
  'pimote_inspect_completion',
  'pimote_accept_completion',
] as const;

export function createInterpreterExtension(context: ManagerToolContext, username: string): ExtensionFactory {
  if (!username?.trim()) {
    throw new Error('The interpreter requires a caller.');
  }
  return orchestrationExtension(context, { boundUsername: username, includeSubscriptions: true });
}

function orchestrationExtension(context: ManagerToolContext, { boundUsername, includeSubscriptions }: { boundUsername?: string; includeSubscriptions: boolean }) {
  const { serverId = '' } = context;
  return (pi: ExtensionAPI) => {
    pi.registerTool({
      name: 'pimote_find_workspaces',
      label: 'Find workspaces',
      exposure: 'direct',
      promptSnippet: 'Locate workspaces and hub members by their identity or curation.',
      promptGuidelines: ['When the target is known, narrow pimote_find_workspaces or pimote_find_sessions instead of requesting broad listings.'],
      description:
        'Returns workspaces with known identities, curation, git facts, hub membership, and live session counts. ' +
        'Large results include a prefix and a spill path to all JSONL rows or a warning if saving failed; scripts receive all rows.',
      parameters: toolObject({
        query: opt(str({ description: 'Case-insensitive substring of workspace name, path, tags, or persona name, default no text filter, with blank equivalent to omission.' })),
        nature: opt(oneOf(['code', 'persona'], { description: 'Base nature filter for all workspace shapes, default code and persona.' })),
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
        enrichActiveSessionCounts(workspaces, context.sessions.getAllSessions());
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
        const results = rows.map((row) => (row.matchedSessionIds ? { ...row, matchedSessionIds: row.matchedSessionIds.map((id) => qualifyId(serverId, id)) } : row));
        return rowResult('pimote_find_workspaces', 'workspaces', results, signal);
      },
    });

    pi.registerTool({
      name: 'pimote_find_sessions',
      label: 'Find sessions',
      exposure: 'direct',
      promptSnippet: 'Search saved conversations and check their runtime activity.',
      promptGuidelines: ['For first messages or session activity, use pimote_find_sessions instead of pimote_find_workspaces.'],
      description:
        'Returns sessions from known workspaces, combining saved history and live state, sorted newest first. ' +
        'Large results include a prefix and a spill path to all JSONL rows or a warning if saving failed; scripts receive all rows.',
      parameters: FindSessionsParametersSchema,
      prepareArguments: omitBlank('workspacePath', 'query'),
      annotations: { readOnlyHint: true },
      outputSchema: obj({
        sessions: arr(SessionRowSchema),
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
          return errorToolResult(`failed to list sessions: ${errorMessage(error)}`);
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

        const openById = new Map(context.sessions.getAllSessions().map((session) => [session.sessionId, session]));

        const rows: Array<SessionRow> = [];
        const recordsByWorkspace = await Promise.all(
          workspacePaths.map(async (workspacePath) => ({ workspacePath, records: await context.sessions.listDiskSessions(workspacePath, signal) })),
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
            const openSession = openById.get(record.id);
            if (params.open === true && openSession === undefined) {
              continue;
            }
            if (query !== undefined) {
              const haystack = `${record.name ?? ''}\n${record.firstMessage}`.toLowerCase();
              if (!haystack.includes(query)) {
                continue;
              }
            }
            const row: SessionRow = {
              id: qualifyId(serverId, record.id),
              name: record.name,
              firstMessage: excerpt(record.firstMessage),
              modified: record.modified,
              workspacePath,
              open: openSession !== undefined,
              archived: record.archived,
              messageCount: record.messageCount,
            };
            if (openSession) {
              row.status = openSession.status;
              row.needsAttention = openSession.needsAttention;
            }
            rows.push(row);
          }
        }

        // Newest first; ISO 8601 timestamps compare chronologically as strings.
        rows.sort((a, b) => (a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : 0));
        return rowResult('pimote_find_sessions', 'sessions', rows, signal);
      },
    });

    pi.registerTool({
      name: 'pimote_start_session',
      label: 'Start session',
      exposure: 'direct',
      executionMode: 'sequential',
      annotations: { destructiveHint: false },
      promptSnippet: 'Begin a new conversation instead of reopening saved history.',
      description:
        'Creates a session in a primary workspace or an active task, returning sessionId, workspacePath, and firstMessageSent. ' +
        'firstMessageSent confirms a nonblank message dispatch was requested, not that the background run completed.',
      parameters: toolObject({
        workspacePath: str({
          minLength: 1,
          description:
            boundUsername === undefined
              ? 'Absolute canonical primary path or active task path.'
              : `Primary or active task path (use the full queue path for remote work), or ${JSON.stringify(context.config.managerRoot)} for the local Manager.`,
        }),
        firstMessage: opt(str({ description: 'Initial user message dispatched in the background, omitted or blank for no dispatch.' })),
      }),
      outputSchema: obj({
        sessionId: str(),
        workspacePath: str(),
        firstMessageSent: bool(),
      }),
      execute: async (_callId, params, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        const firstMessage = params.firstMessage?.trim() || undefined;
        if (boundUsername !== undefined && originOf(params.workspacePath)) {
          const sessionId = await startQueueSession(context.queue?.peers, params.workspacePath, firstMessage);
          return jsonToolResult({ sessionId, workspacePath: params.workspacePath, firstMessageSent: firstMessage !== undefined });
        }
        if (boundUsername === undefined || params.workspacePath !== context.config.managerRoot) {
          const workspaces = await listWorkspaceRows(context, signal);
          signal?.throwIfAborted();
          const primary = context.taskWorkspaces?.primaryFor(params.workspacePath);
          if (!workspaces.some((workspace) => workspace.path === (primary ?? params.workspacePath))) {
            return errorToolResult(`unknown workspace: ${params.workspacePath} — use pimote_find_workspaces to see known workspaces`);
          }
        }
        const sessionId = await context.sessions.openSession(params.workspacePath, firstMessage);
        return jsonToolResult({ sessionId: qualifyId(serverId, sessionId), workspacePath: params.workspacePath, firstMessageSent: firstMessage !== undefined });
      },
    });

    pi.registerTool({
      name: 'pimote_resume_session',
      label: 'Resume session',
      exposure: 'direct',
      executionMode: 'sequential',
      annotations: { destructiveHint: false },
      promptSnippet: 'Reopen a saved conversation while preserving its history and identity.',
      promptGuidelines: ['For an existing conversation, use pimote_resume_session instead of pimote_start_session.'],
      description:
        'Reopens the original saved session and clears its archive flag when needed. ' +
        'Returns sessionId, workspacePath when found, and outcome: resumed, already_open, or not_found, without creating a replacement.',
      parameters: toolObject({
        sessionId: str({ minLength: 1, description: 'Existing session identifier to resume.' }),
      }),
      outputSchema: SessionResumeOutcomeSchema,
      execute: async (_callId, params, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        let sessionId: string;
        try {
          sessionId = localSessionId(serverId, params.sessionId);
        } catch (error) {
          return errorToolResult(errorMessage(error));
        }
        const result = await context.sessions.resumeSession(sessionId);
        return jsonToolResult({ ...result, sessionId: qualifyId(serverId, result.sessionId) });
      },
    });

    const archiveFields = { sessionIds: arr(str({ minLength: 1 }), { minItems: 1, description: 'One or more session identifiers to archive.' }) };
    pi.registerTool({
      name: 'pimote_archive_sessions',
      label: 'Archive sessions',
      exposure: 'direct',
      executionMode: 'sequential',
      annotations: { destructiveHint: false },
      promptSnippet: 'Hide unwanted conversations without deleting their saved history.',
      description:
        (boundUsername === undefined
          ? 'Archives idle sessions for everyone without retiring task checkouts. With username, only sessions in that user’s queue qualify and other connected participants get the shared countdown; without it, connected participants block archiving. '
          : 'Archives idle sessions from the caller’s queue for everyone without retiring task checkouts. Other connected participants get the shared countdown. ') +
        'Returns results with sessionId and outcome (archived, pending with archiveId, open_slot_evicted, not_found, or error with a reason).',
      parameters:
        boundUsername === undefined
          ? toolObject({
              ...archiveFields,
              username: opt(str({ minLength: 1, description: 'Username initiating a queue archive; omit for saved records outside a user queue.' })),
            })
          : toolObject(archiveFields),
      outputSchema: obj({
        results: arr(SessionArchiveOutcomeSchema),
      }),
      execute: async (_callId, params, signal) => {
        signal?.throwIfAborted();
        if (params.sessionIds.length === 0) {
          return errorToolResult('sessionIds is required — pass one or more session identifiers to archive');
        }
        if (boundUsername !== undefined || ('username' in params && params.username !== undefined)) {
          const { queue } = context;
          if (!queue) {
            return errorToolResult('Session rotation is unavailable.');
          }
          return archiveFromQueue(queue, serverId, params, signal, boundUsername);
        }
        let ids: Array<string>;
        try {
          ids = params.sessionIds.map((id) => localSessionId(serverId, id));
        } catch (error) {
          return errorToolResult(errorMessage(error));
        }
        const outcomes = await context.sessions.archiveSessions(ids);
        const results = outcomes.map((row) => ({ ...row, sessionId: qualifyId(serverId, row.sessionId) }));
        const response = await rowResult('pimote_archive_sessions', 'results', results);
        return results.some((row) => row.outcome === 'error') ? { ...response, isError: true } : response;
      },
    });

    if (context.taskWorkspaces) {
      registerManagerTaskTools(pi, context.taskWorkspaces, context.sessions, context.taskIndex, serverId, boundUsername === undefined ? undefined : context.queue);
    }
    if (includeSubscriptions && context.queue) {
      registerSubscriptionTools(pi, context.queue, boundUsername);
    }
    registerRotationTools(pi, context, boundUsername);
    registerCompletionTools(pi, context, boundUsername);
  };
}

export function createManagerExtension(context: ManagerToolContext): ExtensionFactory {
  return managerExtension(context, 'root');
}

export function createManagerChildExtension(context: ManagerToolContext): ExtensionFactory {
  return managerExtension(context, 'child');
}

function managerExtension(context: ManagerToolContext, scope: 'root' | 'child'): ExtensionFactory {
  const registerOrchestration = orchestrationExtension(context, { includeSubscriptions: scope === 'root' });
  return (pi) => {
    if (scope === 'root') registerManagerDocs(pi);
    registerOrchestration(pi);

    pi.registerTool({
      name: 'pimote_touch_workspace',
      label: 'Touch workspace',
      exposure: 'direct',
      executionMode: 'sequential',
      promptSnippet: 'Run workspace open hooks for a virtual workspace without starting a session.',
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
      promptSnippet: 'Create a primary repository, persona, hub, or team.',
      promptGuidelines: ['Before creating a hub or team with pimote_create_workspace, find its members with pimote_find_workspaces.'],
      description:
        'Creates the selected workspace kind, returning canonical workspacePath, invalidating discovery, and broadcasting the change. ' +
        'It seeds AGENTS.md, initializes repositories and hubs with git, and adds memory.md for persona kinds. ' +
        'Hub kinds add members as symlinks or, with memberRepresentation "worktree", as nested detached worktrees, leaving member directories unchanged.',
      parameters: toolObject({
        kind: oneOf(['repository', 'persona', 'hub', 'team'], { description: 'Workspace shape to create.' }),
        name: str({ minLength: 1, description: 'New workspace basename: one nonempty segment other than "." or "..", with no existing destination.' }),
        parentPath: str({
          minLength: 1,
          description: 'Absolute path of an existing scan root or navigation folder within one, outside included workspaces and their descendants.',
        }),
        memberPaths: opt(
          arr(str(), {
            description: 'Canonical paths of known members for hubs or teams, required and nonempty, with unique basenames and no containment with the hub.',
          }),
        ),
        memberRepresentation: opt(
          oneOf(['symlink', 'worktree'], {
            description: 'Hub or team repository layout: symlinks (default) or nested detached worktrees created at source HEAD. Persona members always use symlinks.',
          }),
        ),
        description: opt(str({ description: 'Persona-only nonblank description written to AGENTS.md front matter, required for both persona kinds.' })),
        prompt: opt(
          str({
            description: 'Persona-only prompt, prepended to the shipped template for personas and used directly for teams, with omission or blank adding no caller text.',
          }),
        ),
        body: opt(str({ description: 'Code-only AGENTS.md text, default empty, with a stub written even when omitted or blank.' })),
      }),
      prepareArguments: omitBlank('memberRepresentation'),
      outputSchema: WorkspacePathResultSchema,
      execute: async (_callId, params, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        const { kind } = params;
        if (!isValidWorkspaceName(params.name)) {
          return errorToolResult(`invalid name ${JSON.stringify(params.name)} — use one nonempty basename segment (not "." or "..")`);
        }
        const isPersonaKind = kind === 'persona' || kind === 'team';
        const description = params.description;
        if (isPersonaKind && !description?.trim()) {
          return errorToolResult(`description is required for kind ${JSON.stringify(kind)}`);
        }
        const isHubKind = kind === 'hub' || kind === 'team';
        const memberPaths = params.memberPaths;
        if (isHubKind && (!memberPaths || memberPaths.length === 0)) {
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

        if (kind === 'persona') {
          let workspacePath: string;
          try {
            if (description === undefined) {
              return errorToolResult(`description is required for kind ${JSON.stringify(kind)}`);
            }
            workspacePath = await seedPersonaWorkspace(parent.parentPath, params.name, description, composePersonaBody(params.prompt));
          } catch (error) {
            return errorToolResult(`failed to create persona: ${errorMessage(error)}${isCollision(error) ? ` — pick another name or remove it first. ${NESTING_HINT}` : ''}`);
          }
          // Publish only after successful materialization: discovery
          // invalidation plus the workspaces_changed broadcast reflect the new
          // persona together. Failed creations do neither.
          context.repos.invalidateListing();
          context.notifyWorkspacesChanged([workspacePath]);
          return jsonToolResult({ workspacePath });
        }

        // Hub kinds: the registry materializes the hub, broadcasts its own
        // delta, and rolls back partial builds. Listing invalidation mirrors
        // the ws-handler create_hub command twin.
        if (kind !== 'hub' && kind !== 'team') {
          return errorToolResult(`unknown kind ${JSON.stringify(kind)} — use "repository", "persona", "hub", or "team"`);
        }
        try {
          const createRequest: Parameters<typeof context.workspaces.createHub>[0] = {
            name: params.name,
            root: parent.parentPath,
            memberPaths: memberPaths ?? [],
          };
          if (params.memberRepresentation !== undefined) {
            createRequest.memberRepresentation = params.memberRepresentation;
          }
          if (kind === 'team') {
            createRequest.description = description ?? '';
            createRequest.personaText = params.prompt ?? '';
          }
          if (kind === 'hub' && params.body !== undefined) {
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
        'Rejects symlink hubs, active sessions or external Pi processes, dirty checkouts, and detached commits unreachable from a branch.',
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
    }
    enableToolSearch(pi);
  };
}
