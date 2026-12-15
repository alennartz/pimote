import type { Dirent, Stats } from 'node:fs';
import { classifyListing } from './classification.js';
import { nodeWorkspaceFs } from './node-workspace-fs.js';
import { createScanContext, discoverRoots } from './traversal.js';

export { nodeWorkspaceFs } from './node-workspace-fs.js';
export { DEFAULT_VISIT_BUDGET, isWithin } from './traversal.js';

/**
 * Workspace model — the deep module that owns workspace discovery.
 *
 * Marker-aware nature classification, sparse-tree scanning (descent through
 * skipped directories, stop at included ones, shortcut recursion), canonical-path
 * identity with visit-once semantics. Depends on node `fs`/`path` plus YAML
 * parsing for AGENTS.md front matter — no protocol types, no server internals.
 * Discovery sits behind `scanWorkspaceModel`. `classifyWorkspace` checks one workspace
 * without adding discovery entries.
 */

/** A workspace of interest is exactly one of these two natures. */
export type WorkspaceNature = 'code' | 'persona';

/** Agent-definition front matter captured from a persona's AGENTS.md
 *  (`kind: persona` plus optional string `name` and `description`). */
export interface PersonaInfo {
  name?: string;
  description?: string;
}

/** A workspace of interest — identity plus classification. Discovered once per canonical path. */
export interface WorkspaceEntry {
  /** Canonical (real) path — the entry's identity. */
  path: string;
  /** Always the workspace's basename. Never the persona name. */
  name: string;
  nature: WorkspaceNature;
  /** Present iff nature === 'persona'. */
  persona?: PersonaInfo;
}

interface ScanReach {
  /** Walked path, including aliases. Shared children keep their first reach. */
  path: string;
  via: 'scan' | 'shortcut';
  children: Array<ScanNode>;
}

/** One appearance of an included workspace. Its children come from shortcuts. */
export interface WorkspaceOccurrence extends ScanReach {
  kind: 'workspace';
  entry: WorkspaceEntry;
}

/** Unmarked directory on a route to an included workspace, or a plain scan root. */
export interface ScanFolder extends ScanReach {
  kind: 'folder';
  canonicalPath: string;
}

export type ScanNode = WorkspaceOccurrence | ScanFolder;

export interface SparseTree {
  roots: Array<ScanNode>;
}

/** First included workspaces beneath a level, looking through folders but not workspaces. */
export function includedWorkspaces(nodes: ReadonlyArray<ScanNode>): Array<WorkspaceOccurrence> {
  return nodes.flatMap((node) => (node.kind === 'folder' ? includedWorkspaces(node.children) : [node]));
}

/** Preorder over included workspaces only. Shared shortcut subtrees retain the
 *  same reach paths, so visit each such subtree only once. */
export function* walkWorkspaces(tree: SparseTree): Generator<WorkspaceOccurrence> {
  const pending = [...tree.roots].reverse();
  const visited = new Set<ScanNode>();
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node || visited.has(node)) {
      continue;
    }
    visited.add(node);
    if (node.kind === 'workspace') {
      yield node;
    }
    for (let i = node.children.length - 1; i >= 0; i--) {
      pending.push(node.children[i]);
    }
  }
}

/** The only fs operations the scanner performs; injectable for tests. */
export interface WorkspaceFs {
  readdir(path: string): Promise<Array<Dirent>>;
  lstat(path: string): Promise<Pick<Stats, 'isDirectory' | 'isSymbolicLink'>>;
  realpath(path: string): Promise<string>;
  /** UTF-8 file contents — needed for AGENTS.md marker inspection. */
  readFile(path: string): Promise<string>;
}

export interface WorkspaceScanWarning {
  path: string;
  /** The fs operation that failed — or `'budget'`, which is not an fs failure:
   *  the scan visit budget was exceeded and traversal was truncated. */
  operation: 'readdir' | 'lstat' | 'realpath' | 'readFile' | 'budget';
  error: unknown;
}

export interface ScanWorkspaceModelOptions {
  roots: Array<string>;
  fs?: WorkspaceFs;
  /** Omit these canonical identities, including any shortcuts beneath them. */
  excludeEntryPaths?: ReadonlySet<string>;
  /** Local fs failures report here; defaults to console.warn. */
  onWarning?: (warning: WorkspaceScanWarning) => void;
  /** Upper bound on workspace visits per scan; see `DEFAULT_VISIT_BUDGET`. */
  visitBudget?: number;
}

/**
 * Discover the sparse workspace tree from the scan roots.
 *
 * Pure and on-demand: the only computation is classification and reach.
 * Identity state is local to each call — repeated scans are independent.
 */
export async function scanWorkspaceModel(options: ScanWorkspaceModelOptions): Promise<SparseTree> {
  const fs = options.fs ?? nodeWorkspaceFs;
  const onWarning = options.onWarning ?? console.warn;
  return discoverRoots(createScanContext(fs, onWarning, options.visitBudget, options.excludeEntryPaths), options.roots);
}

/**
 * Apply marker/git classification to one workspace. Return code when neither
 * marker exists.
 */
export async function classifyWorkspace(fs: WorkspaceFs, path: string): Promise<{ nature: WorkspaceNature; persona?: PersonaInfo }> {
  let listing: Array<Dirent>;
  try {
    listing = await fs.readdir(path);
  } catch {
    return { nature: 'code' };
  }
  const classification = await classifyListing(fs, path, listing);
  return classification ?? { nature: 'code' };
}
