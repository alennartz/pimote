import type { ExtensionFactory, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { realpath } from 'node:fs/promises';
import type { Static } from '@earendil-works/pi-schema';
import { sep } from 'node:path';
import { arr, bool, oneOf, opt, str } from '@earendil-works/pi-schema';
import { Type } from 'typebox';
import { toolObject } from '../tool-parameters.js';
import { enrichActiveSessionCounts, isValidFolderName } from '../folder-registry.js';
import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { JsonToolResult } from '../tool-result.js';
import { spillRows } from './spill.js';
import type { SpillInfo } from './spill.js';
import type { FolderInfo } from '../../../shared/dist/index.js';
import { MEMORY_MAINTENANCE_INSTRUCTION, seedPersonaFolder } from './seed.js';
import type { CreateFolderKind, ManagedSessionSummary, ManagerToolContext, SessionResumeOutcome } from './types.js';
import { registerManagerThemeTools } from './theme-tools.js';

/**
 * Build the pi `ExtensionFactory` for the manager extension (DR-062: one
 * small, powerful tool surface). Registers the manager's nine direct tools and
 * two deferred theme tools,
 * acting only through the injected `ManagerToolContext`. Folder recipes and
 * the folder model reach the manager through the `pimote-docs` section.
 *
 * Toolset shape — every dashboard folder mutation has a tool twin, and one
 * read answers the folder space:
 * - `pimote_find_folders` — rows + curation + git facts (`repo`, hub `repos`)
 *   + hub membership (`members`) + live counts; query/nature/hub/archived
 *   filters, the query on folder text only — session content search lives in
 *   `pimote_find_sessions` (revising the DR-074 two-tier fold). Identity
 *   and membership live on the rows; no separate repo or tree view (owner
 *   ruling 2026-01-14: the walk-structure report has no manager job).
 * - Sessions: `pimote_find_sessions` (one unified view — live state enriched
 *   onto disk records, optional query/open/folderPath/includeArchived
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
 * - Mutations: `pimote_create_folder` (kind-parameterized: the four wizard
 *   shapes), `pimote_update_folder` (curation), `pimote_update_hub_members`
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

/** One-line structural hint, embedded at the error sites where the folder
 *  model's leaf rule decides between a retry and a different shape. */
const NESTING_HINT =
  'Included folders (code or persona) are leaves — real subfolders inside them stay undiscovered. ' +
  'Hub members join by canonical path (kind "code-hub"/"persona-hub") as symlinks or nested worktrees, never nested inline.';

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
  folderPath?: unknown;
}

function isPlainObject(value: unknown): value is FindSessionsArgumentsCandidate {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Drop a blank folderPath so schema validation treats it as omitted. */
function dropBlankFolderPath(record: FindSessionsArgumentsCandidate): FindSessionsArgumentsCandidate {
  if (!('folderPath' in record) || typeof record.folderPath !== 'string' || record.folderPath.trim() !== '') {
    return record;
  }
  const { folderPath: _folderPath, ...filters } = record;
  return filters;
}

/**
 * Normalize a blank folderPath to omitted before schema validation. Values
 * pass through unchanged (same reference) when nothing needs dropping; pi's
 * schema validation rejects malformed arguments before execute() runs.
 */
function prepareFindSessionsArguments(args: unknown): Static<typeof FindSessionsParametersSchema> {
  const prepared: unknown = isPlainObject(args) ? dropBlankFolderPath(args) : args;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Pi validates normalized prepareArguments output against the tool schema.
  return prepared as Static<typeof FindSessionsParametersSchema>;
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

/** Persona metadata on a persona folder's entry. `name` is optional: a
 *  nameless marker parses to `{}` (see parsePersonaFrontMatter), matching the
 *  `FolderInfo['persona']` wire shape. */
const PersonaInfoSchema = Type.Object({
  name: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
});

/** Structured output for `pimote_find_folders`: the complete `FolderInfo`
 *  row. The defaulted fields (favorite/archived/missing false, tags empty,
 *  counts zero) are required and annotated with their defaults. Repo facts and
 *  hub member inventory stay explicit so the single list tool answers both. */
const FolderMemberInfoSchema = Type.Object({
  path: Type.String({ description: 'Canonical source/member identity used by add and remove commands; the symlink target or worktree source checkout.' }),
  name: Type.String({ description: 'Hub-side member basename.' }),
  nature: Type.Union([Type.Literal('code'), Type.Literal('persona')]),
  representation: Type.Union([Type.Literal('symlink'), Type.Literal('worktree')], { description: 'How this member is materialized inside the hub.' }),
  worktreePath: Type.Optional(Type.String({ description: 'Present for code worktree members: the checkout inside the hub.' })),
});

const FolderInfoSchema = Type.Object({
  path: Type.String({ description: 'Canonical path — the folder identity and curation key.' }),
  name: Type.String({ description: 'Folder basename; persona folders carry the basename here, never the persona name.' }),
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
  repos: Type.Optional(Type.Array(RepoInfoSchema, { description: 'Code hub-member git facts, derived from member symlinks or a source promise.' })),
  members: Type.Optional(Type.Array(FolderMemberInfoSchema, { description: 'Hub membership from the on-disk shape: symlink members plus Git-verified nested worktree members.' })),
  repo: Type.Optional(RepoInfoSchema),
  lastActivity: Type.Optional(Type.Integer()),
  userTags: Type.Optional(Type.Array(Type.String())),
  activeSessionCount: Type.Integer({ default: 0 }),
  externalProcessCount: Type.Integer({ default: 0 }),
});

/** Pure row shaping at the tool boundary: the `FolderInfo` row with every
 *  defaulted field made concrete, so each emitted row satisfies the output
 *  schema even when a source row omits a defaulted field. */
function applyFolderDefaults(folder: FolderInfo): FolderInfo {
  return {
    ...folder,
    shortcutCount: folder.shortcutCount ?? 0,
    favorite: folder.favorite ?? false,
    archived: folder.archived ?? false,
    tags: folder.tags ?? [],
    missing: folder.missing ?? false,
    activeSessionCount: folder.activeSessionCount ?? 0,
    externalProcessCount: folder.externalProcessCount ?? 0,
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
  folderPath: Type.String(),
  open: Type.Boolean(),
  status: Type.Optional(SESSION_STATUS),
  needsAttention: Type.Optional(Type.Boolean({ description: 'Present when open: the live slot asks for a decision (permission prompt, dialog).' })),
  archived: Type.Boolean(),
  messageCount: Type.Integer(),
});

/** One session row, as returned by pimote_find_sessions. */
interface SessionRow {
  id: string;
  name?: string;
  firstMessage: string;
  modified: string;
  folderPath: string;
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
  folderPath: Type.Optional(Type.String()),
  outcome: Type.Union([Type.Literal('resumed'), Type.Literal('already_open'), Type.Literal('not_found')]),
});

/** Structured output for the folder/hub mutations that resolve to a path. */
const FolderPathResultSchema = Type.Object({
  folderPath: Type.String({ description: 'Canonical path of the affected folder.' }),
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
const PERSONA_PROMPT_TEMPLATE = `You are a persona agent. This folder is your identity and home.

${MEMORY_MAINTENANCE_INSTRUCTION}`;

/** Compose the new persona's AGENTS.md body: the fixed template with the
 *  optional caller prompt folded in ahead of it. Pure: input in, text out.
 *  The front matter and the file writes belong to the seeding seam
 *  (`seedPersonaFolder`). */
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

/** Folder-text match: persona display name, name, path, tags. Session content
 *  never matches here — `pimote_find_sessions` owns it (revising the DR-074
 *  two-tier fold). */
function filterByQuery(rows: Array<FolderInfo>, query: string): Array<FolderInfo> {
  return rows.filter((row) => [row.persona?.name ?? row.name, row.name, row.path, ...row.tags].some((text) => text.toLowerCase().includes(query)));
}

async function listFolderRows(context: ManagerToolContext, signal?: AbortSignal): Promise<Array<FolderInfo>> {
  return (await context.folders.listLazy?.(signal)) ?? context.folders.list(signal);
}

const FindSessionsParametersSchema = toolObject({
  query: opt(str({ description: 'Case-insensitive substring of session name or first message, default no text filter, with blank equivalent to omission.' })),
  folderPath: opt(str({ description: 'Canonical path of a known code or persona folder, default all known folders, with blank equivalent to omission.' })),
  open: opt(bool({ description: 'true keeps only sessions held by live slots, false applies no open-state filter, default false.' })),
  includeArchived: opt(bool({ description: 'Include archived sessions, default false.' })),
});

export function createManagerExtension(context: ManagerToolContext): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.registerTool({
      name: 'pimote_find_folders',
      label: 'Find folders',
      exposure: 'direct',
      promptSnippet: 'Locate folders and hub members by their identity or curation.',
      promptGuidelines: ['When the target is known, narrow pimote_find_folders or pimote_find_sessions instead of requesting broad listings.'],
      description:
        'Returns folders with known identities, curation, git facts, hub membership, and live session counts. ' +
        'It keeps a model-facing prefix and adds spill for saved JSONL rows, or warning if saving fails. ' +
        'The serialized-row prefix targets 16KB but retains an oversized first row, while structuredContent always carries every row.',
      parameters: toolObject({
        query: opt(str({ description: 'Case-insensitive substring of folder name, path, tags, or persona name, default no text filter, with blank equivalent to omission.' })),
        nature: opt(oneOf(['code', 'persona'], { description: 'Base nature filter for all folder shapes, default code and persona.' })),
        hub: opt(bool({ description: 'true selects hubs, false excludes hubs, omission includes both.' })),
        includeArchived: opt(bool({ description: 'Include archived folders, default false.' })),
      }),
      annotations: { readOnlyHint: true },
      outputSchema: Type.Object({
        folders: Type.Array(FolderInfoSchema),
        spill: Type.Optional(SpillInfoSchema),
        warning: Type.Optional(Type.String({ description: 'Model-facing warning when overflow could not be saved.' })),
      }),
      execute: async (_callId, params, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        let folders: Array<FolderInfo>;
        try {
          folders = await listFolderRows(context, signal);
        } catch (error) {
          // An abort propagates as a throw: pi records cancellation, not a
          // tool failure the model would answer.
          if (error instanceof Error && error.name === 'AbortError') {
            throw error;
          }
          return errorToolResult(`failed to list folders: ${errorMessage(error)}`);
        }
        // Live counts, same rule the WS serve-paths use — the agent should
        // never see permanently-zeroed indicators.
        enrichActiveSessionCounts(folders, context.sessions.getAllSessions());
        let rows = folders.map(applyFolderDefaults);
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
        const outcome = await spillRows('pimote_find_folders', rows, signal);
        // Return identity rows now; git facts arrive through the shared folder
        // delta channel and never delay this manager response.
        void Promise.resolve(context.folders.requestStatusRefresh?.(rows)).catch(() => {});
        // Channel split (DR-073): the guard bounds only the model-facing view;
        // structuredContent carries every row for codemode scripts, details
        // carries renderer metadata for the list view: row counts, plus the
        // spill pointer when the guard truncated.
        const modelView: SpillModelView & { folders: Array<FolderInfo> } = { folders: outcome.rows };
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
        return jsonToolResult({ folders: rows }, { modelView, details });
      },
    });

    pi.registerTool({
      name: 'pimote_find_sessions',
      label: 'Find sessions',
      exposure: 'direct',
      promptSnippet: 'Locate saved conversations or inspect currently open session activity.',
      promptGuidelines: ['For conversation text or session activity, use pimote_find_sessions instead of pimote_find_folders.'],
      description:
        'Returns sessions from known folders, combining saved history and live state, sorted newest first. ' +
        'It keeps a model-facing prefix and adds spill for saved JSONL rows, or warning if saving fails. ' +
        'The serialized-row prefix targets 16KB but retains an oversized first row, while structuredContent always carries every row.',
      parameters: FindSessionsParametersSchema,
      prepareArguments: prepareFindSessionsArguments,
      annotations: { readOnlyHint: true },
      outputSchema: Type.Object({
        sessions: Type.Array(SessionRowSchema),
        spill: Type.Optional(SpillInfoSchema),
        warning: Type.Optional(Type.String({ description: 'Model-facing warning when overflow could not be saved.' })),
      }),
      execute: async (_callId, params, signal): Promise<JsonToolResult> => {
        signal?.throwIfAborted();
        const query = params.query?.trim().toLowerCase() || undefined;
        let folders: Array<FolderInfo>;
        try {
          folders = await listFolderRows(context, signal);
        } catch (error) {
          // An abort propagates as a throw: pi records cancellation, not a
          // tool failure the model would answer.
          if (error instanceof Error && error.name === 'AbortError') {
            throw error;
          }
          return errorToolResult(`failed to list sessions: ${errorMessage(error)}`);
        }
        let folderPaths: Array<string>;
        if (params.folderPath !== undefined) {
          if (!folders.some((folder) => folder.path === params.folderPath)) {
            return errorToolResult(`unknown folder: ${params.folderPath} — use pimote_find_folders to see known folders`);
          }
          folderPaths = [params.folderPath];
        } else {
          folderPaths = [...new Set(folders.map((folder) => folder.path))];
        }

        const openById = new Map(context.sessions.getAllSessions().map((session) => [session.sessionId, session]));

        const rows: Array<SessionRow> = [];
        const recordsByFolder = await Promise.all(folderPaths.map(async (folderPath) => ({ folderPath, records: await context.sessions.listDiskSessions(folderPath, signal) })));
        // The per-folder port races its shared fills (DR-072); this boundary
        // check guarantees the tool rejects on abort even when a port
        // implementation completed its work anyway.
        signal?.throwIfAborted();
        for (const { folderPath, records } of recordsByFolder) {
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
              folderPath,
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
        // Channel split (DR-073): see pimote_find_folders.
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
        'Creates a new session in a known folder, returning sessionId, folderPath, and firstMessageSent. ' +
        'firstMessageSent confirms a nonblank message dispatch was requested, not that the background run completed.',
      parameters: toolObject({
        folderPath: str({ description: 'Absolute canonical path of the known folder for the new session.' }),
        firstMessage: opt(str({ description: 'Initial user message dispatched in the background, omitted or blank for no dispatch.' })),
      }),
      outputSchema: Type.Object({
        sessionId: Type.String(),
        folderPath: Type.String(),
        firstMessageSent: Type.Boolean(),
      }),
      execute: async (_callId, params, _signal, _onUpdate): Promise<JsonToolResult> => {
        const folders = await listFolderRows(context);
        if (!folders.some((folder) => folder.path === params.folderPath)) {
          return errorToolResult(`unknown folder: ${params.folderPath} — use pimote_find_folders to see known folders`);
        }
        const firstMessage = params.firstMessage?.trim() || undefined;
        const sessionId = await context.sessions.openSession(params.folderPath, firstMessage);
        return jsonToolResult({ sessionId, folderPath: params.folderPath, firstMessageSent: firstMessage !== undefined });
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
        'Returns sessionId, folderPath when found, and outcome: resumed, already_open, or not_found, without creating a replacement.',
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
        'Archives saved records without deletion and closes any live runtimes and their observers. ' +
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
      name: 'pimote_create_folder',
      label: 'Create folder',
      exposure: 'direct',
      promptSnippet: 'Build a code folder, persona, or hub for new work.',
      promptGuidelines: ['For hub creation or membership changes, use pimote_find_folders before pimote_create_folder or pimote_update_hub_members.'],
      description:
        'Creates the selected folder kind, returning canonical folderPath, invalidating discovery, and broadcasting the change. ' +
        'It seeds AGENTS.md, initializes code folders and hubs with git, and adds memory.md for persona kinds. ' +
        'Hub kinds add members as symlinks or, with memberRepresentation "worktree", as nested detached worktrees, leaving member directories unchanged.',
      parameters: toolObject({
        kind: oneOf(['code', 'persona', 'code-hub', 'persona-hub'], { description: 'Folder shape to create.' }),
        name: str({ description: 'New folder basename: one nonempty segment other than "." or "..", with no existing destination.' }),
        parentPath: str({ description: 'Absolute path of an existing scan root or skipped folder within one, outside included folders and their descendants.' }),
        memberPaths: opt(
          arr(str(), {
            description: 'Hub-only canonical paths of known code or persona folders, required and nonempty, with unique basenames and no containment with the hub.',
          }),
        ),
        memberRepresentation: opt(
          oneOf(['symlink', 'worktree'], {
            description: 'Hub-only code-member layout: symlinks (default) or nested detached worktrees created at source HEAD. Persona members always use symlinks.',
          }),
        ),
        description: opt(str({ description: 'Persona-only nonblank description written to AGENTS.md front matter, required for both persona kinds.' })),
        prompt: opt(
          str({
            description:
              'Persona-only prompt, prepended to the shipped template for persona folders and used directly for persona hubs, with omission or blank adding no caller text.',
          }),
        ),
        body: opt(str({ description: 'Code-only AGENTS.md text, default empty, with a stub written even when omitted or blank.' })),
      }),
      outputSchema: FolderPathResultSchema,
      execute: async (_callId, params): Promise<JsonToolResult> => {
        const kind: CreateFolderKind = params.kind;
        if (!isValidFolderName(params.name)) {
          return errorToolResult(`invalid name ${JSON.stringify(params.name)} — use one nonempty basename segment (not "." or "..")`);
        }
        const isPersonaKind = kind === 'persona' || kind === 'persona-hub';
        const description = params.description;
        if (isPersonaKind && !description?.trim()) {
          return errorToolResult(`description is required for kind ${JSON.stringify(kind)}`);
        }
        const isHubKind = kind === 'code-hub' || kind === 'persona-hub';
        const memberPaths = params.memberPaths;
        if (isHubKind && (!memberPaths || memberPaths.length === 0)) {
          return errorToolResult(`memberPaths is required for kind ${JSON.stringify(kind)} — pass the canonical paths of discovered member folders`);
        }
        const parent = await resolveParentInRoot(params.parentPath, context.config.roots);
        if ('error' in parent) {
          return errorToolResult(parent.error);
        }

        if (kind === 'code') {
          let created: { folderPath: string };
          try {
            const createRequest: Parameters<typeof context.creators.create>[0] = { root: parent.parentPath, name: params.name };
            if (params.body !== undefined) {
              createRequest.body = params.body;
            }
            created = await context.creators.create(createRequest);
          } catch (error) {
            return errorToolResult(`failed to create code folder: ${errorMessage(error)}${isCollision(error) ? ` — ${NESTING_HINT}` : ''}`);
          }
          context.repos.invalidateListing();
          context.notifyFoldersChanged([created.folderPath]);
          return jsonToolResult({ folderPath: created.folderPath });
        }

        if (kind === 'persona') {
          let folderPath: string;
          try {
            if (description === undefined) {
              return errorToolResult(`description is required for kind ${JSON.stringify(kind)}`);
            }
            folderPath = await seedPersonaFolder(parent.parentPath, params.name, description, composePersonaBody(params.prompt));
          } catch (error) {
            return errorToolResult(
              `failed to create persona folder: ${errorMessage(error)}${isCollision(error) ? ` — pick another name or remove it first. ${NESTING_HINT}` : ''}`,
            );
          }
          // Publish only after successful materialization: discovery
          // invalidation plus the folders_changed broadcast reflect the new
          // persona folder together. Failed creations do neither.
          context.repos.invalidateListing();
          context.notifyFoldersChanged([folderPath]);
          return jsonToolResult({ folderPath });
        }

        // Hub kinds: the registry materializes the hub, broadcasts its own
        // delta, and rolls back partial builds. Listing invalidation mirrors
        // the ws-handler create_hub command twin.
        if (kind !== 'code-hub' && kind !== 'persona-hub') {
          return errorToolResult(`unknown kind ${JSON.stringify(kind)} — use "code", "persona", "code-hub", or "persona-hub"`);
        }
        try {
          const createRequest: Parameters<typeof context.folders.createHub>[0] = {
            name: params.name,
            root: parent.parentPath,
            memberPaths: memberPaths ?? [],
          };
          if (params.memberRepresentation !== undefined) {
            createRequest.memberRepresentation = params.memberRepresentation;
          }
          if (kind === 'persona-hub') {
            createRequest.description = description ?? '';
            createRequest.personaText = params.prompt ?? '';
          }
          if (kind === 'code-hub' && params.body !== undefined) {
            createRequest.body = params.body;
          }
          const created = await context.folders.createHub(createRequest);
          return jsonToolResult({ folderPath: created.path });
        } catch (error) {
          return errorToolResult(
            `failed to create hub: ${errorMessage(error)} — members must be discovered folders (see pimote_find_folders), ` +
              `must not contain or live inside the hub, and must have unique basenames. ${NESTING_HINT}`,
          );
        }
      },
    });

    pi.registerTool({
      name: 'pimote_update_folder',
      label: 'Update folder',
      exposure: 'direct',
      promptSnippet: 'Change folder favorites, archive state, or tags without moving folders.',
      description:
        'Persists folder curation and broadcasts the change, returning folderPath without moving or deleting the directory. ' +
        'Tag removals follow additions, and patches without flags or nonempty tag arrays return an error.',
      parameters: toolObject({
        folderPath: str({ description: 'Canonical path of the known folder to curate.' }),
        favorite: opt(bool({ description: 'Favorite flag: true marks the folder, false clears the flag, and omission preserves its current value.' })),
        archived: opt(bool({ description: 'Archive flag: true hides the folder from default listings, false restores it, and omission preserves its current value.' })),
        addTags: opt(arr(str(), { description: 'User tags to add, trimmed with blanks ignored, default none, with an empty array leaving current tags unchanged.' })),
        removeTags: opt(
          arr(str(), {
            description: 'Exact user tags to remove, not source or inherited tags, default none, with an empty array leaving current tags unchanged.',
          }),
        ),
      }),
      outputSchema: FolderPathResultSchema,
      execute: async (_callId, params): Promise<JsonToolResult> => {
        const { folderPath, favorite, archived, addTags, removeTags } = params;
        if (favorite === undefined && archived === undefined && !addTags?.length && !removeTags?.length) {
          return errorToolResult('nothing to update — pass at least one of favorite, archived, addTags, removeTags');
        }
        try {
          const patch: Parameters<typeof context.folders.update>[0] = { folderPath };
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
          await context.folders.update(patch);
        } catch (error) {
          return errorToolResult(`failed to update folder: ${errorMessage(error)} — use pimote_find_folders to see known folders`);
        }
        return jsonToolResult({ folderPath });
      },
    });

    pi.registerTool({
      name: 'pimote_update_hub_members',
      label: 'Update hub members',
      exposure: 'direct',
      promptSnippet: 'Change hub membership while keeping member folders in their homes.',
      description:
        "Removes members before adding members, updating hub symlinks or nested worktrees per the hub's representation, managed AGENTS.md lines, and the hub's existing .gitignore without changing member directories. " +
        'Returns independent results with memberPath, action, outcome (added, removed, or error), and error text when present, broadcasting each successful change. ' +
        'A batch with no additions or removals returns an error.',
      parameters: toolObject({
        hubPath: str({ description: 'Canonical path of a known hub folder.' }),
        add: opt(
          arr(str(), {
            description: 'Canonical paths of known folders to add, with no hub containment or basename collisions, default none, with empty arrays adding nothing.',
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
            await context.folders.removeMember(params.hubPath, memberPath);
            results.push({ memberPath, action: 'remove', outcome: 'removed' });
          } catch (error) {
            results.push({ memberPath, action: 'remove', outcome: 'error', error: errorMessage(error) });
          }
        }
        for (const memberPath of additions) {
          try {
            await context.folders.addMember(params.hubPath, memberPath);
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
        hubPath: str({ description: 'Canonical path of a known worktree hub folder.' }),
      }),
      outputSchema: Type.Object({
        removedWorktreePaths: Type.Array(Type.String(), { description: 'Nested checkout paths removed through Git before the hub directory was deleted.' }),
      }),
      execute: async (_callId, params): Promise<JsonToolResult> => {
        try {
          const { removedWorktreePaths } = await context.folders.disbandHub(params.hubPath);
          return jsonToolResult({ removedWorktreePaths });
        } catch (error) {
          return errorToolResult(`failed to disband hub: ${errorMessage(error)} — use pimote_find_folders to see known folders`);
        }
      },
    });

    registerManagerThemeTools(pi, context);
  };
}
