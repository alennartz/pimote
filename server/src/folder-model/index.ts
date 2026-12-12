import type { Dirent, Stats } from 'node:fs';
import { classifyListing } from './classification.js';
import { nodeFolderFs } from './node-folder-fs.js';
import { createScanContext, discoverRoots } from './traversal.js';

export { nodeFolderFs } from './node-folder-fs.js';
export { DEFAULT_VISIT_BUDGET } from './traversal.js';

/**
 * Folder model — the deep module that owns folder discovery.
 *
 * Marker-aware nature classification, sparse-tree scanning (descent through
 * skipped folders, stop at included ones, shortcut recursion), canonical-path
 * identity with visit-once semantics. Depends on node `fs`/`path` plus YAML
 * parsing for AGENTS.md front matter — no protocol types, no server internals.
 * Discovery sits behind `scanFolderModel`. `classifyFolder` checks one folder
 * without adding discovery entries.
 */

/** A folder of interest is exactly one of these two natures. */
export type FolderNature = 'code' | 'persona';

/** Agent-definition front matter captured from a persona folder's AGENTS.md
 *  (`kind: persona` plus optional string `name` and `description`). */
export interface PersonaInfo {
  name?: string;
  description?: string;
}

/** A folder of interest — identity plus classification. Discovered once per canonical path. */
export interface FolderEntry {
  /** Canonical (real) path — the entry's identity. */
  path: string;
  /** Always the folder's basename. Never the persona name. */
  name: string;
  nature: FolderNature;
  /** Present iff nature === 'persona'. */
  persona?: PersonaInfo;
}

interface ScanReach {
  /** Walked path, including aliases. Shared children keep their first reach. */
  path: string;
  via: 'scan' | 'shortcut';
  children: Array<ScanNode>;
}

/** One appearance of an included folder. Its children come from shortcuts. */
export interface FolderOccurrence extends ScanReach {
  kind: 'folder';
  entry: FolderEntry;
}

/** Unmarked directory on a route to an included folder, or a plain scan root. */
export interface ScanBranch extends ScanReach {
  kind: 'branch';
  canonicalPath: string;
}

export type ScanNode = FolderOccurrence | ScanBranch;

export interface SparseTree {
  roots: Array<ScanNode>;
}

/** First included folders beneath a level, looking through branches but not folders. */
export function includedFolders(nodes: ReadonlyArray<ScanNode>): Array<FolderOccurrence> {
  return nodes.flatMap((node) => (node.kind === 'branch' ? includedFolders(node.children) : [node]));
}

/** Preorder over included folders only. Shared shortcut subtrees retain the
 *  same reach paths, so visit each such subtree only once. */
export function* walkFolders(tree: SparseTree): Generator<FolderOccurrence> {
  const pending = [...tree.roots].reverse();
  const visited = new Set<ScanNode>();
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node || visited.has(node)) {
      continue;
    }
    visited.add(node);
    if (node.kind === 'folder') {
      yield node;
    }
    for (let i = node.children.length - 1; i >= 0; i--) {
      pending.push(node.children[i]);
    }
  }
}

/** The only fs operations the scanner performs; injectable for tests. */
export interface FolderFs {
  readdir(path: string): Promise<Array<Dirent>>;
  lstat(path: string): Promise<Stats>;
  realpath(path: string): Promise<string>;
  /** UTF-8 file contents — needed for AGENTS.md marker inspection. */
  readFile(path: string): Promise<string>;
}

export interface FolderScanWarning {
  path: string;
  /** The fs operation that failed — or `'budget'`, which is not an fs failure:
   *  the scan visit budget was exceeded and traversal was truncated. */
  operation: 'readdir' | 'lstat' | 'realpath' | 'readFile' | 'budget';
  error: unknown;
}

export interface ScanFolderModelOptions {
  roots: Array<string>;
  fs?: FolderFs;
  /** Omit these canonical identities, including any shortcuts beneath them. */
  excludeEntryPaths?: ReadonlySet<string>;
  /** Local fs failures report here; defaults to console.warn. */
  onWarning?: (warning: FolderScanWarning) => void;
  /** Upper bound on folder visits per scan; see `DEFAULT_VISIT_BUDGET`. */
  visitBudget?: number;
}

/**
 * Discover the sparse folder tree from the scan roots.
 *
 * Pure and on-demand: the only computation is classification and reach.
 * Identity state is local to each call — repeated scans are independent.
 */
export async function scanFolderModel(options: ScanFolderModelOptions): Promise<SparseTree> {
  const fs = options.fs ?? nodeFolderFs;
  const onWarning = options.onWarning ?? console.warn;
  return discoverRoots(createScanContext(fs, onWarning, options.visitBudget, options.excludeEntryPaths), options.roots);
}

/**
 * Apply marker/git classification to one folder. Return code when neither
 * marker exists.
 */
export async function classifyFolder(fs: FolderFs, path: string): Promise<{ nature: FolderNature; persona?: PersonaInfo }> {
  let listing: Array<Dirent>;
  try {
    listing = await fs.readdir(path);
  } catch {
    return { nature: 'code' };
  }
  const classification = await classifyListing(fs, path, listing);
  return classification ?? { nature: 'code' };
}
