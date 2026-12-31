import { stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { oneOf, opt, str } from '@earendil-works/pi-schema';
import type { Static } from '@earendil-works/pi-schema';
import { Type } from 'typebox';
import { toolObject } from '../tool-parameters.js';
import {
  STATIC_HOST_TOOL_DESCRIPTION,
  STATIC_HOST_TOOL_GUIDELINES,
  STATIC_HOST_TOOL_SNIPPET,
  STATIC_HOST_REMOVE_TOOL_DESCRIPTION,
  STATIC_HOST_REMOVE_TOOL_SNIPPET,
} from './prompt.js';
import type { StaticHostRegistry } from './registry.js';
import type { StaticHostStore, StaticHostStoreEntry, StaticHostStoreFile } from './store.js';

export const reportTools = {
  host: {
    name: 'pimote_static_host',
    label: 'Host static bundle',
    description: STATIC_HOST_TOOL_DESCRIPTION,
    promptSnippet: STATIC_HOST_TOOL_SNIPPET,
    promptGuidelines: STATIC_HOST_TOOL_GUIDELINES,
    annotations: { idempotentHint: true },
    parameters: toolObject({
      slug: str({ description: 'Requested URL identifier of 1–64 characters, using lowercase letters, digits, and single separating hyphens.' }),
      folder: str({ description: 'Absolute path to a bundle directory containing index.html.' }),
      title: str({ description: 'Title displayed on the panel card.' }),
      tag: opt(str({ description: 'Short tag beside the title, with no tag displayed when omitted or empty.' })),
      color: opt(
        oneOf(['accent', 'active', 'success', 'warning', 'error', 'muted'], {
          description:
            'Semantic card accent: active while work is in flight, success when settled without an error, warning for caution, error for failure, muted for low priority, or accent for general emphasis. Omit for an ordinary border.',
        }),
      ),
    }),
  },
  remove: {
    name: 'pimote_static_host_remove',
    label: 'Remove hosted bundle',
    description: STATIC_HOST_REMOVE_TOOL_DESCRIPTION,
    promptSnippet: STATIC_HOST_REMOVE_TOOL_SNIPPET,
    promptGuidelines: [],
    parameters: toolObject({
      slug: str({ description: 'Resolved slug returned by pimote_static_host.' }),
    }),
    annotations: { destructiveHint: true },
  },
};

export type RegisterToolInput = Static<typeof reportTools.host.parameters>;

/** Successful output from the `pimote_static_host` tool. */
export interface RegisterToolOutput {
  /** Resolved slug (may differ from input if collision-suffixed `-2`, `-3`, ...). */
  slug: string;
  /** `/s/<resolved-slug>/`. */
  url: string;
  /** Present and true when this request reused an active registration. */
  alreadyHosted?: boolean;
  /** Explains that the active bundle already serves live source files. */
  message?: string;
}

/** TypeBox schema of {@link RegisterToolOutput} (the tool's outputSchema). */
export const RegisterToolOutputSchema = Type.Object({
  slug: Type.String(),
  url: Type.String(),
  alreadyHosted: Type.Optional(Type.Boolean({ description: 'True when this request reused an active registration instead of creating one.' })),
  message: Type.Optional(Type.String({ description: 'Explains the existing slug and that live source updates need no rehosting.' })),
});

export type RemoveToolInput = Static<typeof reportTools.remove.parameters>;

/** Output from the `pimote_static_host_remove` tool. */
export interface RemoveToolOutput {
  /** True if a registration was removed, false if the slug was unknown / not owned by this conversation. */
  removed: boolean;
}

/** TypeBox schema of {@link RemoveToolOutput} (the tool's outputSchema). */
export const RemoveToolOutputSchema = Type.Object({
  removed: Type.Boolean(),
});

export interface ToolDeps {
  registry: StaticHostRegistry;
  store: StaticHostStore;
  conversationId: string;
  /** Recheck that the conversation is open before changing the registry or store. */
  assertOpen?: () => void;
  /** Publish the current panel-card snapshot for this conversation. */
  emitPanelCards: () => void;
  /**
   * Request that the client open `url`. Fired once per successful
   * `pimote_static_host` registration. Not fired on session_start replay —
   * the user only wants to open the report the first time it is registered.
   */
  emitNavigate: (url: string) => void;
}

/** Serialize mutations that share one process-scoped static-host registry. */
const staticHostMutationQueues = new WeakMap<StaticHostRegistry, Promise<unknown>>();

/**
 * Run one complete static-host mutation after earlier mutations for this
 * registry. A rejected operation does not poison the queue for later work.
 */
export function withStaticHostMutation<T>(registry: StaticHostRegistry, operation: () => Promise<T>): Promise<T> {
  const previous = staticHostMutationQueues.get(registry) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  const settled = current.finally(() => {
    if (staticHostMutationQueues.get(registry) === settled) {
      staticHostMutationQueues.delete(registry);
    }
  });
  staticHostMutationQueues.set(registry, settled);
  return settled;
}

/**
 * Validates and normalises a slug.
 *
 * Rules: lowercase alphanumerics and hyphens, no leading/trailing dash,
 * non-empty, and a reasonable length cap (<= 64).
 *
 * Returns `null` if invalid.
 */
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function validateSlug(slug: string): string | null {
  if (typeof slug !== 'string') {
    return null;
  }
  if (slug.length === 0 || slug.length > 64) {
    return null;
  }
  if (!SLUG_RE.test(slug)) {
    return null;
  }
  return slug;
}

/**
 * Resolve a slug against the registry. Returns the input slug if it is free;
 * otherwise appends `-2`, `-3`, ... until a free slug is found.
 *
 * The caller must have already validated the input slug via `validateSlug`.
 */
export function resolveSlugCollision(slug: string, registry: StaticHostRegistry): string {
  if (!registry.has(slug)) {
    return slug;
  }
  for (let i = 2; ; i++) {
    const candidate = `${slug}-${i}`;
    if (!registry.has(candidate)) {
      return candidate;
    }
  }
}

function statFailure(kind: 'folder' | 'index.html', path: string, error: unknown): never {
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  const detail = code ?? (error instanceof Error ? error.message : String(error));

  if (kind === 'folder') {
    if (code === 'ENOENT') {
      throw new Error(`folder does not exist: ${path} (${code})`, { cause: error });
    }
    throw new Error(`folder cannot be accessed: ${path} (${detail})`, { cause: error });
  }

  if (code === 'ENOENT') {
    throw new Error(`folder has no index.html: ${path} (${code})`, { cause: error });
  }
  throw new Error(`index.html cannot be accessed: ${path} (${detail})`, { cause: error });
}

/**
 * Execute the `pimote_static_host` tool body.
 *
 * Throws on validation failure (invalid slug, missing folder, no index.html).
 * On success: if the folder is already actively hosted, returns its existing
 * slug and URL without creating another registration. Otherwise it updates the
 * in-memory list for the conversation, atomically rewrites the persistence file,
 * calls `registry.register(...)`, and emits the panel snapshot. The complete
 * read-modify-write, registry, and emission transaction runs under the
 * process-wide registry mutation queue.
 */
export async function executeRegisterTool(input: RegisterToolInput, deps: ToolDeps): Promise<RegisterToolOutput> {
  const validSlug = validateSlug(input.slug);
  if (validSlug === null) {
    throw new Error(`invalid slug: ${JSON.stringify(input.slug)}`);
  }

  if (typeof input.folder !== 'string' || !isAbsolute(input.folder)) {
    throw new Error(`folder must be an absolute path: ${JSON.stringify(input.folder)}`);
  }
  // Normalize before stat/persist/register: a trailing slash or internal `..`
  // segment would otherwise break the http-handler's containment and
  // duplicate-folder checks.
  const folder = resolve(input.folder);

  let folderStat;
  try {
    folderStat = await stat(folder);
  } catch (error) {
    statFailure('folder', folder, error);
  }
  if (!folderStat.isDirectory()) {
    throw new Error(`folder is not a directory: ${folder}`);
  }

  const indexPath = join(folder, 'index.html');
  let indexStat;
  try {
    indexStat = await stat(indexPath);
  } catch (error) {
    statFailure('index.html', indexPath, error);
  }
  if (!indexStat.isFile()) {
    throw new Error(`index.html is not a file: ${indexPath}`);
  }

  const cardMetadata: NonNullable<StaticHostStoreEntry['cardMetadata']> = {
    title: input.title,
  };
  if (input.tag !== undefined) {
    cardMetadata.tag = input.tag;
  }
  if (input.color !== undefined) {
    cardMetadata.color = input.color;
  }

  return withStaticHostMutation(deps.registry, async () => {
    deps.assertOpen?.();
    const active = deps.registry.findByFolderPath(folder);
    if (active) {
      const url = `/s/${active.slug}/`;
      return {
        slug: active.slug,
        url,
        alreadyHosted: true,
        message: `Already hosted at ${url}. The existing slug is "${active.slug}". The active bundle serves live source files and reflects edits on the next request, so no rehosting is needed.`,
      };
    }

    const resolved = resolveSlugCollision(validSlug, deps.registry);
    const existing = (await deps.store.read(deps.conversationId)) ?? { version: 1 as const, entries: [] };
    const entries: Array<StaticHostStoreEntry> = [...existing.entries, { slug: resolved, folderPath: folder, cardMetadata }];
    const file: StaticHostStoreFile = { version: 1, entries };
    await deps.store.write(deps.conversationId, file);

    deps.registry.register({
      slug: resolved,
      folderPath: folder,
      conversationId: deps.conversationId,
      cardMetadata,
    });

    deps.emitPanelCards();

    const url = `/s/${resolved}/`;
    deps.emitNavigate(url);

    return { slug: resolved, url };
  });
}

/**
 * Execute the `pimote_static_host_remove` tool body. Returns `{ removed: false }`
 * when the slug is not owned by this conversation. Lookup, persistence, registry,
 * and panel emission run as one process-wide registry transaction.
 */
export async function executeRemoveTool(input: RemoveToolInput, deps: ToolDeps): Promise<RemoveToolOutput> {
  return withStaticHostMutation(deps.registry, async () => {
    deps.assertOpen?.();
    const existing = deps.registry.lookup(input.slug);
    if (!existing || existing.conversationId !== deps.conversationId) {
      return { removed: false };
    }

    const file = (await deps.store.read(deps.conversationId)) ?? { version: 1 as const, entries: [] };
    const entries = file.entries.filter((e) => e.slug !== input.slug);
    await deps.store.write(deps.conversationId, { version: 1, entries });

    deps.registry.unregister(input.slug);
    deps.emitPanelCards();

    return { removed: true };
  });
}
