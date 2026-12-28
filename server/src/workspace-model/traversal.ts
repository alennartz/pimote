import type { Dirent } from 'node:fs';
import { basename, join } from 'node:path';
import type { WorkspaceEntry, WorkspaceFs, WorkspaceOccurrence, WorkspaceScanWarning, ScanNode, SparseTree } from './index.js';
import { classifyListing } from './classification.js';
import type { WorkspaceClassification } from './classification.js';

/** Basenames never entered while descending below a root. */
const PRUNED_BASENAMES: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  '.venv',
  '.cache',
  '__pycache__',
  '.next',
  '.turbo',
  '.gradle',
  'coverage',
  '.pnpm-store',
]);

/** Max concurrent filesystem I/O operations across one scan. Held only around
 *  leaf fs operations (never across recursive child waits) so deadlocks are
 *  impossible while traversal saturates I/O without exhausting descriptors. */
const SCAN_CONCURRENCY = 16;

/**
 * Per-scan workspace-visit budget. Skipped-descent DAGs multiply reach paths
 * exponentially (a real workspace plus a symlink to it, layered n deep re-reads
 * 2ⁿ descent paths), and the discovery contract deliberately forbids the depth
 * limits and global visit-once rules that would bound it structurally. The
 * budget bounds the work instead: past it the scan stops, warns once through
 * `onWarning` (operation `'budget'`), and serves a partial tree. Linear trees
 * of any realistic size stay far inside it.
 */
export const DEFAULT_VISIT_BUDGET = 50_000;

interface EntryState {
  entry: WorkspaceEntry;
  /** First-discovery shortcut occurrences, shared by every occurrence of this entry. */
  children: Array<ScanNode>;
  done: boolean;
}

/** Per-scan mutable state — created fresh by every scan, never shared across scans. */
export interface ScanContext {
  fs: WorkspaceFs;
  warn: (warning: WorkspaceScanWarning) => void;
  /** Identity map: canonical path -> first-discovery entry state. */
  entries: Map<string, EntryState>;
  /** In-flight non-recursive classification per canonical path; prevents
   *  concurrent branches reaching the same canonical workspace from duplicating
   *  reads or splitting entry identity. */
  classifying: Map<string, Promise<void>>;
  /** Global leaf-I/O concurrency semaphore state. */
  activeIo: number;
  ioWaiters: Array<() => void>;
  /** Workspace visits consumed so far against `visitBudget` (budget guard). */
  visits: number;
  excludeEntryPaths: ReadonlySet<string>;
  visitBudget: number;
  budgetWarned: boolean;
}

/** One workspace reached by the walk: reach path, canonical identity, and descent chain. */
interface Walk {
  /** Reach path — used for fs calls and as the occurrence path. */
  reach: string;
  /** Canonical (real) path — the workspace's identity. */
  canonical: string;
  via: 'scan' | 'shortcut';
  /** Canonical paths on this descent chain, including this workspace; skipped-cycle guard. */
  ancestors: ReadonlySet<string>;
}

export function createScanContext(
  fs: WorkspaceFs,
  warn: ScanContext['warn'],
  visitBudget: number = DEFAULT_VISIT_BUDGET,
  excludeEntryPaths: ReadonlySet<string> = new Set(),
): ScanContext {
  return { fs, warn, excludeEntryPaths, entries: new Map(), classifying: new Map(), activeIo: 0, ioWaiters: [], visits: 0, visitBudget, budgetWarned: false };
}

async function withIoSlot<T>(ctx: ScanContext, operation: () => Promise<T>): Promise<T> {
  if (ctx.activeIo < SCAN_CONCURRENCY) {
    ctx.activeIo += 1;
  } else {
    await new Promise<void>((resolve) => {
      ctx.ioWaiters.push(resolve);
    });
  }
  try {
    return await operation();
  } finally {
    const next = ctx.ioWaiters.shift();
    if (next) {
      next();
    } else {
      ctx.activeIo -= 1;
    }
  }
}

/** Discover the sparse tree from the configured roots. */
export async function discoverRoots(ctx: ScanContext, roots: Array<string>): Promise<SparseTree> {
  const nodes: Array<ScanNode> = [];
  for (const root of roots) {
    const canonical = await resolveCanonical(ctx, root);
    if (canonical === null) {
      continue;
    }
    const node = await discoverWorkspace(ctx, { reach: root, canonical, via: 'scan', ancestors: new Set([canonical]) }, true);
    if (node) {
      nodes.push(node);
    }
  }
  return { roots: nodes };
}

async function discoverWorkspace(ctx: ScanContext, walk: Walk, keepEmpty = false): Promise<ScanNode | null> {
  if (++ctx.visits > ctx.visitBudget) {
    if (!ctx.budgetWarned) {
      ctx.budgetWarned = true;
      ctx.warn({ path: walk.reach, operation: 'budget', error: new Error(`workspace scan exceeded its ${ctx.visitBudget}-visit work budget; traversal truncated`) });
    }
    return null;
  }

  // Identity first: a workspace already discovered as included stays included —
  // later encounters reference the shared entry without touching the
  // filesystem, so a transient re-read failure at a later reach can neither
  // hide the encounter nor restart descent through an already-included workspace.
  const known = ctx.entries.get(walk.canonical);
  if (known) {
    return { kind: 'workspace', path: walk.reach, via: walk.via, entry: known.entry, children: known.done ? known.children : [] };
  }

  // If a sibling concurrent branch is already classifying this canonical path,
  // wait for that non-recursive leaf I/O to settle before deciding whether an
  // entry was registered. Because classification never recurses, awaiting it
  // cannot deadlock.
  const inFlight = ctx.classifying.get(walk.canonical);
  if (inFlight) {
    await inFlight;
    const settled = ctx.entries.get(walk.canonical);
    if (settled) {
      return { kind: 'workspace', path: walk.reach, via: walk.via, entry: settled.entry, children: settled.done ? settled.children : [] };
    }
  }

  let listing: Array<Dirent> | undefined;
  let classification: WorkspaceClassification = null;
  let excluded = false;
  let newState: EntryState | undefined;

  const classifyPromise = (async () => {
    const result = await withIoSlot(ctx, async () => {
      let entries: Array<Dirent>;
      try {
        entries = await ctx.fs.readdir(walk.reach);
      } catch (error) {
        ctx.warn({ path: walk.reach, operation: 'readdir', error });
        return null;
      }
      const classified = await classifyListing(ctx.fs, walk.reach, entries, (markerPath, error) => ctx.warn({ path: markerPath, operation: 'readFile', error }));
      return { entries, classified };
    });
    if (!result) {
      return;
    }
    listing = result.entries;
    classification = result.classified;
    if ([...ctx.excludeEntryPaths].some((path) => path === walk.canonical || isWithin(walk.canonical, path))) {
      excluded = true;
      return;
    }
    if (classification !== null && !ctx.entries.has(walk.canonical)) {
      const entry = {
        path: walk.canonical,
        name: basename(walk.canonical) || walk.canonical,
        nature: classification.nature,
      } as WorkspaceEntry;
      if (classification.nature === 'persona') {
        entry.persona = classification.persona;
      }
      // Deliberate mutation point: register in-progress before shortcut
      // recursion so cycles close on this entry as leaf back-references.
      newState = { entry, children: [], done: false };
      ctx.entries.set(walk.canonical, newState);
    }
  })();

  if (!ctx.classifying.has(walk.canonical)) {
    ctx.classifying.set(walk.canonical, classifyPromise);
  }
  try {
    await classifyPromise;
  } finally {
    if (ctx.classifying.get(walk.canonical) === classifyPromise) {
      ctx.classifying.delete(walk.canonical);
    }
  }

  if (!listing || excluded) {
    return null;
  }
  if (newState) {
    const occurrence: WorkspaceOccurrence = { kind: 'workspace', path: walk.reach, via: walk.via, entry: newState.entry, children: newState.children };
    if (!newState.entry.persona?.durable) {
      newState.children.push(...(await shortcutOccurrences(ctx, walk, listing)));
    }
    newState.done = true;
    return occurrence;
  }
  if (classification !== null) {
    const shared = ctx.entries.get(walk.canonical);
    if (shared) {
      return { kind: 'workspace', path: walk.reach, via: walk.via, entry: shared.entry, children: shared.done ? shared.children : [] };
    }
  }
  const children = await descendThroughSkippedWorkspace(ctx, walk, listing);
  if (children.length === 0 && !keepEmpty) {
    return null;
  }
  return { kind: 'folder', path: walk.reach, canonicalPath: walk.canonical, via: walk.via, children };
}

/** Top-level symlinks of an included workspace whose real path lies outside it. */
async function shortcutOccurrences(ctx: ScanContext, walk: Walk, listing: Array<Dirent>): Promise<Array<ScanNode>> {
  const nodes: Array<ScanNode> = [];
  for (const dirent of listing) {
    if (!dirent.isSymbolicLink()) {
      continue;
    }

    const linkPath = join(walk.reach, dirent.name);
    const target = await resolveCanonical(ctx, linkPath);
    if (target === null) {
      continue;
    }
    if (target === walk.canonical || isWithin(target, walk.canonical)) {
      continue;
    }
    if (!(await isDirectory(ctx, target))) {
      continue;
    }

    // Entering a shortcut restarts discovery at the target, in shortcut context.
    const child = await discoverWorkspace(ctx, { reach: linkPath, canonical: target, via: 'shortcut', ancestors: new Set([target]) });
    if (child) {
      nodes.push(child);
    }
  }
  return nodes;
}

async function descendThroughSkippedWorkspace(ctx: ScanContext, walk: Walk, listing: Array<Dirent>): Promise<Array<ScanNode>> {
  const results = await Promise.all(
    listing.map(async (dirent): Promise<ScanNode | null> => {
      if (PRUNED_BASENAMES.has(dirent.name)) {
        return null;
      }

      const childReach = join(walk.reach, dirent.name);
      const kind = await direntKind(ctx, childReach, dirent);
      if (kind !== 'dir' && kind !== 'symlink') {
        return null;
      }

      // Real (non-symlink) children of an already-canonical parent are already
      // canonical; only symlinks need realpath resolution.
      const childCanonical = kind === 'dir' ? join(walk.canonical, dirent.name) : await resolveCanonical(ctx, childReach);
      if (childCanonical === null) {
        return null;
      }
      if (walk.ancestors.has(childCanonical)) {
        return null;
      }
      // A symlink to a file is not a workspace: skip it silently — descending would
      // manufacture an ENOTDIR readdir warning for a healthy link (rule 9 warns
      // dangling/looping symlinks, not file symlinks).
      if (kind === 'symlink' && !(await isDirectory(ctx, childCanonical))) {
        return null;
      }

      const ancestors = new Set(walk.ancestors);
      ancestors.add(childCanonical);
      return discoverWorkspace(ctx, {
        reach: childReach,
        canonical: childCanonical,
        via: walk.via,
        ancestors,
      });
    }),
  );
  return results.filter((node): node is ScanNode => node !== null);
}

/** Fast-path entry kind using Dirent d_type; falls back to lstat only when the
 *  filesystem leaves the dirent type unknown (DT_UNKNOWN). */
async function direntKind(ctx: ScanContext, path: string, dirent: Dirent): Promise<'dir' | 'symlink' | 'other' | null> {
  if (dirent.isDirectory()) {
    return 'dir';
  }
  if (dirent.isSymbolicLink()) {
    return 'symlink';
  }
  if (dirent.isFile() || dirent.isBlockDevice?.() || dirent.isCharacterDevice?.() || dirent.isFIFO?.() || dirent.isSocket?.()) {
    return 'other';
  }
  return lstatKind(ctx, path);
}

async function resolveCanonical(ctx: ScanContext, path: string): Promise<string | null> {
  return withIoSlot(ctx, async () => {
    try {
      return await ctx.fs.realpath(path);
    } catch (error) {
      ctx.warn({ path, operation: 'realpath', error });
      return null;
    }
  });
}

/** Whether `target` lies inside directory `dir` — separator-safe at the root
 *  (`/` has no name segment to extend with a separator). */
export function isWithin(target: string, dir: string): boolean {
  return dir === '/' ? target.startsWith('/') : target.startsWith(`${dir}/`);
}

async function lstatKind(ctx: ScanContext, path: string): Promise<'dir' | 'symlink' | 'other' | null> {
  return withIoSlot(ctx, async () => {
    try {
      const stats = await ctx.fs.lstat(path);
      if (stats.isDirectory()) {
        return 'dir';
      }
      if (stats.isSymbolicLink()) {
        return 'symlink';
      }
      return 'other';
    } catch (error) {
      ctx.warn({ path, operation: 'lstat', error });
      return null;
    }
  });
}

async function isDirectory(ctx: ScanContext, path: string): Promise<boolean> {
  return withIoSlot(ctx, async () => {
    try {
      return (await ctx.fs.lstat(path)).isDirectory();
    } catch (error) {
      ctx.warn({ path, operation: 'lstat', error });
      return false;
    }
  });
}
