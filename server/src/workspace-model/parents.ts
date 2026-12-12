import { classifyListing } from './classification.js';
import type { ScanFolder, SparseTree } from './index.js';
import { nodeWorkspaceFs } from './node-workspace-fs.js';
import { isWithin } from './traversal.js';

interface Parent {
  folder: ScanFolder;
  ancestor?: Parent;
}

/** Only plain scanned directories qualify. Do not cross an included workspace
 *  into its shortcuts, or follow a directory alias outside its scan root. */
export function creationParents(tree: SparseTree): Map<string, Parent> {
  const parents = new Map<string, Parent>();
  function visit(folder: ScanFolder, root: string, ancestor?: Parent): void {
    const parent = { folder, ancestor };
    parents.set(folder.path, parent);
    const children = folder.children.filter((child) => child.kind === 'folder');
    for (const child of children.sort((a, b) => a.path.localeCompare(b.path))) {
      if (isWithin(child.canonicalPath, root)) {
        visit(child, root, parent);
      }
    }
  }
  for (const root of tree.roots) {
    if (root.kind === 'folder') {
      visit(root, root.canonicalPath);
    }
  }
  return parents;
}

/** The listing can be stale. Recheck just the selected route before writing. */
export async function isCurrentParent(parent: Parent): Promise<boolean> {
  try {
    for (let cursor: Parent | undefined = parent; cursor; cursor = cursor.ancestor) {
      const { path, canonicalPath } = cursor.folder;
      if ((await nodeWorkspaceFs.realpath(path)) !== canonicalPath) {
        return false;
      }
      const listing = await nodeWorkspaceFs.readdir(canonicalPath);
      if (await classifyListing(nodeWorkspaceFs, canonicalPath, listing)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
