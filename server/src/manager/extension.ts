import type { ExtensionFactory, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { realpath } from 'node:fs/promises';
import type { Static } from '@earendil-works/pi-schema';
import { sep } from 'node:path';
import { arr, bool, oneOf, opt, str } from '@earendil-works/pi-schema';
import { Type } from 'typebox';
import { toolObject } from '../tool-parameters.js';
import { enrichActiveSessionCounts, isValidWorkspaceName } from '../workspace-registry.js';
import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { JsonToolResult } from '../tool-result.js';
import { spillRows } from './spill.js';
import type { SpillInfo } from './spill.js';
import type { WorkspaceInfo } from '../../../shared/dist/index.js';
import { MEMORY_MAINTENANCE_INSTRUCTION, seedPersonaWorkspace } from './seed.js';
import type { CreateWorkspaceKind, ManagedSessionSummary, ManagerToolContext, SessionResumeOutcome } from './types.js';
import { registerManagerThemeTools } from './theme-tools.js';
import { registerManagerTaskTools } from './task-tools.js';

/**
 * Build the pi `ExtensionFactory` for the manager extension (DR-062: one
 * small, powerful tool surface). Registers workspace, task, session and theme tools,
 * acting only through the injected `ManagerToolContext`. Workspace recipes and
 * the workspace model reach the manager through the `pimote-docs` section.
 *
 * Toolset shape — every dashboard workspace mutation has a tool twin, and one
 * read answers workspace discovery questions:
 * - `pimote_find_workspaces` — rows + curation + git facts (`repo`, hub `repos`)
 *   + hub membership (`members`) + live counts; query/nature/hub/archived
 *   filters, the query on workspace text only — session content search lives in
 *   `pimote_find_sessions` (revising the DR-074 two-tier fold). Identity
 *   and membership live on the rows; no separate repo or tree view (owner
 *   ruling 2026-01-14: the walk-structure report has no manager job).
 * - Sessions: `pimote_find_sessions` (one unified view — live state enriched
 *   onto disk records, optional query/open/workspacePath/includeArchived
 *   filters), `pimote_start_session`, `pimote_resume_session`, and
 *   `pimote_archive_sessions`. `pimote_resume_session` is an explicit action:
 *   it clears an archived flag and reopens the original record; it never starts
 *   a new session.
 *
 * Reads carry three cross-cutting policies:
 * - Spill guard (DR-071): list results target a 16KB serialized-row prefix,
 *   retaining an oversized first row. The remainder spills to a JSONL file
 *   with a jq/grep hint, or a warning reports unavailable overflow.
 * - Interruption (DR-072): list tools race pi's turn-abort signal against
 *   the ports — callers reject at once; shared walks and cache fills always
 *   complete for the next reader. Mutations complete once started.
 * - Channel split (DR-073): the guard bounds only the model-facing view;
 *   `structuredContent` carries every row for codemode scripts, `details`
 *   carries truncation metadata only — never a payload copy.
 * - Mutations: `pimote_create_workspace` (kind-parameterized: the four wizard
 *   shapes), `pimote_update_workspace` (curation), `pimote_update_hub_members`
 *   (batch add/remove with per-member outcomes).
 *
 * No freshness flag (DR-074, revising DR-062): reads serve the shared
 * discovery cache as-is — stale while revalidating, up to one ~30s TTL —
 * and mutations invalidate and broadcast at once.
 */

/** Excerpt length for firstMessage in list rows. */
const FIRST_MESSAGE_EXCERPT_LENGTH = 200;

interface SpillModelView {
  spill?: SpillInfo;
  warning?: string;
}

interface SpillDetails {
  totalRows: number;
  inlineRows: number;
  spill?: Pick<SpillInfo, 'file' | 'rows'>;
  warning?: string;
}

/** One-line structural hint, embedded at the error sites where the workspace
 *  model's leaf rule decides between a retry and a different shape. */
const NESTING_HINT =
  'Included workspaces (code or persona) are leaves — nested directories inside them stay undiscovered. ' +
  'Hub members join by canonical path (kind "hub"/"team") as symlinks or nested worktrees, never nested inline.';

/** Collapse whitespace and truncate to `maxLength` with an ellipsis. */
function excerpt(text: string, maxLength = FIRST_MESSAGE_EXCERPT_LENGTH): string {
  const normalized = text.replaceAll(/\s+/g, ' ').trim();
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength)}…`;
}

/** Human-readable message for a caught failure. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface FindSessionsArgumentsCandidate {
  workspacePath?: unknown;
}

function isObject(value: unknown): value is FindSessionsArgumentsCandidate {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Drop a blank workspacePath so schema validation treats it as omitted. */
function dropBlankWorkspacePath(record: FindSessionsArgumentsCandidate): FindSessionsArgumentsCandidate {
  if (!('workspacePath' in record) || typeof record.workspacePath !== 'string' || record.workspacePath.trim() !== '') {
    return record;
  }
  const { workspacePath: _workspacePath, ...filters } = record;
  return filters;
}

/** Normalize a blank workspacePath before Pi coerces and validates arguments. */
// oxlint-disable-next-line quality/no-unknown-returns -- Pi coerces and validates the arguments after this hook.
function prepareFindSessionsArguments(args: unknown): unknown {
  return isObject(args) ? dropBlankWorkspacePath(args) : args;
}

/** Whether a creation failure is a name collision (existing destination). */
function isCollision(error: unknown): boolean {
  if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'EEXIST') {
    return true;
  }
  return error instanceof Error && error.message.includes('already exists');
}

/** Live status of one open session, mirrored from ManagedSessionSummary. */
const SESSION_STATUS = Type.Union([Type.Literal('working'), Type.Literal('idle')]);

/** Output schemas: the machine-readable contract for each tool's
 *  structuredContent. */
const RepoInfoSchema = Type.Object({
  path: Type.String(),
  name: Type.String(),
  branch: Type.Union([Type.String(), Type.Null()]),
  dirty: Type.Boolean(),
  ahead: Type.Integer(),
  behind: Type.Integer(),
  worktreePath: Type.Optional(
    Type.String({ description: 'Present for worktree hub members: the nested checkout inside the hub whose git facts these are. The canonical path stays the source repo.' }),
  ),
  lastActivity: Type.Optional(Type.Integer()),
  missing: Type.Optional(Type.Boolean()),
  tags: Type.Optional(Type.Array(Type.String())),
});

/** Persona metadata on a persona's entry. `name` is optional: a
 *  nameless marker parses to `{}` (see parsePersonaFrontMatter), matching the
 *  `WorkspaceInfo['persona']` wire shape. */
const PersonaInfoSchema = Type.Object({
  name: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
});

/** Structured output for `pimote_find_workspaces`: the complete `WorkspaceInfo`
 *  row. The defaulted fields (favorite/archived/missing false, tags empty,
 *  counts zero) are required and annotated with their defaults. Repo facts and
 *  hub member inventory stay explicit so the single list tool answers both. */
const WorkspaceMemberInfoSchema = Type.Object({
  path: Type.String({ description: 'Canonical source/member identity used by add and remove commands; the symlink target or worktree source checkout.' }),
  name: Type.String({ description: 'Hub-side member basename.' }),
  nature: Type.Union([Type.Literal('code'), Type.Literal('persona')]),
  representation: Type.Union([Type.Literal('symlink'), Type.Literal('worktree')], { description: 'How this member is materialized inside the hub.' }),
  worktreePath: Type.Optional(Type.String({ description: 'Present for code worktree members: the checkout inside the hub.' })),
});

const WorkspaceInfoSchema = Type.Object({
  path: Type.String({ description: 'Canonical path — the workspace identity and curation key.' }),
  name: Type.String({ description: 'Workspace basename; personas carry the basename here, never the persona name.' }),
  nature: Type.Union([Type.Literal('code'), Type.Literal('persona')]),
  persona: Type.Optional(PersonaInfoSchema),
  shortcutCount: Type.Integer({ default: 0, description: 'Immediate shortcut occurrences. Hub identity is reported by `hub`.' }),
  hub: Type.Optional(
    Type.Object({
      representation: Type.Union([Type.Literal('symlink'), Type.Literal('worktree')], {
        description: 'How the hub materializes its code members. Present for every discovered or promised hub.',
      }),
    }),
  ),
  favorite: Type.Boolean({ default: false }),
  archived: Type.Boolean({ default: false }),
  tags: Type.Array(Type.String(), { default: [] }),
  missing: Type.Boolean({ default: false, description: 'Source-listed repo/hub absent on disk.' }),
  repos: Type.Optional(Type.Array(RepoInfoSchema, { description: 'Hub-member git facts, derived from member symlinks or a source promise.' })),
  members: Type.Optional(
    Type.Array(WorkspaceMemberInfoSchema, { description: 'Hub membership from the on-disk shape: symlink members plus Git-verified nested worktree members.' }),
  ),
  repo: Type.Optional(RepoInfoSchema),
  lastActivity: Type.Optional(Type.Integer()),
  userTags: Type.Optional(Type.Array(Type.String())),
  taskCount: Type.Optional(Type.Integer()),
  archivedTaskCount: Type.Optional(Type.Integer()),
  activeSessionCount: Type.Integer({ default: 0 }),
  externalProcessCount: Type.Integer({ default: 0 }),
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
const SessionRowSchema = Type.Object({
  id: Type.String(),
  name: Type.Optional(Type.String()),
  firstMessage: Type.String({
    maxLength: FIRST_MESSAGE_EXCERPT_LENGTH + 1,
    description: `Whitespace-collapsed first-message excerpt, at most ${FIRST_MESSAGE_EXCERPT_LENGTH} characters plus an ellipsis when shortened.`,
  }),
  modified: Type.String(),
  workspacePath: Type.String(),
  open: Type.Boolean(),
  status: Type.Optional(SESSION_STATUS),
  needsAttention: Type.Optional(Type.Boolean({ description: 'Present when open: the session settled and was not subsequently viewed. Not a pending-decision indicator.' })),
  archived: Type.Boolean(),
  messageCount: Type.Integer(),
});

/** One session row, as returned by pimote_find_sessions. */
interface SessionRow {
  id: string;
  name?: string;
  firstMessage: string;
  modified: string;
  workspacePath: string;
  /** True when a live slot currently holds this session. */
  open: boolean;
  /** Live status, present only when open. */
  status?: ManagedSessionSummary['status'];
  /** Live attention flag, present only when open. */
  needsAttention?: boolean;
  archived: boolean;
  messageCount: number;
}

/** Spill pointer on a list-tool payload: the rows past the inline budget
 *  live in a JSONL file the agent searches with jq/grep (see spill.ts). */
const SpillInfoSchema = Type.Object({
  file: Type.String({ description: 'Absolute path of the spill file holding the remaining rows (one JSON object per line).' }),
  rows: Type.Integer({ description: 'Number of rows in the spill file.' }),
  bytes: Type.Integer({ minimum: 0, description: 'UTF-8 byte size of the spill file.' }),
  hint: Type.String({ description: 'How to search the spill file with jq/grep.' }),
});

const SessionArchiveOutcomeSchema = Type.Object({
  sessionId: Type.String(),
  outcome: Type.Union([Type.Literal('archived'), Type.Literal('open_slot_evicted'), Type.Literal('not_found')]),
});

const SessionResumeOutcomeSchema = Type.Object({
  sessionId: Type.String(),
  workspacePath: Type.Optional(Type.String()),
  outcome: Type.Union([Type.Literal('resumed'), Type.Literal('already_open'), Type.Literal('not_found')]),
});

/** Structured output for the workspace/hub mutations that resolve to a path. */
const WorkspacePathResultSchema = Type.Object({
  workspacePath: Type.String({ description: 'Canonical path of the affected workspace.' }),
});

/** One per-member outcome of `pimote_update_hub_members`. */
const MemberOutcomeSchema = Type.Object({
  memberPath: Type.String(),
  action: Type.Union([Type.Literal('add'), Type.Literal('remove')]),
  outcome: Type.Union([Type.Literal('added'), Type.Literal('removed'), Type.Literal('error')]),
  error: Type.Optional(Type.String({ description: 'Registry message, present only on outcome "error".' })),
});

/** One per-member outcome row. */
interface MemberOutcome {
  memberPath: string;
  action: 'add' | 'remove';
  outcome: 'added' | 'removed' | 'error';
  error?: string;
}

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

export function createManagerExtension(context: ManagerToolContext): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.registerTool({
      name: 'pimote_find_workspaces',
      label: 'Find workspaces',
      exposure: 'direct',
      promptSnippet: 'Locate workspaces and hub members by their identity or curation.',
      promptGuidelines: ['When the target is known, narrow pimote_find_workspaces or pimote_find_sessions instead of requesting broad listings.'],
      description:
        'Returns workspaces with known identities, curation, git facts, hub membership, and live session counts. ' +
        'It keeps a model-facing prefix and adds spill for saved JSONL rows, or warning if saving fails. ' +
        'The serialized-row prefix targets 16KB but retains an oversized first row, while structuredContent always carries every row.',
      parameters: toolObject({
        query: opt(str({ description: 'Case-insensitive substring of workspace name, path, tags, or persona name, default no text filter, with blank equivalent to omission.' })),
        nature: opt(oneOf(['code', 'persona'], { description: 'Base nature filter for all workspace shapes, default code and persona.' })),
        hub: opt(bool({ description: 'true selects hubs, false excludes hubs, omission includes both.' })),
        includeArchived: opt(bool({ description: 'Include archived workspaces, default false.' })),
      }),
      annotations: { readOnlyHint: true },
      outputSchema: Type.Object({
        workspaces: Type.Array(WorkspaceInfoSchema),
        spill: Type.Optional(SpillInfoSchema),
        warning: Type.Optional(Type.String({ description: 'Model-facing warning when overflow could not be saved.' })),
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
        // Live counts, same rule the WS serve-paths use — the agent should
        // never see permanently-zeroed indicators.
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
        const outcome = await spillRows('pimote_find_workspaces', rows, signal);
        // Return identity rows now; git facts arrive through the shared workspace
        // delta channel and never delay this manager response.
        void Promise.resolve(context.workspaces.requestStatusRefresh?.(rows)).catch(() => {});
        // Channel split (DR-073): the guard bounds only the model-facing view;
        // structuredContent carries every row for codemode scripts, details
        // carries renderer metadata for the list view: row counts, plus the
        // spill pointer when the guard truncated.
        const modelView: SpillModelView & { workspaces: Array<WorkspaceInfo> } = { workspaces: outcome.rows };
        if (outcome.spill) {
          modelView.spill = outcome.spill;
        }
        if (outcome.warning) {
          modelView.warning = outcome.warning;
        }
        const details: SpillDetails = {
          totalRows: rows.length,
          inlineRows: outcome.rows.length,
        };
        if (outcome.spill) {
          details.spill = { file: outcome.spill.file, rows: outcome.spill.rows };
        }
        if (outcome.warning) {
          details.warning = outcome.warning;
        }
        return jsonToolResult({ workspaces: rows }, { modelView, details });
      },
    });

    pi.registerTool({
      name: 'pimote_find_sessions',
      label: 'Find sessions',
      exposure: 'direct',
      promptSnippet: 'Locate saved conversations or inspect currently open session activity.',
      promptGuidelines: ['For conversation text or session activity, use pimote_find_sessions instead of pimote_find_workspaces.'],
      description:
        'Returns sessions from known workspaces, combining saved history and live state, sorted newest first. ' +
        'It keeps a model-facing prefix and adds spill for saved JSONL rows, or warning if saving fails. ' +
        'The serialized-row prefix targets 16KB but retains an oversized first row, while structuredContent always carries every row.',
      parameters: FindSessionsParametersSchema,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Pi coerces and validates the unknown result after preparation.
      prepareArguments: prepareFindSessionsArguments as (args: unknown) => Static<typeof FindSessionsParametersSchema>,
      annotations: { readOnlyHint: true },
      outputSchema: Type.Object({
        sessions: Type.Array(SessionRowSchema),
        spill: Type.Optional(SpillInfoSchema),
        warning: Type.Optional(Type.String({ description: 'Model-facing warning when overflow could not be saved.' })),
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
              id: record.id,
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
        const outcome = await spillRows('pimote_find_sessions', rows, signal);
        // Channel split (DR-073): see pimote_find_workspaces.
        const modelView: SpillModelView & { sessions: Array<SessionRow> } = { sessions: outcome.rows };
        if (outcome.spill) {
          modelView.spill = outcome.spill;
        }
        if (outcome.warning) {
          modelView.warning = outcome.warning;
        }
        const details: SpillDetails = {
          totalRows: rows.length,
          inlineRows: outcome.rows.length,
        };
        if (outcome.spill) {
          details.spill = { file: outcome.spill.file, rows: outcome.spill.rows };
        }
        if (outcome.warning) {
          details.warning = outcome.warning;
        }
        return jsonToolResult({ sessions: rows }, { modelView, details });
      },
    });

    pi.registerTool({
      name: 'pimote_start_session',
      label: 'Start session',
      exposure: 'direct',
      promptSnippet: 'Begin a new conversation instead of reopening saved history.',
      description:
        'Creates a session in a primary workspace or an active task, returning sessionId, workspacePath, and firstMessageSent. ' +
        'firstMessageSent confirms a nonblank message dispatch was requested, not that the background run completed.',
      parameters: toolObject({
        workspacePath: str({ description: 'Absolute canonical primary path or active task path.' }),
        firstMessage: opt(str({ description: 'Initial user message dispatched in the background, omitted or blank for no dispatch.' })),
      }),
      outputSchema: Type.Object({
        sessionId: Type.String(),
        workspacePath: Type.String(),
        firstMessageSent: Type.Boolean(),
      }),
      execute: async (_callId, params, _signal, _onUpdate): Promise<JsonToolResult> => {
        const workspaces = await listWorkspaceRows(context);
        const primary = context.taskWorkspaces?.primaryFor(params.workspacePath);
        if (!workspaces.some((workspace) => workspace.path === (primary ?? params.workspacePath))) {
          return errorToolResult(`unknown workspace: ${params.workspacePath} — use pimote_find_workspaces to see known workspaces`);
        }
        const firstMessage = params.firstMessage?.trim() || undefined;
        const sessionId = await context.sessions.openSession(params.workspacePath, firstMessage);
        return jsonToolResult({ sessionId, workspacePath: params.workspacePath, firstMessageSent: firstMessage !== undefined });
      },
    });

    pi.registerTool({
      name: 'pimote_resume_session',
      label: 'Resume session',
      exposure: 'direct',
      promptSnippet: 'Reopen a saved conversation while preserving its history and identity.',
      promptGuidelines: ['For an existing conversation, use pimote_resume_session instead of pimote_start_session.'],
      description:
        'Reopens the original saved session and clears its archive flag when needed. ' +
        'Returns sessionId, workspacePath when found, and outcome: resumed, already_open, or not_found, without creating a replacement.',
      parameters: toolObject({
        sessionId: str({ description: 'Existing session identifier to resume.' }),
      }),
      outputSchema: SessionResumeOutcomeSchema,
      execute: async (_callId, params, _signal, _onUpdate): Promise<JsonToolResult> => {
        const result: SessionResumeOutcome = await context.sessions.resumeSession(params.sessionId);
        return jsonToolResult(result);
      },
    });

    pi.registerTool({
      name: 'pimote_archive_sessions',
      label: 'Archive sessions',
      exposure: 'direct',
      promptSnippet: 'Hide unwanted conversations without deleting their saved history.',
      description:
        'Archives saved records without deletion and closes idle runtimes. Busy sessions and sessions open by connected users require separate review. ' +
        'Returns results with sessionId and outcome for each request: archived, open_slot_evicted, or not_found.',
      parameters: toolObject({
        sessionIds: arr(str(), { description: 'One or more session identifiers to archive.' }),
      }),
      outputSchema: Type.Object({
        results: Type.Array(SessionArchiveOutcomeSchema),
      }),
      execute: async (_callId, params) => {
        if (params.sessionIds.length === 0) {
          return errorToolResult('sessionIds is required — pass one or more session identifiers to archive');
        }
        return jsonToolResult({ results: await context.sessions.archiveSessions(params.sessionIds) });
      },
    });

    pi.registerTool({
      name: 'pimote_create_workspace',
      label: 'Create workspace',
      exposure: 'direct',
      promptSnippet: 'Build a repository, persona, or hub for new work.',
      promptGuidelines: ['For hub creation or membership changes, use pimote_find_workspaces before pimote_create_workspace or pimote_update_hub_members.'],
      description:
        'Creates the selected workspace kind, returning canonical workspacePath, invalidating discovery, and broadcasting the change. ' +
        'It seeds AGENTS.md, initializes repositories and hubs with git, and adds memory.md for persona kinds. ' +
        'Hub kinds add members as symlinks or, with memberRepresentation "worktree", as nested detached worktrees, leaving member directories unchanged.',
      parameters: toolObject({
        kind: oneOf(['repository', 'persona', 'hub', 'team'], { description: 'Workspace shape to create.' }),
        name: str({ description: 'New workspace basename: one nonempty segment other than "." or "..", with no existing destination.' }),
        parentPath: str({ description: 'Absolute path of an existing scan root or navigation folder within one, outside included workspaces and their descendants.' }),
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
      outputSchema: WorkspacePathResultSchema,
      execute: async (_callId, params): Promise<JsonToolResult> => {
        const kind: CreateWorkspaceKind = params.kind;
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
      promptSnippet: 'Change workspace favorites, archive state, or tags without moving workspaces.',
      description:
        'Persists workspace curation and broadcasts the change, returning workspacePath without moving or deleting the directory. ' +
        'Tag removals follow additions, and patches without flags or nonempty tag arrays return an error.',
      parameters: toolObject({
        workspacePath: str({ description: 'Canonical path of the known workspace to curate.' }),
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
      execute: async (_callId, params): Promise<JsonToolResult> => {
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
      promptSnippet: 'Change hub membership while keeping member workspaces in their homes.',
      description:
        "Removes members before adding members, updating hub symlinks or nested worktrees per the hub's representation, managed AGENTS.md lines, and the hub's existing .gitignore without changing member directories. " +
        'Returns independent results with memberPath, action, outcome (added, removed, or error), and error text when present, broadcasting each successful change. ' +
        'A batch with no additions or removals returns an error.',
      parameters: toolObject({
        hubPath: str({ description: 'Canonical path of a known hub workspace.' }),
        add: opt(
          arr(str(), {
            description: 'Canonical paths of known workspaces to add, with no hub containment or basename collisions, default none, with empty arrays adding nothing.',
          }),
        ),
        remove: opt(arr(str(), { description: 'Canonical member paths to remove, including missing targets, default none, with an empty array removing nothing.' })),
      }),
      outputSchema: Type.Object({ results: Type.Array(MemberOutcomeSchema) }),
      execute: async (_callId, params): Promise<JsonToolResult> => {
        const additions = params.add ?? [];
        const removals = params.remove ?? [];
        if (additions.length === 0 && removals.length === 0) {
          return errorToolResult('nothing to update — pass add and/or remove with at least one member path');
        }
        const results: Array<MemberOutcome> = [];
        for (const memberPath of removals) {
          try {
            await context.workspaces.removeMember(params.hubPath, memberPath);
            results.push({ memberPath, action: 'remove', outcome: 'removed' });
          } catch (error) {
            results.push({ memberPath, action: 'remove', outcome: 'error', error: errorMessage(error) });
          }
        }
        for (const memberPath of additions) {
          try {
            await context.workspaces.addMember(params.hubPath, memberPath);
            results.push({ memberPath, action: 'add', outcome: 'added' });
          } catch (error) {
            results.push({ memberPath, action: 'add', outcome: 'error', error: errorMessage(error) });
          }
        }
        return jsonToolResult({ results });
      },
    });

    pi.registerTool({
      name: 'pimote_disband_hub',
      label: 'Disband hub',
      exposure: 'direct',
      promptSnippet: 'Delete a worktree hub once its checkouts pass the guard checks.',
      description:
        'Disbands a worktree hub: removes its nested detached worktrees through Git and deletes the hub directory, without merging, committing, stashing, or deleting branches. ' +
        'Symlink hubs reject. The registry refuses hubs with active sessions or external pi processes, dirty checkouts, or detached HEAD commits unreachable from a branch ref, ' +
        'keeping the hub on disk for a retry. Returns removedWorktreePaths.',
      parameters: toolObject({
        hubPath: str({ description: 'Canonical path of a known worktree hub workspace.' }),
      }),
      outputSchema: Type.Object({
        removedWorktreePaths: Type.Array(Type.String(), { description: 'Nested checkout paths removed through Git before the hub directory was deleted.' }),
      }),
      execute: async (_callId, params): Promise<JsonToolResult> => {
        try {
          const { removedWorktreePaths } = await context.workspaces.disbandHub(params.hubPath);
          return jsonToolResult({ removedWorktreePaths });
        } catch (error) {
          return errorToolResult(`failed to disband hub: ${errorMessage(error)} — use pimote_find_workspaces to see known workspaces`);
        }
      },
    });

    if (context.taskWorkspaces) {
      registerManagerTaskTools(pi, context.taskWorkspaces, context.sessions);
    }
    registerManagerThemeTools(pi, context);
  };
}
