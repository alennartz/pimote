import { classifyListing } from './classification.js';
import type { ScanBranch, SparseTree } from './index.js';
import { nodeFolderFs } from './node-folder-fs.js';
import { isWithin } from './traversal.js';

interface Parent {
  branch: ScanBranch;
  ancestor?: Parent;
}

/** Only plain scanned directories qualify. Do not cross an included folder
 *  into its shortcuts, or follow a directory alias outside its scan root. */
export function creationParents(tree: SparseTree): Map<string, Parent> {
  const parents = new Map<string, Parent>();
  function visit(branch: ScanBranch, root: string, ancestor?: Parent): void {
    const parent = { branch, ancestor };
    parents.set(branch.path, parent);
    const children = branch.children.filter((child) => child.kind === 'branch');
    for (const child of children.sort((a, b) => a.path.localeCompare(b.path))) {
      if (isWithin(child.canonicalPath, root)) {
        visit(child, root, parent);
      }
    }
  }
  for (const root of tree.roots) {
    if (root.kind === 'branch') {
      visit(root, root.canonicalPath);
    }
  }
  return parents;
}

/** The listing can be stale. Recheck just the selected route before writing. */
export async function isCurrentParent(parent: Parent): Promise<boolean> {
  try {
    for (let cursor: Parent | undefined = parent; cursor; cursor = cursor.ancestor) {
      const { path, canonicalPath } = cursor.branch;
      if ((await nodeFolderFs.realpath(path)) !== canonicalPath) {
        return false;
      }
      const listing = await nodeFolderFs.readdir(canonicalPath);
      if (await classifyListing(nodeFolderFs, canonicalPath, listing)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
