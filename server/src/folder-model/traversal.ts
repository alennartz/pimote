import type { Dirent } from 'node:fs';
import { basename, join } from 'node:path';
import type { FolderEntry, FolderFs, FolderOccurrence, FolderScanWarning, ScanNode, SparseTree } from './index.js';
import { classifyListing } from './classification.js';
import type { FolderClassification } from './classification.js';

/** Basenames never entered while descending below a root. */
const PRUNED_BASENAMES: ReadonlySet<string> = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.venv']);

/**
 * Per-scan folder-visit budget. Skipped-descent DAGs multiply reach paths
 * exponentially (a real folder plus a symlink to it, layered n deep re-reads
 * 2ⁿ descent paths), and the discovery contract deliberately forbids the depth
 * limits and global visit-once rules that would bound it structurally. The
 * budget bounds the work instead: past it the scan stops, warns once through
 * `onWarning` (operation `'budget'`), and serves a partial tree. Linear trees
 * of any realistic size stay far inside it.
 */
export const DEFAULT_VISIT_BUDGET = 50_000;

interface EntryState {
  entry: FolderEntry;
  /** First-discovery shortcut occurrences, shared by every occurrence of this entry. */
  children: Array<ScanNode>;
  done: boolean;
}

/** Per-scan mutable state — created fresh by every scan, never shared across scans. */
export interface ScanContext {
  fs: FolderFs;
  warn: (warning: FolderScanWarning) => void;
  /** Identity map: canonical path -> first-discovery entry state. */
  entries: Map<string, EntryState>;
  /** Folder visits consumed so far against `visitBudget` (budget guard). */
  visits: number;
  excludeEntryPaths: ReadonlySet<string>;
  visitBudget: number;
  budgetWarned: boolean;
}

/** One folder reached by the walk: reach path, canonical identity, and descent chain. */
interface Walk {
  /** Reach path — used for fs calls and as the occurrence path. */
  reach: string;
  /** Canonical (real) path — the folder's identity. */
  canonical: string;
  via: 'scan' | 'shortcut';
  /** Canonical paths on this descent chain, including this folder; skipped-cycle guard. */
  ancestors: ReadonlySet<string>;
}

export function createScanContext(
  fs: FolderFs,
  warn: ScanContext['warn'],
  visitBudget: number = DEFAULT_VISIT_BUDGET,
  excludeEntryPaths: ReadonlySet<string> = new Set(),
): ScanContext {
  return { fs, warn, excludeEntryPaths, entries: new Map(), visits: 0, visitBudget, budgetWarned: false };
}

/** Discover the sparse tree from the configured roots. */
export async function discoverRoots(ctx: ScanContext, roots: Array<string>): Promise<SparseTree> {
  const nodes: Array<ScanNode> = [];
  for (const root of roots) {
    const canonical = await resolveCanonical(ctx, root);
    if (canonical === null) {
      continue;
    }
    const node = await discoverFolder(ctx, { reach: root, canonical, via: 'scan', ancestors: new Set([canonical]) }, true);
    if (node) {
      nodes.push(node);
    }
  }
  return { roots: nodes };
}

async function discoverFolder(ctx: ScanContext, walk: Walk, keepEmpty = false): Promise<ScanNode | null> {
  if (++ctx.visits > ctx.visitBudget) {
    if (!ctx.budgetWarned) {
      ctx.budgetWarned = true;
      ctx.warn({ path: walk.reach, operation: 'budget', error: new Error(`folder scan exceeded its ${ctx.visitBudget}-visit work budget; traversal truncated`) });
    }
    return null;
  }

  // Identity first: a folder already discovered as included stays included —
  // later encounters reference the shared entry without touching the
  // filesystem, so a transient re-read failure at a later reach can neither
  // hide the encounter nor restart descent through an already-included folder.
  const known = ctx.entries.get(walk.canonical);
  if (known) {
    return { kind: 'folder', path: walk.reach, via: walk.via, entry: known.entry, children: known.done ? known.children : [] };
  }

  let listing: Array<Dirent>;
  try {
    listing = await ctx.fs.readdir(walk.reach);
  } catch (error) {
    ctx.warn({ path: walk.reach, operation: 'readdir', error });
    return null;
  }

  const classification = await classifyListing(ctx.fs, walk.reach, listing, (markerPath, error) => ctx.warn({ path: markerPath, operation: 'readFile', error }));
  if (ctx.excludeEntryPaths.has(walk.canonical)) {
    return null;
  }
  if (classification !== null) {
    return occurrenceForIncludedFolder(ctx, walk, listing, classification);
  }
  const children = await descendThroughSkippedFolder(ctx, walk, listing);
  if (children.length === 0 && !keepEmpty) {
    return null;
  }
  return { kind: 'branch', path: walk.reach, canonicalPath: walk.canonical, via: walk.via, children };
}

/** Build the occurrence of a first-discovery included folder. */
async function occurrenceForIncludedFolder(ctx: ScanContext, walk: Walk, listing: Array<Dirent>, classification: NonNullable<FolderClassification>): Promise<FolderOccurrence> {
  const entry = {
    path: walk.canonical,
    name: basename(walk.canonical) || walk.canonical,
    nature: classification.nature,
  } as FolderEntry;
  if (classification.nature === 'persona') {
    entry.persona = classification.persona;
  }
  // Deliberate mutation point: register in-progress before shortcut recursion
  // so cycles close on this entry as leaf back-references.
  const state: EntryState = { entry, children: [], done: false };
  ctx.entries.set(walk.canonical, state);

  const occurrence: FolderOccurrence = { kind: 'folder', path: walk.reach, via: walk.via, entry, children: state.children };
  state.children.push(...(await shortcutOccurrences(ctx, walk, listing)));
  state.done = true;
  return occurrence;
}

/** Top-level symlinks of an included folder whose real path lies outside it. */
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
    const child = await discoverFolder(ctx, { reach: linkPath, canonical: target, via: 'shortcut', ancestors: new Set([target]) });
    if (child) {
      nodes.push(child);
    }
  }
  return nodes;
}

async function descendThroughSkippedFolder(ctx: ScanContext, walk: Walk, listing: Array<Dirent>): Promise<Array<ScanNode>> {
  const nodes: Array<ScanNode> = [];
  for (const dirent of listing) {
    if (PRUNED_BASENAMES.has(dirent.name)) {
      continue;
    }

    const childReach = join(walk.reach, dirent.name);
    const kind = await lstatKind(ctx, childReach);
    if (kind !== 'dir' && kind !== 'symlink') {
      continue;
    }

    const childCanonical = await resolveCanonical(ctx, childReach);
    if (childCanonical === null) {
      continue;
    }
    if (walk.ancestors.has(childCanonical)) {
      continue;
    }
    // A symlink to a file is not a folder: skip it silently — descending would
    // manufacture an ENOTDIR readdir warning for a healthy link (rule 9 warns
    // dangling/looping symlinks, not file symlinks).
    if (kind === 'symlink' && !(await isDirectory(ctx, childCanonical))) {
      continue;
    }

    const child = await discoverFolder(ctx, {
      reach: childReach,
      canonical: childCanonical,
      via: walk.via,
      ancestors: new Set([...walk.ancestors, childCanonical]),
    });
    if (child) {
      nodes.push(child);
    }
  }
  return nodes;
}

async function resolveCanonical(ctx: ScanContext, path: string): Promise<string | null> {
  try {
    return await ctx.fs.realpath(path);
  } catch (error) {
    ctx.warn({ path, operation: 'realpath', error });
    return null;
  }
}

/** Whether `target` lies inside directory `dir` — separator-safe at the root
 *  (`/` has no name segment to extend with a separator). */
export function isWithin(target: string, dir: string): boolean {
  return dir === '/' ? target.startsWith('/') : target.startsWith(`${dir}/`);
}

async function lstatKind(ctx: ScanContext, path: string): Promise<'dir' | 'symlink' | 'other' | null> {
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
}

async function isDirectory(ctx: ScanContext, path: string): Promise<boolean> {
  try {
    return (await ctx.fs.lstat(path)).isDirectory();
  } catch (error) {
    ctx.warn({ path, operation: 'lstat', error });
    return false;
  }
}
